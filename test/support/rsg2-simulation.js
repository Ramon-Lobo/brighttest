'use strict'
// Seeded simulation: one random program of backend operations (create / append / insertBefore / remove / setField /
// observe / unobserve / focus) runs on the in-memory model backend and on the engine backend; after every operation both
// must agree on (I1) the tree and field values of every live node, (I2) the field-change events delivered (a removed
// subtree never fires again), (I3) which operations throw, and the focused node. Any mismatch throws an Error that
// starts with the seed, so the program can be replayed.
//
// The generator keeps to the places where the engine and the model are specified to agree (see the header of
// lib/rsg2-host/engine-backend.js): every write changes the field's value, int/float/bool/string/array/object fields keep
// one kind each, object keys are lower case, floats are never whole numbers, and focus goes to attached focusable nodes.

const TYPES = ['Group', 'Rectangle', 'Label', 'Poster']
const FIELDS = { fb: 'bool', fi: 'int', ff: 'float', fs: 'string', fa: 'array', fo: 'object' }

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function createRun({ seed, model, engine }) {
  const rnd = mulberry32(seed)
  const pick = (list) => list[Math.floor(rnd() * list.length)]
  const nodes = [] // logical number -> { m, e }
  const logical = { m: new Map(), e: new Map() }
  const events = { m: [], e: [] }
  const state = { counter: 0, step: 0, op: null, focusKnown: true }
  const stats = { ops: {}, events: 0 }
  const live = () => nodes.map((_, n) => n).filter((n) => model.has(nodes[n].m))
  const attach = (n) => {
    logical.m.set(nodes[n].m, n)
    logical.e.set(nodes[n].e, n)
  }
  const fail = (message) => {
    throw new Error(`simulation seed=${seed} step=${state.step} op=${JSON.stringify(state.op)}: ${message}`)
  }
  model.onFieldChange((e) => events.m.push({ n: logical.m.get(e.id), field: e.field, kind: e.kind, value: e.value }))
  engine.onFieldChange((e) => events.e.push({ n: logical.e.get(e.id), field: e.field, kind: e.kind, value: e.value }))
  return { rnd, pick, nodes, logical, events, state, stats, live, attach, fail, model, engine }
}

function valueFor(run, field) {
  const c = ++run.state.counter
  switch (FIELDS[field]) {
    case 'int':
      return c % 3 === 0 ? -c : c
    case 'float':
      return c + 0.25
    case 'string':
      return `s${c}`
    case 'array':
      return [c, `a${c}`, true, [c + 0.5]]
    case 'object':
      return { a: c, b: 'x', c: [c] }
    default:
      return run.rnd() < 0.5
  }
}

function genOp(run) {
  const { pick, rnd } = run
  const live = run.live()
  const some = () => pick(live)
  const nonRoot = live.filter((n) => n !== 0)
  const roll = rnd()
  if (roll < 0.15 || nonRoot.length < 2) return { op: 'create', type: pick(TYPES) }
  if (roll < 0.35) return { op: 'append', p: some(), c: pick(nonRoot) }
  if (roll < 0.47) return genInsert(run, nonRoot)
  if (roll < 0.55) return { op: 'remove', c: pick(nonRoot) }
  if (roll < 0.85) return genSet(run, some)
  if (roll < 0.95) return { op: 'observe', n: some(), field: pick(Object.keys(FIELDS)) }
  if (roll < 0.97) return { op: 'unobserve', n: some(), field: pick(Object.keys(FIELDS)) }
  return { op: 'focus', n: some() }
}

// Insert before an existing child of a node that has children (the parent of a random non-root node).
function genInsert(run, nonRoot) {
  const e = run.pick(nonRoot)
  const parentId = run.model.parentOf(run.nodes[e].m)
  const p = run.logical.m.get(parentId)
  const c = run.pick(nonRoot.filter((n) => n !== e))
  return { op: 'insert', p, c, e }
}

// Most writes go to a field the program observes, so the event comparison has something to compare.
function genSet(run, some) {
  const watched = run
    .live()
    .flatMap((n) => [...run.model.nodes.get(run.nodes[n].m).observed].map((field) => ({ n, field })))
  if (watched.length && run.rnd() < 0.7) return { op: 'set', ...run.pick(watched) }
  return { op: 'set', n: some(), field: run.pick(Object.keys(FIELDS)) }
}

function attached(run, n) {
  for (let id = run.nodes[n].m; id !== null; id = run.model.parentOf(id)) {
    if (id === run.nodes[0].m) return true
  }
  return false
}

// Runs fn(backend, side) on both backends; returns [modelError, engineError].
function both(run, fn) {
  const call = (b, side) => {
    try {
      return { value: fn(b, side) }
    } catch (e) {
      return { error: e }
    }
  }
  return [call(run.model, 'm'), call(run.engine, 'e')]
}

function execute(run, op) {
  const { nodes } = run
  const id = (side, n) => nodes[n][side]
  switch (op.op) {
    case 'create': {
      const [m, e] = both(run, (b) => b.createNode(op.type))
      if (m.error || e.error) return run.fail(`create threw: ${(m.error || e.error).message}`)
      nodes.push({ m: m.value, e: e.value })
      return run.attach(nodes.length - 1)
    }
    case 'append':
      noteMove(run, op.c)
      return agree(
        run,
        both(run, (b, s) => b.append(id(s, op.p), id(s, op.c))),
      )
    case 'insert':
      noteMove(run, op.c)
      return agree(
        run,
        both(run, (b, s) => b.insertBefore(id(s, op.p), id(s, op.c), id(s, op.e))),
      )
    case 'remove':
      return executeRemove(run, op)
    case 'set': {
      const value = valueFor(run, op.field) // drawn once: both backends get the same value
      return agree(
        run,
        both(run, (b, s) => b.setField(id(s, op.n), op.field, FIELDS[op.field], value)),
      )
    }
    case 'observe':
      return agree(
        run,
        both(run, (b, s) => b.observe(id(s, op.n), op.field)),
      )
    case 'unobserve':
      return agree(
        run,
        both(run, (b, s) => b.unobserve(id(s, op.n), op.field)),
      )
    case 'focus':
      return executeFocus(run, op)
    default:
      return undefined
  }
}

// The engine drops focus from a focused node (or one inside the moved subtree) that is re-parented; the model keeps it.
// Focus is compared again after the next focus operation.
function noteMove(run, n) {
  const focused = run.focusedLogical()
  for (let id = focused === null ? null : run.nodes[focused].m; id !== null; id = run.model.parentOf(id)) {
    if (id === run.nodes[n].m) run.state.focusKnown = false
  }
}

function agree(run, [m, e]) {
  if (Boolean(m.error) !== Boolean(e.error)) {
    run.fail(`only one backend threw: model=${m.error && m.error.message} engine=${e.error && e.error.message}`)
  }
}

function executeRemove(run, op) {
  const { nodes, model } = run
  const parent = model.parentOf(nodes[op.c].m)
  const focusedBefore = run.focusedLogical()
  const pn = parent === null ? null : run.logical.m.get(parent)
  const [m, e] = both(run, (b, s) => b.remove(pn === null ? null : nodes[pn][s], nodes[op.c][s]))
  agree(run, [m, e])
  if (m.error) return
  const names = (side, ids) => ids.map((i) => run.logical[side].get(i)).sort((a, b) => a - b)
  const mine = names('m', m.value)
  const theirs = names('e', e.value)
  if (JSON.stringify(mine) !== JSON.stringify(theirs))
    run.fail(`removed subtree differs: model ${mine} engine ${theirs}`)
  if (mine.includes(focusedBefore)) run.state.focusKnown = false
}

function executeFocus(run, op) {
  if (!attached(run, op.n)) return
  both(run, (b, s) => b.setField(run.nodes[op.n][s], 'focusable', 'bool', true))
  both(run, (b, s) => b.setFocus(run.nodes[op.n][s], true))
  run.state.focusKnown = true
}

function compareState(run) {
  const { model, engine, nodes } = run
  const logicalOf = (side, id) => (id === null ? null : run.logical[side].get(id))
  for (const n of run.live()) {
    if (!engine.has(nodes[n].e)) run.fail(`engine lost node ${n}`)
    if (n !== 0) {
      const mt = model.typeOf(nodes[n].m)
      const et = engine.typeOf(nodes[n].e)
      if (mt !== et) run.fail(`node ${n} type model ${mt} engine ${et}`)
      const mp = logicalOf('m', model.parentOf(nodes[n].m))
      const ep = logicalOf('e', engine.parentOf(nodes[n].e))
      if (mp !== ep) run.fail(`node ${n} parent model ${mp} engine ${ep}`)
    }
    const mc = model.childrenOf(nodes[n].m).map((id) => logicalOf('m', id))
    const ec = engine.childrenOf(nodes[n].e).map((id) => logicalOf('e', id))
    if (JSON.stringify(mc) !== JSON.stringify(ec)) run.fail(`node ${n} children model [${mc}] engine [${ec}]`)
    for (const field of [...Object.keys(FIELDS), 'focusable']) {
      // `focusable` is a built-in field the engine always has; it is compared once the program has written it.
      if (field === 'focusable' && !model.getField(nodes[n].m, field)) continue
      const a = JSON.stringify(model.getField(nodes[n].m, field))
      const b = JSON.stringify(engine.getField(nodes[n].e, field))
      if (a !== b) run.fail(`node ${n} field ${field} model ${a} engine ${b}`)
    }
  }
  for (let n = 0; n < nodes.length; n++) {
    if (!model.has(nodes[n].m) && engine.has(nodes[n].e)) run.fail(`engine kept removed node ${n}`)
  }
  compareEvents(run)
  if (run.state.focusKnown && model.focusedId !== undefined) {
    const mf = run.focusedLogical()
    const ef = logicalOf('e', engine.focusedId())
    if (mf !== ef) run.fail(`focused node model ${mf} engine ${ef}`)
  }
}

function compareEvents(run) {
  const mine = JSON.stringify(run.events.m)
  const theirs = JSON.stringify(run.events.e)
  if (mine !== theirs) run.fail(`field events differ:\n model  ${mine}\n engine ${theirs}`)
  run.stats.events += run.events.m.length
  run.events.m.length = 0
  run.events.e.length = 0
}

// model and engine: two fresh backends (the engine backend must be usable: Scene present). Returns { seed, steps }.
function runSimulation({ seed, steps = 60, model, engine }) {
  const run = createRun({ seed, model, engine })
  run.focusedLogical = () => (model.focusedId === null ? null : (run.logical.m.get(model.focusedId) ?? null))
  run.nodes.push({ m: model.createAnchor('sim'), e: engine.createAnchor('sim') })
  run.attach(0)
  for (run.state.step = 1; run.state.step <= steps; run.state.step++) {
    run.state.op = genOp(run)
    run.stats.ops[run.state.op.op] = (run.stats.ops[run.state.op.op] || 0) + 1
    execute(run, run.state.op)
    compareState(run)
  }
  return { seed, steps, stats: run.stats }
}

module.exports = { runSimulation, mulberry32 }
