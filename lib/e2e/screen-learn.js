'use strict'
const fg = require('./focus-graph')
const maps = require('./screen-maps')

// Screen learn engine: explores one screen with arrow keys only and returns a draft screen map.
// Pure: it talks to the device through an injected adapter and does no lease, no TTY and no file I/O.
//
//   adapter.readTree()  -> Promise<roots>   the settled parsed tree (lib/e2e/sgnodes.js shape)
//   adapter.press(key)  -> Promise<void>    one arrow key; anything else is rejected before it gets here
//   adapter.state()     -> Promise<{ appInFront, dialog, crashed }>   foreground app, system dialog, crash probe
//
// plan() reads once and presses nothing. explore() presses (depth-first over untried (node, key) pairs),
// verifies every press with a read, and stops on budget, wall clock, abort, app or dialog change, crash
// probe, an adapter error, or a left screen that does not come back.

const ARROWS = maps.ARROWS
const DEFAULTS = { budget: 150, innerCap: 12, wallMs: 10 * 60 * 1000, maxPresent: 8, confirmReads: 1 }
const MAX_BUDGET = 1000
const MAX_INNER_CAP = 199 // a map allows inner counts up to 200 and a drain needs one press more than it records
// Stops after which the run walks focus back to where it started: the screen is still the learned one and the app
// is in front. Every other stop (app left, dialog, crash, abort, lost focus or screen, error) skips the walk.
const RETURN_STOPS = new Set(['exhausted', 'budget', 'wall-clock', 'unreachable'])
const SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/
const MAX_REF = 100
const UNSAFE_REFS = new Set(['__proto__', 'constructor', 'prototype'])

// The adapter as the engine sees it: press() rejects every key that is not an arrow.
function guardAdapter(adapter) {
  for (const m of ['readTree', 'press', 'state']) {
    if (!adapter || typeof adapter[m] !== 'function') throw new TypeError(`adapter.${m} must be a function`)
  }
  return {
    readTree: () => adapter.readTree(),
    state: () => adapter.state(),
    press: (key) => {
      if (!ARROWS.includes(key)) throw new Error(`refused to press ${JSON.stringify(String(key))}: arrow keys only`)
      return adapter.press(key)
    },
  }
}

function resolveKeys(keys) {
  const list = keys === undefined || keys === null ? ['Up', 'Down', 'Left', 'Right'] : keys
  if (!Array.isArray(list) || !list.length) throw new TypeError('keys must be a non-empty list of arrow keys')
  for (const k of list) if (!ARROWS.includes(k)) throw new TypeError(`${JSON.stringify(String(k))} is not an arrow key`)
  return [...new Set(list)]
}

// The map ref for a node identity: its id when the id is unique and a legal ref, else null (unnameable).
function simpleRef(identity) {
  if (typeof identity !== 'string' || !identity.startsWith('#') || identity.includes('/')) return null
  const id = identity.slice(1)
  return id.length >= 1 && id.length <= MAX_REF && !UNSAFE_REFS.has(id) ? id : null
}

function resolveLimits(opts) {
  const pick = (name, def) => (opts[name] === undefined ? def : opts[name])
  const budget = pick('budget', DEFAULTS.budget)
  if (!Number.isInteger(budget) || budget < 1 || budget > MAX_BUDGET)
    throw new TypeError(`budget must be an integer from 1 to ${MAX_BUDGET}`)
  const innerCap = pick('innerCap', DEFAULTS.innerCap)
  if (!Number.isInteger(innerCap) || innerCap < 1) throw new TypeError('innerCap must be a positive integer')
  const wallMs = pick('wallMs', DEFAULTS.wallMs)
  if (typeof wallMs !== 'number' || !Number.isFinite(wallMs) || wallMs <= 0)
    throw new TypeError('wallMs must be a positive number')
  const confirmReads = pick('confirmReads', DEFAULTS.confirmReads)
  if (!Number.isInteger(confirmReads) || confirmReads < 0) throw new TypeError('confirmReads must be an integer >= 0')
  return { budget, innerCap: Math.min(innerCap, MAX_INNER_CAP), wallMs, confirmReads }
}

// One read as the engine uses it.
function view(roots) {
  const index = fg.indexTree(roots)
  const cands = fg.candidates(index)
  const rec = fg.focusedRecord(index)
  const focus = rec && rec !== index.scene ? rec : null
  return {
    roots,
    index,
    cands,
    screen: fg.screenKey(index),
    focus: focus ? focus.identity : null,
    focusSubtype: focus ? focus.node.subtype : null,
    label: fg.screenLabel(index),
    recById: new Map(index.records.map((r) => [r.identity, r])),
    visibleIds: new Set(
      index.records.filter((r) => r.visible && r.node.id && r.node.bounds && r !== index.scene).map((r) => r.node.id),
    ),
  }
}

function preflight(v, state) {
  if (state.appInFront === false) return 'app-not-in-front'
  if (state.dialog) return 'system-dialog'
  if (!v.focus) return 'nothing-focused'
  if (!v.cands.some((c) => simpleRef(c.identity)) && ![...v.visibleIds].some((id) => simpleRef(`#${id}`)))
    return 'unnameable' // no node with a usable id: a map could not refer to anything
  return null
}

// Ancestors of a node from the top down, without the Scene, as identities.
function chainOf(v, identity) {
  const rec = v.recById.get(identity)
  const chain = []
  for (let p = rec && rec.parent; p; p = p.parent) if (p !== v.index.scene) chain.unshift(p.identity)
  return chain
}

// Nearest id'd ancestor that every chain shares (the Scene is never in a chain), or null.
function commonAncestor(chains) {
  if (!chains.length) return null
  let common = null
  for (let i = 0; ; i++) {
    const id = chains[0][i]
    if (!id || !chains.every((c) => c[i] === id)) break
    if (simpleRef(id)) common = simpleRef(id)
  }
  return common
}

// Match rule from the reads of one screen: ids of candidates seen in every read (widgets first, at most
// `max`), and the nearest common id'd ancestor of `chains`.
function matchRule(first, every, max, chains) {
  const widgetFirst = (a, b) =>
    Number(fg.FOCUS_WIDGETS.has(b.node.subtype)) - Number(fg.FOCUS_WIDGETS.has(a.node.subtype))
  let present = first.cands
    .filter((c) => simpleRef(c.identity) && every.cands.has(c.identity))
    .sort(widgetFirst)
    .map((c) => simpleRef(c.identity))
  let weak = false
  if (!present.length) {
    // no candidate with an id in every read: any id seen visible in every read
    present = first.index.records
      .filter((r) => r.node.id && every.visible.has(r.node.id) && simpleRef(r.identity))
      .map((r) => r.node.id)
  }
  if (!present.length) {
    // nothing stayed in every read: fall back to the first read, and say so
    weak = true
    present = first.cands
      .filter((c) => simpleRef(c.identity))
      .sort(widgetFirst)
      .map((c) => simpleRef(c.identity))
  }
  if (!present.length) {
    weak = true
    present = [...first.visibleIds].filter((id) => simpleRef(`#${id}`))
  }
  const match = { present: present.slice(0, max) }
  const within = commonAncestor(chains)
  if (within) match.focusWithin = within
  return { match, weak }
}

// Geometry-predicted edges for a dry run: [{ from, key, to }] over nameable nodes.
function predictedEdges(v, keys) {
  return fg
    .buildEdges(v.cands, {})
    .filter((e) => keys.includes(e.key) && simpleRef(e.from) && simpleRef(e.to))
    .map((e) => ({ from: simpleRef(e.from), key: e.key, to: simpleRef(e.to) }))
}

async function begin(adapter, opts) {
  const g = guardAdapter(adapter)
  const keys = resolveKeys(opts.keys)
  const limits = resolveLimits(opts)
  const state = opts.preflight || (await g.state())
  const v = view(await g.readTree())
  const refusal = preflight(v, state)
  return { g, keys, limits, v, refusal }
}

// One tree read, zero presses. Returns { refused } or { label, focused, candidates, match, keys, budget,
// predicted }.
async function plan(adapter, opts = {}) {
  const { keys, limits, v, refusal } = await begin(adapter, opts)
  if (refusal) return { refused: refusal }
  const every = { cands: new Set(v.cands.map((c) => c.identity)), visible: v.visibleIds }
  const chains = v.cands.map((c) => chainOf(v, c.identity))
  return {
    label: v.label,
    focused: v.focus,
    candidates: v.cands.map((c) => c.identity),
    match: matchRule(v, every, opts.maxPresent || DEFAULTS.maxPresent, chains).match,
    keys,
    budget: limits.budget,
    predicted: predictedEdges(v, keys),
  }
}

async function explore(adapter, opts = {}) {
  if (typeof opts.name !== 'string' || !SLUG.test(opts.name)) throw new TypeError('name must be a screen name (slug)')
  const { g, keys, limits, v: start, refusal } = await begin(adapter, opts)
  if (refusal) return { refused: refusal }
  const { budget, innerCap, wallMs, confirmReads } = limits
  const clock = opts.clock || Date.now
  const t0 = clock()

  const known = new Map() // identity -> { identity, subtype }
  const reached = new Set()
  const containers = new Set() // candidates that only hold other candidates: not a stop the walker can reach
  const chains = new Map() // identity -> ancestor identities, for the match rule's focusWithin
  const tried = new Set()
  const edges = new Map() // `${from}|${key}` -> { from, key, to, observed, drain }
  const inner = new Map() // identity -> { key: n }
  const wrap = new Map() // identity -> Set(key)
  const contradicted = [] // [{ from, key, was }]: observed edges the app later disagreed with
  const keyLog = []
  const every = { cands: new Set(start.cands.map((c) => c.identity)), visible: new Set(start.visibleIds) }
  let stop = null
  let error = null

  const absorb = (v) => {
    for (const c of v.cands) {
      if (!known.has(c.identity)) known.set(c.identity, { identity: c.identity, subtype: c.node.subtype })
    }
    const candRecs = new Map(v.cands.map((c) => [c.rec, c]))
    for (const c of v.cands) {
      for (let p = c.rec.parent; p; p = p.parent) {
        const a = candRecs.get(p)
        if (a && !fg.FOCUS_WIDGETS.has(a.node.subtype)) containers.add(a.identity)
      }
    }
    if (v.focus && !known.has(v.focus)) known.set(v.focus, { identity: v.focus, subtype: v.focusSubtype })
    if (v.focus) {
      reached.add(v.focus)
      if (!chains.has(v.focus)) chains.set(v.focus, chainOf(v, v.focus))
    }
    const ids = new Set(v.cands.map((c) => c.identity))
    for (const id of [...every.cands]) if (!ids.has(id)) every.cands.delete(id)
    for (const id of [...every.visible]) if (!v.visibleIds.has(id)) every.visible.delete(id)
  }
  absorb(start)

  const edgeFor = (from, key) => edges.get(`${from}|${key}`)
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const noteContradiction = (e) => contradicted.push({ from: e.from, key: e.key, was: e.to })
  const setEdge = (from, key, to, extra = {}) => {
    const k = `${from}|${key}`
    const cur = edges.get(k)
    if (cur && same(cur.to, to)) {
      cur.observed += 1
      if (extra.drain !== undefined) cur.drain = Math.max(cur.drain || 0, extra.drain)
      return cur
    }
    if (cur) noteContradiction(cur)
    const e = { from, key, to, observed: 1, drain: extra.drain }
    edges.set(k, e)
    return e
  }
  // The app did not do what an observed edge said: drop it and try that key again later.
  const dropEdge = (e) => {
    noteContradiction(e)
    edges.delete(`${e.from}|${e.key}`)
    tried.delete(`${e.from}|${e.key}`)
  }
  const addInner = (id, key, n) => {
    if (n < 1) return
    const m = inner.get(id) || {}
    m[key] = Math.max(m[key] || 0, n)
    inner.set(id, m)
  }

  // Checked before every press that explores or walks. One press stays reserved for the return press, so a
  // press that leaves the screen can always be followed by its return.
  const exploreStop = () => {
    if (opts.signal && opts.signal.aborted) return 'aborted'
    if (clock() - t0 >= wallMs) return 'wall-clock'
    if (keyLog.length >= budget - 1) return 'budget'
    return null
  }

  // One press, verified by a read. A read that shows nothing changed is read again before it is trusted:
  // the device may not have rendered the press yet.
  async function press(key, before) {
    if (keyLog.length >= budget) {
      stop = 'budget'
      return before
    }
    keyLog.push(key)
    await g.press(key)
    let v = view(await g.readTree())
    for (let i = 0; i < confirmReads && v.focus === before.focus && v.screen === before.screen; i++) {
      v = view(await g.readTree())
    }
    const state = await g.state()
    if (state.appInFront === false) stop = 'app-left'
    else if (state.dialog) stop = 'dialog'
    else if (state.crashed) stop = 'crash'
    return v
  }

  // A press from `from` left the screen: record the exit, press the opposite key once, check the screen and
  // the focused node come back. The return press ignores the abort signal and the wall clock (the device
  // is put back first), and it can use a key outside --keys.
  async function leftScreen(from, key, v, v0, failReason) {
    let recognised = null
    if (opts.recognise) {
      const r = opts.recognise(v)
      recognised = typeof r === 'string' && SLUG.test(r) ? r : null
    }
    setEdge(from, key, { screen: recognised })
    const back = await press(fg.OPPOSITE[key], v)
    if (stop) return back
    if (back.screen === v0.screen && back.focus === from) {
      absorb(back)
      return back
    }
    stop = failReason
    return back
  }

  // Press `key` from `cur`; record what happened. Returns the view to continue from.
  async function tryKey(cur, key, v0) {
    const maxPresses = fg.isInnerAxis(known.get(cur).subtype, key) ? innerCap + 1 : 1
    let v = v0
    let unchanged = 0
    for (let i = 0; i < maxPresses; i++) {
      const s = exploreStop()
      if (s) {
        stop = s
        return v
      }
      v = await press(key, v0)
      if (stop) return v
      if (v.screen !== v0.screen || v.focus !== cur) break
      unchanged++
    }
    if (v.screen === v0.screen && v.focus === cur) {
      if (maxPresses > 1) {
        const w = wrap.get(cur) || new Set()
        w.add(key)
        wrap.set(cur, w)
      } else setEdge(cur, key, null)
      absorb(v)
      return v
    }
    if (v.screen === v0.screen && !v.focus) {
      stop = 'focus-lost'
      return v
    }
    addInner(cur, key, unchanged)
    if (v.screen === v0.screen) {
      absorb(v)
      setEdge(cur, key, v.focus, { drain: unchanged })
      return v
    }
    return leftScreen(cur, key, v, v0, 'return-failed')
  }

  // Shortest observed route to a node that still has untried keys.
  function retreatPath(from) {
    const hasWork = (id) => keys.some((k) => !tried.has(`${id}|${k}`))
    const seen = new Set([from])
    let level = [{ at: from, path: [] }]
    while (level.length) {
      const next = []
      for (const { at, path } of level) {
        for (const k of fg.KEYS) {
          const e = edgeFor(at, k)
          if (!e || typeof e.to !== 'string' || seen.has(e.to)) continue
          seen.add(e.to)
          const p = path.concat([e])
          if (hasWork(e.to)) return p
          next.push({ at: e.to, path: p })
        }
      }
      level = next
    }
    return null
  }

  // Walk observed edges. A press may need more presses than recorded (a longer drain: the larger count is
  // kept), land elsewhere on the screen (the edge is dropped), or leave the screen (handled like an explore
  // press).
  async function walk(path, v0) {
    let v = v0
    for (const e of path) {
      const limit = fg.isInnerAxis(known.get(e.from).subtype, e.key) ? innerCap + 1 : 1
      let unchanged = 0
      let arrived = false
      for (let i = 0; i < limit; i++) {
        const s = exploreStop()
        if (s) {
          stop = s
          return v
        }
        v = await press(e.key, v)
        if (stop) return v
        if (v.screen !== v0.screen) return leftScreen(e.from, e.key, v, v0, 'walk-left-screen')
        if (!v.focus) {
          stop = 'focus-lost'
          return v
        }
        if (v.focus === e.to) {
          arrived = true
          break
        }
        if (v.focus !== e.from) break
        unchanged++
      }
      if (!arrived) {
        dropEdge(e)
        absorb(v)
        return v
      }
      if (unchanged > (e.drain || 0)) {
        e.drain = unchanged
        addInner(e.from, e.key, unchanged)
      }
      e.observed += 1
      absorb(v)
    }
    return v
  }

  // Shortest observed route between two nodes, as edges.
  function routeBetween(from, target) {
    const seen = new Set([from])
    let level = [{ at: from, path: [] }]
    while (level.length) {
      const next = []
      for (const { at, path } of level) {
        for (const k of fg.KEYS) {
          const e = edgeFor(at, k)
          if (!e || typeof e.to !== 'string' || seen.has(e.to)) continue
          seen.add(e.to)
          const p = path.concat([e])
          if (e.to === target) return p
          next.push({ at: e.to, path: p })
        }
      }
      level = next
    }
    return null
  }

  // After a stop where pressing is safe, walk focus back to the node the run started on, over the edges just
  // learned, re-planning from the real position after every step. It never records an edge, never changes the stop
  // reason and never throws: a failed return is only reported. It ignores the wall clock (like the return press)
  // and stays inside the press budget.
  async function returnToStart(at) {
    const target = start.focus
    const no = (reason) => ({ status: 'no', reason })
    let cur = at
    const home = () => cur.focus === target && cur.screen === start.screen
    if (home()) return { status: 'yes' }
    const first = cur.focus && routeBetween(cur.focus, target)
    if (!first) return no('no learned route back to the start node')
    // one press stays in reserve: a press that leaves the screen can then be followed by its opposite key
    const need = first.reduce((n, e) => n + 1 + (e.drain || 0), 0)
    if (budget - keyLog.length - 1 < need) return no('not enough presses left in the budget')
    while (!home()) {
      const route = cur.focus ? routeBetween(cur.focus, target) : null
      if (!route) return no('focus left the learned route')
      const e = route[0]
      const limit = fg.isInnerAxis(known.get(e.from).subtype, e.key) ? innerCap + 1 : 1
      const before = cur
      for (let i = 0; i < limit; i++) {
        if (opts.signal && opts.signal.aborted) return no('aborted')
        if (keyLog.length >= budget - 1) return no('press budget used up')
        cur = await press(e.key, cur)
        if (stop) return no(`stopped (${stop})`)
        if (cur.screen !== before.screen) {
          // like an exploring press that left the screen: the opposite key once, no edge recorded
          const back = await press(fg.OPPOSITE[e.key], cur)
          if (stop) return no(`stopped (${stop})`)
          if (back.screen === before.screen && back.focus === e.from)
            return no('a press left the screen (and came back)')
          return no('a press left the screen and the opposite key did not bring it back')
        }
        if (cur.focus !== e.from) break
      }
      if (!cur.focus) return no('focus was lost')
      if (cur.focus === e.from) return no(`${e.key} on ${e.from} did not move focus`)
    }
    return { status: 'yes' }
  }

  let v = start
  try {
    while (!stop) {
      const s = exploreStop()
      if (s) {
        stop = s
        break
      }
      const cur = v.focus
      if (!cur) {
        stop = 'focus-lost'
        break
      }
      const key = keys.find((k) => !tried.has(`${cur}|${k}`))
      if (key) {
        tried.add(`${cur}|${key}`)
        v = await tryKey(cur, key, v)
        continue
      }
      const path = retreatPath(cur)
      if (!path) {
        const left = [...reached].some((id) => keys.some((k) => !tried.has(`${id}|${k}`)))
        stop = left ? 'unreachable' : 'exhausted'
        break
      }
      v = await walk(path, v)
    }
  } catch (e) {
    stop = 'error'
    error = e && e.message ? String(e.message) : String(e)
  }

  let back
  if (!RETURN_STOPS.has(stop)) back = { status: 'skipped', reason: `the run stopped on ${stop}` }
  else {
    const reason = stop
    stop = null
    try {
      back = await returnToStart(v)
    } catch (e) {
      back = { status: 'no', reason: e && e.message ? String(e.message) : String(e) }
    }
    if (stop && back.status === 'yes') back = { status: 'no', reason: `stopped (${stop})` }
    stop = opts.signal && opts.signal.aborted ? 'aborted' : reason // Ctrl-C during the walk is still a Ctrl-C
  }

  return finish({
    back,
    opts,
    keys,
    start,
    every,
    known,
    reached,
    containers,
    chains,
    edges,
    inner,
    wrap,
    contradicted,
    keyLog,
    stop,
    error,
  })
}

function finish({
  back,
  opts,
  keys,
  start,
  every,
  known,
  reached,
  containers,
  chains,
  edges,
  inner,
  wrap,
  contradicted,
  keyLog,
  stop,
  error,
}) {
  const { match, weak } = matchRule(
    start,
    every,
    opts.maxPresent || DEFAULTS.maxPresent,
    [...reached].map((id) => chains.get(id)).filter(Boolean),
  )
  const order = [...known.keys()]
  const list = [...edges.values()]
    .filter((e) => simpleRef(e.from) && (e.to === null || typeof e.to === 'object' || simpleRef(e.to)))
    .sort((a, b) => order.indexOf(a.from) - order.indexOf(b.from) || keys.indexOf(a.key) - keys.indexOf(b.key))
  const draft = {
    schema: maps.SCHEMA_ID,
    name: opts.name,
    provenance: { author: 'capture' },
    match,
  }
  const composites = {}
  for (const id of new Set([...inner.keys(), ...wrap.keys()])) {
    const ref = simpleRef(id)
    if (!ref) continue
    const c = {}
    if (inner.has(id)) c.inner = inner.get(id)
    if (wrap.has(id)) c.wrap = keys.filter((k) => wrap.get(id).has(k))
    composites[ref] = c
  }
  if (Object.keys(composites).length) draft.composites = composites
  // Only focusable nodes are targets: a container that only holds focusable nodes is not a miss unless focus
  // landed on it. A draft is complete only when every arrow was tried (a `--keys` subset cannot be).
  const never = order.filter((id) => !reached.has(id) && !containers.has(id))
  draft.complete = stop === 'exhausted' && !error && never.length === 0 && maps.ARROWS.every((k) => keys.includes(k))
  draft.edges = list.map((e) => ({
    from: simpleRef(e.from),
    key: e.key,
    to: e.to === null || typeof e.to === 'object' ? e.to : simpleRef(e.to),
    observed: e.observed,
  }))
  const exits = list.filter((e) => e.to !== null && typeof e.to === 'object').length
  const refOf = (id) => simpleRef(id) || id
  const summary = {
    reached: order.filter((id) => reached.has(id)),
    neverReached: never,
    exits,
    presses: keyLog.length,
    stopReason: stop,
    complete: draft.complete,
    contradicted: contradicted.map((c) => ({
      from: refOf(c.from),
      key: c.key,
      was: typeof c.was === 'string' ? refOf(c.was) : c.was,
    })),
    matchWeak: weak,
    returnedToStart: back.status,
  }
  if (back.reason) summary.returnNote = back.reason
  if (error) summary.error = error
  return { draft, validation: maps.validateMap(draft), partial: stop !== 'exhausted', keyLog, summary }
}

// ---- update: diff and merge (pure, no file access) ----

const KEY_RANK = { Up: 0, Down: 1, Left: 2, Right: 3 }
// Identity and equality follow the validator: an empty `when` is no condition, lists are sets.
const edgeId = (e) => maps.canon([e.from, e.key, maps.canonWhen(e.when)])
const sameTo = (a, b) => maps.canonTo(a === undefined ? null : a) === maps.canonTo(b === undefined ? null : b)
const canonComposite = (c) => {
  const x = structuredClone(c)
  if (x && Array.isArray(x.wrap)) x.wrap = [...new Set(x.wrap)].sort()
  return maps.canon(x)
}
// Plain code-unit order, the same on every machine.
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const byEdge = (a, b) =>
  cmp(a.from, b.from) ||
  (KEY_RANK[a.key] ?? 9) - (KEY_RANK[b.key] ?? 9) ||
  cmp(a.key, b.key) ||
  cmp(maps.canon(maps.canonWhen(a.when)), maps.canon(maps.canonWhen(b.when)))
const edgeBrief = (e) => {
  const out = { from: e.from, key: e.key, to: e.to === undefined ? null : e.to }
  if (maps.canonWhen(e.when)) out.when = e.when
  return out
}
const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
const edgesOf = (map) => (map && Array.isArray(map.edges) ? map.edges.filter(isObject) : [])
const compositesOf = (map) => (map && isObject(map.composites) ? map.composites : {})

function indexEdges(map) {
  const m = new Map()
  for (const e of edgesOf(map)) m.set(edgeId(e), e)
  return m
}

/**
 * Compare an existing map with a new draft. Edges are identified by from, key and when, and composites by ref,
 * with the validator's rules (an empty `when` is no condition; `when` lists, `to` lists and `wrap` are
 * sets). Only `to` counts as an edge change; observed counts, ref and note do not. Missing or malformed
 * inputs count as having no edges and no composites. Returns { edges: { added, removed, changed },
 * composites: { added, removed, changed }, empty } with each list in a fixed order, so the same inputs give
 * the same output. `removed` lists everything the draft did not observe, including items `mergeUpdate` keeps
 * when `removeMissing` is false.
 */
function diffMaps(existing, draft) {
  const before = indexEdges(existing)
  const after = indexEdges(draft)
  const edges = { added: [], removed: [], changed: [] }
  for (const [id, e] of after) {
    const old = before.get(id)
    if (!old) edges.added.push(edgeBrief(e))
    else if (!sameTo(old.to, e.to)) edges.changed.push({ ...edgeBrief(e), was: old.to === undefined ? null : old.to })
  }
  for (const [id, e] of before) if (!after.has(id)) edges.removed.push(edgeBrief(e))
  for (const list of Object.values(edges)) list.sort(byEdge)
  const oldC = compositesOf(existing)
  const newC = compositesOf(draft)
  const composites = { added: [], removed: [], changed: [] }
  for (const ref of Object.keys(newC)) {
    if (!Object.hasOwn(oldC, ref)) composites.added.push({ ref, composite: newC[ref] })
    else if (canonComposite(oldC[ref]) !== canonComposite(newC[ref]))
      composites.changed.push({ ref, composite: newC[ref], was: oldC[ref] })
  }
  for (const ref of Object.keys(oldC))
    if (!Object.hasOwn(newC, ref)) composites.removed.push({ ref, composite: oldC[ref] })
  for (const list of Object.values(composites)) list.sort((a, b) => cmp(a.ref, b.ref))
  const empty = [...Object.values(edges), ...Object.values(composites)].every((l) => !l.length)
  return { edges, composites, empty }
}

/**
 * Merge a new draft into an existing map. The existing map is the base: name, match, nodes, provenance,
 * `complete` and anything hand-written stay as they are (the caller decides labels and whether to reset
 * `complete`). Unchanged edges keep their ref and note; a changed edge takes the new observation and loses its
 * old ref and note; new edges are appended. Existing edges and composites the draft did not observe are kept
 * unless `removeMissing` is true (a partial run must not delete). A from and key counts as observed when the
 * draft has an edge for it or lists the key in that node's wrap, and then the draft wins: a kept edge that
 * the draft saw wrapping is dropped, and a kept wrap entry the draft saw leave is removed. Returns
 * { map, diff, validation } on deep copies (the inputs are never changed or shared); an invalid draft shows
 * only as validation.ok === false. Throws a TypeError when either map is not an object or its edges are not a
 * list.
 */
function mergeUpdate(existing, draft, { removeMissing = false } = {}) {
  for (const [label, m] of [
    ['existing', existing],
    ['draft', draft],
  ]) {
    if (!isObject(m)) throw new TypeError(`${label} map must be an object`)
    if (m.edges !== undefined && !Array.isArray(m.edges)) throw new TypeError(`${label} map edges must be a list`)
    if (m.composites !== undefined && !isObject(m.composites))
      throw new TypeError(`${label} map composites must be an object`)
  }
  const diff = diffMaps(existing, draft)
  const old = structuredClone(existing)
  const fresh = structuredClone(draft)
  const after = indexEdges(fresh)
  const drafted = new Set(edgesOf(fresh).map((e) => `${e.from}|${e.key}`))
  const wrapped = new Set()
  for (const [ref, c] of Object.entries(compositesOf(fresh)))
    if (c && Array.isArray(c.wrap)) for (const k of c.wrap) wrapped.add(`${ref}|${k}`)
  const out = []
  const seen = new Set()
  for (const e of edgesOf(old)) {
    const id = edgeId(e)
    const f = after.get(id)
    if (!f) {
      if (!removeMissing && !wrapped.has(`${e.from}|${e.key}`)) out.push(e)
      continue
    }
    seen.add(id)
    if (sameTo(e.to, f.to)) {
      if (f.observed !== undefined) e.observed = f.observed
      out.push(e)
    } else {
      const changed = { ...f }
      if (e.when !== undefined) changed.when = e.when
      out.push(changed)
    }
  }
  for (const e of edgesOf(fresh)) if (!seen.has(edgeId(e))) out.push(e)
  const map = { ...old, edges: out }
  const oldC = compositesOf(old)
  const newC = compositesOf(fresh)
  const composites = {}
  for (const ref of Object.keys(oldC)) {
    if (removeMissing && !Object.hasOwn(newC, ref)) continue
    const c = oldC[ref]
    if (c && Array.isArray(c.wrap) && !Object.hasOwn(newC, ref)) {
      c.wrap = c.wrap.filter((k) => !drafted.has(`${ref}|${k}`))
      if (!c.wrap.length) delete c.wrap
    }
    if (c && Object.keys(c).length) composites[ref] = c
  }
  for (const ref of Object.keys(newC)) composites[ref] = newC[ref]
  if (Object.keys(composites).length) map.composites = composites
  else delete map.composites
  return { map, diff, validation: maps.validateMap(map) }
}

module.exports = { DEFAULTS, MAX_BUDGET, guardAdapter, plan, explore, diffMaps, mergeUpdate }
