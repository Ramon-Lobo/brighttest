import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest'
import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { loadSgFacade, probeSgFacade, SgFacadeCapabilityError } = require('../lib/rsg2-host/sg-facade.js')
const { createHostExtension } = require('../lib/rsg2-host/engine-backend.js')

const ROOT = path.resolve(import.meta.dirname, '..')
const engineMain = require.resolve('@ramonlobo/brs-node')
const LAUNCH = path.join(ROOT, 'test/support/rsg2-engine-launch.js')
const CASE_MODULE = path.join(ROOT, 'test/support/rsg2-engine-case.js')
const APP = path.join(ROOT, 'test/fixtures/rsg2-host-app')
const SUITE_INDEX = path.join(ROOT, 'test/fixtures/rsg2-conformance/contract/conformance/index.ts')
const CASE_IDS = ['[S1]', '[H1]', '[H2]', '[H3]', '[H4]', '[H5]', '[H6]', '[H7]', '[H7b]', '[H8]', '[H9]']

let scratch
let suiteBundle

// Roku's suite is TypeScript: bundle it to one CommonJS file the engine's render thread can require.
beforeAll(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rsg2-engine-'))
  const entry = path.join(scratch, 'suite-entry.js')
  fs.writeFileSync(entry, `exports.runTmConformance = require(${JSON.stringify(SUITE_INDEX)}).runTmConformance\n`)
  suiteBundle = path.join(scratch, 'suite.cjs')
  require('esbuild').buildSync({
    entryPoints: [entry],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    outfile: suiteBundle,
    logLevel: 'error',
  })
})

afterAll(() => {
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true })
})

// Starts the engine on the fixture app with the case extension; resolves { results: {case: payload}, exit, stdout }.
function runCase(name, extraEnv = {}) {
  const env = {
    ...process.env,
    BT_RSG2_CASE: name,
    BT_RSG2_ENGINE: engineMain,
    BT_RSG2_SUITE: suiteBundle,
    ...extraEnv,
  }
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [LAUNCH, engineMain, APP, CASE_MODULE],
      { env, timeout: 120000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && error.killed) return reject(new Error(`engine run "${name}" timed out\n${stdout}\n${stderr}`))
        const results = {}
        for (const line of stdout.split('\n')) {
          if (line.startsWith('RSG2RESULT ')) {
            const payload = JSON.parse(line.slice('RSG2RESULT '.length))
            results[payload.case] = payload
          }
        }
        const exit = /^EXIT (\S+)/m.exec(stdout)
        resolve({ results, exit: exit ? exit[1] : null, stdout, stderr, code: error ? error.code : 0 })
      },
    )
  })
}

describe('engine backend on the headless engine', () => {
  test('Roku conformance suite (unmodified) passes 11/11 on the adapter + engine backend', async () => {
    const run = await runCase('conformance')
    const results = run.results.conformance.results
    expect(Object.keys(results)).toEqual(CASE_IDS)
    expect(Object.values(results).filter(Boolean)).toEqual([])
    expect(run.exit).toBe('EXIT_USER_NAV')
  }, 120000)

  test('seeded simulation: 30 random programs agree between the model and the engine backend', async () => {
    const seeds = Array.from({ length: 30 }, (_, i) => i + 1).join(',')
    const run = await runCase('simulation', { BT_RSG2_SEEDS: seeds, BT_RSG2_STEPS: '80' })
    const sim = run.results.simulation
    expect(sim.failure).toBe(null)
    expect(sim.ok).toBe(30)
    // The programs must exercise the operations and produce field events, or agreement would mean nothing.
    for (const op of ['create', 'append', 'insert', 'remove', 'set', 'observe', 'unobserve', 'focus']) {
      expect(sim.ops[op]).toBeGreaterThan(10)
    }
    expect(sim.events).toBeGreaterThan(100)
  }, 120000)

  test('the simulation names the seed and the step when an engine backend misorders insertBefore', async () => {
    const run = await runCase('simulation', {
      BT_RSG2_SEEDS: '1,2,3,4,5,6,7,8',
      BT_RSG2_STEPS: '80',
      BT_RSG2_MUTANT: 'insert-as-append',
    })
    expect(run.results.simulation.failure).toMatch(/^simulation seed=\d+ step=\d+ op=\{"op":"insert".*children model/)
  }, 120000)

  test('the simulation catches an engine backend that keeps ids of removed nodes alive', async () => {
    const run = await runCase('simulation', {
      BT_RSG2_SEEDS: '1,2,3,4,5,6,7,8',
      BT_RSG2_STEPS: '80',
      BT_RSG2_MUTANT: 'drop-removed-ids',
    })
    expect(run.results.simulation.failure).toMatch(
      /^simulation seed=\d+ step=\d+ op=\{"op":"remove".*engine kept removed node/,
    )
  }, 120000)

  test('behaviors the engine decides: equal writes notify, null, focus, cycles, removal, dead ids, in: prefix', async () => {
    const r = (await runCase('behavior')).results.behavior
    expect(r.events).toEqual([
      ['visible', 'bool', true], // a write of the field's default
      ['visible', 'bool', true], // the same value again
      ['visible', 'bool', false], // null: the engine coerces invalid to the type default; the event still fires
    ])
    expect(r.focusedIsB).toBe(true)
    expect(r.afterBlur).toBe(null)
    expect(r.cycle).toMatch(/cannot be placed under itself or a descendant/)
    expect(r.selfInsert).toMatch(/before itself/)
    expect(r.notChild).toMatch(/is not a child of/)
    expect(r.removedAll).toBe(true) // child removal returns the whole subtree
    expect(r.alive).toEqual([false, false, false])
    expect(r.unknownId).toMatch(/unknown node id/)
    expect(r.deadId).toMatch(/unknown node id/)
    expect(r.inPrefix).toEqual({ kind: 'string', value: 'hi' })
    expect(r.unknownType).toMatch(/cannot create a node of type "NoSuchNodeType"/)
  }, 120000)

  test('an anchor type registered from a descriptor: XML instantiation, host write seen by BrightScript, BrightScript write seen by the host', async () => {
    const run = await runCase('anchor')
    const a = run.results.anchor
    expect(a.state.made).toBe('Seam') // createAnchor built the registered type
    expect(a.state.fromXml).toEqual({ kind: 'string', value: 'from-xml' }) // the XML attribute reached the descriptor field
    expect(a.bsSaw).toEqual({ kind: 'string', value: 'picked=hello' })
    expect(run.stdout).toContain('APP saw picked=hello')
    expect(a.events).toEqual([{ id: expect.any(Number), field: 'title', kind: 'string', value: 'bs-x' }])
    expect(a.removed).toBe(1)
    expect(a.stillThere).toBe(false)
  }, 120000)

  test('an extension hook that throws is reported once, disables the host, and the app still finishes', async () => {
    const run = await runCase('throw')
    expect(run.results.throw.error).toEqual({ hook: 'tick', message: 'boom from onReady' })
    expect(run.stdout).toContain('APP done=true')
    expect(run.exit).toBe('EXIT_USER_NAV')
  }, 120000)
})

describe('host extension hooks (fake facade)', () => {
  const fakeFacade = (over = {}) => ({ inTaskThread: () => false, scene: () => ({}), ...over })
  const make = (options) => {
    const errors = []
    const { BrightScriptExtension, ctx } = createHostExtension({
      engineMain: '/x',
      loadFacade: () => fakeFacade(options.facade),
      onError: (e, hook) => errors.push([hook, e.message]),
      ...options,
    })
    return { ext: new BrightScriptExtension(), errors, ctx }
  }

  test('every hook the engine defines is guarded: a throw never escapes and later hooks do nothing', () => {
    let calls = 0
    const { ext, errors } = make({
      onReady() {
        calls++
        throw new Error('boom')
      },
    })
    for (const hook of ['onInit', 'tick', 'onMessageLoop', 'onBeforeExecute', 'updateSourceMap', 'execTask']) {
      expect(typeof ext[hook]).toBe('function')
    }
    expect(() => ext.tick({})).not.toThrow()
    expect(errors).toEqual([['tick', 'boom']])
    ext.tick({})
    ext.onMessageLoop({})
    ext.onInit({})
    expect(calls).toBe(1)
    expect(errors).toHaveLength(1)
  })

  test('a facade that fails to load disables the host and is reported', () => {
    const errors = []
    const { BrightScriptExtension } = createHostExtension({
      engineMain: '/x',
      loadFacade() {
        throw new SgFacadeCapabilityError(['Node#appendChildToParent'], '9.9.9')
      },
      onError: (e, hook) => errors.push([hook, e.code]),
    })
    const ext = new BrightScriptExtension()
    expect(() => ext.onInit({})).not.toThrow()
    expect(errors).toEqual([['onInit', 'BT-RSG2-ENGINE-CAPS']])
  })

  test('a throwing error handler does not escape either', () => {
    const { BrightScriptExtension } = createHostExtension({
      engineMain: '/x',
      loadFacade: () => fakeFacade(),
      onReady() {
        throw new Error('first')
      },
      onError() {
        throw new Error('second')
      },
    })
    const ext = new BrightScriptExtension()
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      expect(() => ext.tick({})).not.toThrow()
      expect(String(write.mock.calls[0][0])).toContain('error handler failed: second')
    } finally {
      write.mockRestore()
    }
  })

  test('task threads and re-entrant calls do nothing; onReady waits for the Scene and isReady', () => {
    const seen = []
    let ready = false
    let scene = null
    let task = false
    const { ext } = make({
      facade: { inTaskThread: () => task, scene: () => scene },
      isReady: () => ready,
      onReady() {
        seen.push('ready')
        ext.tick({}) // a hook inside a hook is a no-op
      },
      onPump() {
        seen.push('pump')
      },
    })
    ext.tick({})
    expect(seen).toEqual([])
    scene = {}
    ext.tick({})
    expect(seen).toEqual([])
    ready = true
    ext.tick({})
    ext.tick({})
    expect(seen).toEqual(['ready', 'pump'])
    task = true
    ext.tick({})
    expect(seen).toEqual(['ready', 'pump'])
  })
})

describe('sg-facade capability probe', () => {
  const real = () => ({ brs: require(engineMain), sg: require(path.join(path.dirname(engineMain), 'brs-sg.node.js')) })

  test('the pinned engine provides everything the facade uses', () => {
    const { brs, sg } = real()
    expect(probeSgFacade(brs, sg)).toEqual([])
    const facade = loadSgFacade({ engineMain })
    expect(facade.inTaskThread()).toBe(false)
    expect(typeof facade.engineVersion).toBe('string')
  })

  test('a missing export or Node member fails closed, naming each one and the repin', () => {
    const { brs, sg } = real()
    const brokenSg = { ...sg, createNode: undefined }
    const proto = Object.create(sg.Node.prototype)
    proto.removeChildrenAtIndex = undefined
    const brokenNode = function Node() {}
    brokenNode.prototype = proto
    const missing = probeSgFacade(brs, { ...brokenSg, Node: brokenNode })
    expect(missing).toContain('sg.createNode')
    expect(missing).toContain('Node#removeChildrenAtIndex')
    let error
    try {
      loadSgFacade({ modules: { brs, sg: { ...brokenSg, Node: brokenNode } } })
    } catch (e) {
      error = e
    }
    expect(error).toBeInstanceOf(SgFacadeCapabilityError)
    expect(error.code).toBe('BT-RSG2-ENGINE-CAPS')
    expect(error.missing).toEqual(missing)
    expect(error.message).toContain('sg.createNode')
    expect(error.message).toContain('repin')
  })

  test('an engine without the SceneGraph module, or a relative path, is refused', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsg2-noengine-'))
    try {
      fs.mkdirSync(path.join(dir, 'bin'))
      fs.writeFileSync(path.join(dir, 'bin/brs.node.js'), 'module.exports = {}\n')
      expect(() => loadSgFacade({ engineMain: path.join(dir, 'bin/brs.node.js') })).toThrow(SgFacadeCapabilityError)
      expect(() => loadSgFacade({ engineMain: 'bin/brs.node.js' })).toThrow(/absolute path/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
