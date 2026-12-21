'use strict'
// Engine extension module for the rsg2-engine-backend tests (the launcher loads it into the render thread). What it
// does is chosen by BT_RSG2_CASE; results are printed as `RSG2RESULT <json>` lines and the app is told to finish by
// setting Scene.hostDone.
//   conformance  Roku's TM suite (BT_RSG2_SUITE: the suite bundled to CommonJS) on adapter + engine backend, one case each
//   simulation   seeded programs (BT_RSG2_SEEDS, comma list) on model vs engine backend; BT_RSG2_MUTANT breaks the engine
//   anchor       a type registered from a descriptor, XML instantiation, host and BrightScript writes, removal
//   throw        a hook that throws: the app must still finish
const { EngineBackend, createHostExtension } = require('../../lib/rsg2-host/engine-backend')
const { ModelBackend } = require('../../lib/rsg2-host/model-backend')
const { makeOurAdapter } = require('./rsg2-conformance-adapter')
const { collectCases, runCases } = require('./rsg2-suite-harness')
const { runSimulation } = require('./rsg2-simulation')

const out = (obj) => process.stdout.write(`RSG2RESULT ${JSON.stringify(obj)}\n`)

function mutate(backend, mutant) {
  if (mutant === 'insert-as-append') backend.insertBefore = (p, c) => EngineBackend.prototype.append.call(backend, p, c)
  if (mutant === 'drop-removed-ids') backend._forget = () => {}
  return backend
}

function conformance(ctx) {
  const { runTmConformance } = require(process.env.BT_RSG2_SUITE)
  const backends = []
  const factory = () => {
    const backend = new EngineBackend({ facade: ctx.facade, getInterpreter: () => ctx.interp })
    backends.push(backend)
    return makeOurAdapter({ backend })
  }
  const cases = collectCases(runTmConformance, factory)
  out({ case: 'conformance', results: runCases(cases, { after: () => backends.forEach((b) => b.dispose()) }) })
}

function simulation(ctx) {
  const seeds = String(process.env.BT_RSG2_SEEDS || '1')
    .split(',')
    .map(Number)
  const result = { case: 'simulation', ok: 0, failure: null, ops: {}, events: 0 }
  for (const seed of seeds) {
    const engine = mutate(
      new EngineBackend({ facade: ctx.facade, getInterpreter: () => ctx.interp }),
      process.env.BT_RSG2_MUTANT,
    )
    try {
      const r = runSimulation({
        seed,
        steps: Number(process.env.BT_RSG2_STEPS || 60),
        model: new ModelBackend(),
        engine,
      })
      result.ok++
      result.events += r.stats.events
      for (const [k, v] of Object.entries(r.stats.ops)) result.ops[k] = (result.ops[k] || 0) + v
    } catch (e) {
      result.failure = e.message
      break
    } finally {
      engine.dispose()
    }
  }
  out(result)
}

function behavior(ctx) {
  const backend = new EngineBackend({ facade: ctx.facade, getInterpreter: () => ctx.interp })
  const threw = (fn) => {
    try {
      fn()
      return null
    } catch (e) {
      return e.message
    }
  }
  const root = backend.createAnchor('b')
  const a = backend.createNode('Group')
  const b = backend.createNode('Group')
  backend.append(root, a)
  backend.append(a, b)
  const events = []
  backend.onFieldChange((e) => events.push(e))
  backend.observe(a, 'visible')
  backend.setField(a, 'visible', 'bool', true) // the default value: an equal write
  backend.setField(a, 'visible', 'bool', true)
  backend.setField(a, 'visible', 'null', null)
  backend.setFocus(b, true)
  const focused = backend.focusedId()
  backend.setFocus(b, false)
  const afterBlur = backend.focusedId()
  const kids = backend.createNode('Label')
  backend.append(b, kids)
  const checks = {
    cycle: threw(() => backend.append(b, a)),
    selfInsert: threw(() => backend.insertBefore(root, a, a)),
    notChild: threw(() => backend.insertBefore(root, kids, b)),
  }
  const removed = backend.remove(root, a)
  const sorted = (ids) => [...ids].sort((x, y) => x - y)
  out({
    case: 'behavior',
    events: events.map((e) => [e.field, e.kind, e.value === undefined ? null : e.value]),
    focusedIsB: focused === b,
    afterBlur,
    ...checks,
    removedAll: JSON.stringify(sorted(removed)) === JSON.stringify(sorted([a, b, kids])),
    alive: [a, b, kids].map((id) => backend.has(id)),
    unknownId: threw(() => backend.append(root, 99999)),
    deadId: threw(() => backend.setField(a, 'x', 'int', 1)),
    inPrefix: (() => {
      const r = backend.createAnchor('b2')
      backend.setField(r, 'in:note', 'string', 'hi')
      return backend.getField(r, 'in:note')
    })(),
    unknownType: threw(() => backend.createNode('NoSuchNodeType')),
  })
}

function anchor(ctx) {
  const backend = new EngineBackend({ facade: ctx.facade, getInterpreter: () => ctx.interp })
  const scene = ctx.facade.scene()
  const seam = ctx.facade.childrenOf(scene).find((n) => ctx.facade.typeOf(n) === 'Seam')
  if (!seam) throw new Error('no Seam child under the Scene')
  const seamId = backend.adoptAnchor(seam)
  const sceneId = backend.parentOf(seamId)
  const events = []
  backend.onFieldChange((e) => events.push(e))
  backend.observe(seamId, 'title')
  backend.setField(seamId, 'in:picked', 'string', 'hello') // BrightScript observes `picked`
  const made = backend.createAnchor('Seam') // the registered type through createAnchor
  const state = { stage: 'poke', made: backend.typeOf(made), fromXml: backend.getField(seamId, 'title') }
  backend.setField(sceneId, 'poke', 'string', 'x') // BrightScript answers by writing seam.title
  ctx.state = { backend, seamId, events, state, made, deadline: 0, done: false }
}

function anchorPump(ctx) {
  const s = ctx.state
  if (s.done) return
  s.backend.pump()
  s.deadline = s.deadline || Date.now() + 10000
  if (Date.now() < s.deadline && !s.events.length) return
  s.done = true
  const detached = s.backend.createNode('Label')
  s.backend.append(s.seamId, detached)
  const removed = s.backend.remove(s.seamId, detached)
  out({
    case: 'anchor',
    state: s.state,
    events: s.events,
    removed: removed.length,
    stillThere: s.backend.has(detached),
    bsSaw: ctx.facade.readField(ctx.facade.scene(), 'seen'),
  })
  finish(ctx)
}

function finish(ctx) {
  ctx.facade.writeField(ctx.facade.scene(), 'hostDone', 'bool', true)
}

const CASES = {
  conformance: { ready: conformance },
  simulation: { ready: simulation },
  behavior: { ready: behavior },
  anchor: { ready: anchor, pump: anchorPump },
  throw: {
    ready() {
      throw new Error('boom from onReady')
    },
  },
}

const kase = CASES[process.env.BT_RSG2_CASE]
if (!kase) throw new Error(`unknown BT_RSG2_CASE ${process.env.BT_RSG2_CASE}`)

const { BrightScriptExtension } = createHostExtension({
  engineMain: process.env.BT_RSG2_ENGINE,
  name: 'bt-rsg2-host',
  onInit(ctx) {
    ctx.facade.registerNodeType({
      name: 'Seam',
      fields: [
        { id: 'title', type: 'string' },
        { id: 'picked', type: 'string' },
      ],
    })
  },
  isReady(ctx) {
    const done = ctx.facade.readField(ctx.facade.scene(), 'hostReady')
    return Boolean(done) && done.value === true
  },
  onReady(ctx) {
    kase.ready(ctx)
    if (!kase.pump) finish(ctx)
  },
  onPump(ctx) {
    if (kase.pump) kase.pump(ctx)
  },
  onError(e, hook, ctx) {
    out({ case: process.env.BT_RSG2_CASE, error: { hook, message: e.message } })
    if (ctx.facade && ctx.facade.scene()) finish(ctx)
  },
})

module.exports = { BrightScriptExtension }
