import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import e2e from '../lib/e2e/run.js'
import { loadConfig, resolveE2eScreens, ConfigError } from '../lib/config.js'

// Screen map references: the project library (`e2e.screens`), a flow's `config.screens` narrowing, and the set
// resolved for each unit before it touches the device. Temporary directories, fake device, no lease, no sleep.
const require = createRequire(import.meta.url)
const { parseFlow, FlowError } = require('../lib/e2e/flow.js')
const netSteps = require('../lib/e2e/net-steps.js')

const map = (name) => ({
  schema: 'brighttest-screen/v1',
  name,
  match: { present: [`${name}-a`, `${name}-b`] },
  edges: [{ from: `${name}-a`, key: 'Down', to: `${name}-b` }],
})

let dir
const put = (rel, text) => {
  const file = path.join(dir, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text))
  return file
}
const putMap = (rel, name) => put(rel, map(name))
const flowText = (screens, body = '  - home\n') =>
  `appId: dev\n${screens === undefined ? '' : `config:\n  screens: ${screens}\n`}steps:\n${body}`

let calls
const makeDevice = () => {
  const touch = (n) => async () => {
    calls.push(n)
    return n === 'deviceInfo' ? { model: 'Stub', firmware: '1', developerEnabled: true } : 200
  }
  return {
    deviceInfo: touch('deviceInfo'),
    keypress: touch('keypress'),
    launch: touch('launch'),
    ecpGet: touch('ecpGet'),
  }
}
const acquireForLane = async () => ({ lease: { release() {} } })

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-screen-refs-'))
  calls = []
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

const out = (spy) => spy.mock.calls.map((c) => String(c[0])).join('')
// The run opens its LAN hub on the configured port (default 8790). Listen on an ephemeral port instead so parallel test
// files (or two copies of this one) never collide on it.
const startLanHub = (o) => require('../lib/instrument/hub.js').startLanHub({ ...o, port: 0 })
const runFlows = (cfg, flows, deps = {}) =>
  e2e.run(
    cfg,
    { e2eAction: 'run', flows, host: 'h1', screenshotsMode: 'off', logs: false, cwd: dir },
    { createDevice: makeDevice, acquireForLane, startLanHub, ...deps },
  )

describe('finding labels', () => {
  it('match a map file by name whichever separator the label uses', () => {
    const at = (file) => [{ file, pointer: '/edges/0/key', message: 'x' }]
    expect(e2e.hasInvalidMapFile(at('screens\\settings-menu.screen.json'), 'settings-menu')).toBe(true)
    expect(e2e.hasInvalidMapFile(at('screens/settings-menu.screen.json'), 'settings-menu')).toBe(true)
    expect(e2e.hasInvalidMapFile(at('a\\b\\settings-menu.screen.json'), 'menu')).toBe(false)
    expect(e2e.hasInvalidMapFile(at('settings-menu.screen.json'), 'settings-menu')).toBe(true)
  })

  it('show forward slashes whatever the platform separator is', () => {
    const f = {
      file: 'screens\\broken.screen.json',
      pointer: '/edges/0/key',
      message: 'name "a" is also used by screens\\other.screen.json',
    }
    expect(e2e.screenFindingText(f, '\\')).toBe(
      'screens/broken.screen.json /edges/0/key: name "a" is also used by screens/other.screen.json',
    )
    expect(e2e.screenFindingText({ ...f, file: 'a/b.screen.json', message: 'x\\y' }, '/')).toBe(
      'a/b.screen.json /edges/0/key: x\\y',
    )
  })
})

describe('e2e.screens in the project config', () => {
  it('no value means no maps', () => {
    expect(resolveE2eScreens({})).toEqual([])
    expect(resolveE2eScreens({ e2e: {} })).toEqual([])
    expect(resolveE2eScreens(loadConfig(dir, null))).toEqual([])
  })

  it('takes a string or a list, read from brighttest.json', () => {
    put('brighttest.json', { e2e: { screens: 'flows/screens' } })
    expect(resolveE2eScreens(loadConfig(dir, null))).toEqual(['flows/screens'])
    put('brighttest.json', { e2e: { screens: ['flows/screens', 'extra/home-grid.screen.json'] } })
    expect(resolveE2eScreens(loadConfig(dir, null))).toEqual(['flows/screens', 'extra/home-grid.screen.json'])
  })

  it('a number or an object is a config error naming the key', () => {
    for (const bad of [5, { dir: 'x' }, true]) {
      const fn = () => resolveE2eScreens({ e2e: { screens: bad } })
      expect(fn).toThrow(ConfigError)
      expect(fn).toThrow(/^e2e\.screens must be a path or a list of paths/)
    }
    expect(() => resolveE2eScreens({ e2e: { screens: ['ok', 3] } })).toThrow(
      /^e2e\.screens\[1\] must be a non-empty path/,
    )
    expect(() => resolveE2eScreens({ e2e: { screens: '' } })).toThrow(/^e2e\.screens must be a non-empty path/)
    expect(() => resolveE2eScreens({ e2e: 'x' })).toThrow(/^e2e must be an object/)
  })

  it('a bad shape stops the run with exit 2 before any device call', async () => {
    const flow = put('a.e2e.yaml', flowText(undefined))
    const cfg = { ...loadConfig(dir, null), e2e: { screens: 7 } }
    const err = vi.mocked(process.stderr.write)
    expect(await runFlows(cfg, [flow])).toBe(2)
    expect(out(err)).toMatch(/e2e\.screens must be a path or a list of paths/)
    expect(calls).toEqual([])
  })
})

describe('config.screens in a flow', () => {
  it('parses names, paths, a block list and []', () => {
    expect(parseFlow(flowText('[settings-menu, home-grid]')).config.screens).toEqual(['settings-menu', 'home-grid'])
    expect(parseFlow(flowText('[maps/x.screen.json]')).config.screens).toEqual(['maps/x.screen.json'])
    expect(parseFlow(flowText('[]')).config.screens).toEqual([])
    expect(
      parseFlow('appId: dev\nconfig:\n  screens:\n    - a\n    - b.screen.json\nsteps:\n  - home\n').config.screens,
    ).toEqual(['a', 'b.screen.json'])
    expect(parseFlow(flowText(undefined)).config.screens).toBeUndefined()
  })

  it('anything else is a flow validation error', () => {
    for (const bad of ['settings-menu', '5', '{a: 1}', '[1]', '[""]']) {
      let err
      try {
        parseFlow(flowText(bad))
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(FlowError)
      expect(err.validation).toBe(true)
      expect(err.message).toMatch(/^config\.screens/)
    }
  })
})

describe('resolving the maps of a run', () => {
  const library = () => {
    putMap('screens/settings-menu.screen.json', 'settings-menu')
    putMap('screens/home-grid.screen.json', 'home-grid')
  }
  const cfgFor = (screens) => ({ ...loadConfig(dir, null), e2e: { screens } })
  // The set each unit ran with, read from the context the step executor receives.
  const watch = () => {
    const seen = []
    vi.spyOn(netSteps, 'execStep').mockImplementation(async (step, ctx) => {
      seen.push({ flow: path.basename(ctx.flow.file), names: ctx.screens.map((m) => m.name), maps: ctx.screens })
      return { detail: 'ok' }
    })
    return seen
  }
  const probe = '  - clearHttp\n'

  it('omitted: every map of the library; two units share the same set', async () => {
    library()
    const a = put('flows/a.e2e.yaml', flowText(undefined, probe))
    const b = put('flows/b.e2e.yaml', flowText(undefined, probe))
    const seen = watch()
    expect(await runFlows(cfgFor('screens'), [a, b])).toBe(0)
    expect(seen.map((s) => s.names)).toEqual([
      ['home-grid', 'settings-menu'],
      ['home-grid', 'settings-menu'],
    ])
    expect(seen[1].maps[0]).toBe(seen[0].maps[0])
  })

  it('no e2e.screens: no maps, and a flow without screens runs as before', async () => {
    const a = put('flows/a.e2e.yaml', flowText(undefined, probe))
    const seen = watch()
    expect(await runFlows(loadConfig(dir, null), [a])).toBe(0)
    expect(seen[0].names).toEqual([])
  })

  it('names narrow the set in the flow order; a path is relative to the flow file; [] turns maps off', async () => {
    library()
    putMap('flows/local/extra.screen.json', 'extra')
    const names = put('flows/names.e2e.yaml', flowText('[settings-menu, home-grid]', probe))
    const file = put('flows/file.e2e.yaml', flowText('[local/extra.screen.json]', probe))
    const off = put('flows/off.e2e.yaml', flowText('[]', probe))
    const seen = watch()
    expect(await runFlows(cfgFor('screens'), [names, file, off])).toBe(0)
    expect(seen.map((s) => [s.flow, s.names])).toEqual([
      ['names.e2e.yaml', ['settings-menu', 'home-grid']],
      ['file.e2e.yaml', ['extra']],
      ['off.e2e.yaml', []],
    ])
  })

  it('an unknown name or a missing path is a usage error before any device call', async () => {
    library()
    const err = vi.mocked(process.stderr.write)
    const bad = put('flows/bad.e2e.yaml', flowText('[settings-menu, nope]'))
    expect(await runFlows(cfgFor('screens'), [bad])).toBe(2)
    expect(out(err)).toMatch(/flows\/bad\.e2e\.yaml \/config\/screens\/1: no screen map named "nope"/)
    expect(out(err)).not.toMatch(/bad\.e2e\.yaml: .*bad\.e2e\.yaml/)
    err.mockClear()
    const gone = put('flows/gone.e2e.yaml', flowText('[missing.screen.json]'))
    expect(await runFlows(cfgFor('screens'), [gone])).toBe(2)
    expect(out(err)).toMatch(/flows\/gone\.e2e\.yaml/)
    expect(calls).toEqual([])
  })

  it('a map that fails validation stops that unit before the device is touched; the others still run', async () => {
    library()
    put('screens/broken.screen.json', { ...map('broken'), edges: [{ from: 'x', key: 'Sideways', to: 'y' }] })
    const stop = put('flows/stop.e2e.yaml', flowText(undefined, '  - launch\n'))
    const fine = put('flows/fine.e2e.yaml', flowText('[]', probe))
    const seen = watch()
    const err = vi.mocked(process.stderr.write)
    expect(await runFlows(cfgFor('screens'), [stop, fine])).toBe(1)
    expect(out(err)).toMatch(/flows\/stop\.e2e\.yaml[\s\S]*screens\/broken\.screen\.json \/edges\/0\/key/)
    expect(seen.map((s) => s.flow)).toEqual(['fine.e2e.yaml'])
    expect(calls).not.toContain('launch')
    expect(calls).toContain('deviceInfo')
    expect(out(vi.mocked(process.stdout.write))).not.toMatch(/stop\.e2e\.yaml/) // left out of the plan
  })

  it('every unit stopped: no device call at all (not even deviceInfo), exit 2', async () => {
    put('screens/broken.screen.json', '{ not json')
    const stop = put('flows/stop.e2e.yaml', flowText(undefined, '  - launch\n  - home\n'))
    const named = put('flows/named.e2e.yaml', flowText('[other]', '  - home\n'))
    expect(await runFlows(cfgFor('screens'), [stop, named])).toBe(2)
    expect(calls).toEqual([])
  })

  it('a flow with [] or only paths is not stopped by a broken library', async () => {
    put('screens/broken.screen.json', '{ not json')
    putMap('flows/own.screen.json', 'own')
    const off = put('flows/off.e2e.yaml', flowText('[]', probe))
    const own = put('flows/own.e2e.yaml', flowText('[own.screen.json]', probe))
    const seen = watch()
    expect(await runFlows(cfgFor('screens'), [off, own])).toBe(0)
    expect(seen.map((s) => s.names)).toEqual([[], ['own']])
  })

  it('a name-only flow still reports the findings of a broken library file', async () => {
    library()
    put('screens/broken.screen.json', '{ not json')
    const flow = put('flows/a.e2e.yaml', flowText('[settings-menu]', probe))
    const err = vi.mocked(process.stderr.write)
    expect(await runFlows(cfgFor('screens'), [flow])).toBe(2)
    expect(out(err)).toMatch(/screens\/broken\.screen\.json/)
    expect(calls).toEqual([])
  })

  it('a name that points at an invalid library map reports that map findings, not "unknown"', async () => {
    put('screens/settings-menu.screen.json', {
      ...map('settings-menu'),
      edges: [{ from: 'x', key: 'Sideways', to: 'y' }],
    })
    const flow = put('flows/a.e2e.yaml', flowText('[settings-menu]', probe))
    const err = vi.mocked(process.stderr.write)
    expect(await runFlows(cfgFor('screens'), [flow])).toBe(2)
    const text = out(err)
    expect(text).toMatch(/screens\/settings-menu\.screen\.json \/edges\/0\/key/)
    expect(text).toMatch(/"settings-menu" exists but is invalid/)
    expect(text).not.toMatch(/no screen map named/)
    expect(calls).toEqual([])
  })

  it('library-side errors stop before any device call: missing dir, outside the root, duplicate name', async () => {
    const flow = put('flows/a.e2e.yaml', flowText(undefined, probe))
    for (const screens of ['nowhere', '../outside']) {
      calls.length = 0
      expect(await runFlows(cfgFor(screens), [flow])).toBe(2)
      expect(calls).toEqual([])
    }
    putMap('one/dup.screen.json', 'dup')
    putMap('two/dup.screen.json', 'dup')
    put('two/dup2.screen.json', map('dup'))
    expect(await runFlows(cfgFor(['one', 'two']), [flow])).toBe(2)
    expect(calls).toEqual([])
  })

  it('an unreadable e2e.screens value of only spaces is a config error', () => {
    expect(() => resolveE2eScreens({ e2e: { screens: '   ' } })).toThrow(ConfigError)
    expect(() => resolveE2eScreens({ e2e: { screens: ['  '] } })).toThrow(/^e2e\.screens\[0\]/)
  })

  it('a subflow narrows while it runs and the parent set comes back', async () => {
    library()
    put('flows/sub.e2e.yaml', flowText('[home-grid]', probe))
    put('flows/plain.e2e.yaml', flowText(undefined, probe))
    const parent = put(
      'flows/parent.e2e.yaml',
      flowText(
        undefined,
        `${probe}  - runFlow: { file: sub.e2e.yaml }\n  - runFlow: { file: plain.e2e.yaml }\n${probe}`,
      ),
    )
    const seen = watch()
    expect(await runFlows(cfgFor('screens'), [parent])).toBe(0)
    expect(seen.map((s) => [s.flow, s.names])).toEqual([
      ['parent.e2e.yaml', ['home-grid', 'settings-menu']],
      ['sub.e2e.yaml', ['home-grid']],
      ['plain.e2e.yaml', ['home-grid', 'settings-menu']],
      ['parent.e2e.yaml', ['home-grid', 'settings-menu']],
    ])
  })

  it('a subflow naming an unknown map fails that step', async () => {
    library()
    put('flows/sub.e2e.yaml', flowText('[nope]', probe))
    const parent = put('flows/parent.e2e.yaml', flowText(undefined, '  - runFlow: { file: sub.e2e.yaml }\n'))
    watch()
    expect(await runFlows(cfgFor('screens'), [parent])).toBe(1)
    expect(out(vi.mocked(process.stdout.write))).toMatch(/runFlow sub\.e2e\.yaml: screen maps:.*"nope"/)
  })

  it('a subflow path is relative to the subflow file, not the parent', async () => {
    library()
    putMap('flows/sub/local.screen.json', 'local')
    put('flows/sub/sub.e2e.yaml', flowText('[local.screen.json]', probe))
    const parent = put('flows/parent.e2e.yaml', flowText(undefined, '  - runFlow: { file: sub/sub.e2e.yaml }\n'))
    const seen = watch()
    expect(await runFlows(cfgFor('screens'), [parent])).toBe(0)
    expect(seen.map((s) => [s.flow, s.names])).toEqual([['sub.e2e.yaml', ['local']]])
  })

  it('a subflow without its own screens inherits the parent narrowed set', async () => {
    library()
    put('flows/sub.e2e.yaml', flowText(undefined, probe))
    const parent = put('flows/parent.e2e.yaml', flowText('[settings-menu]', '  - runFlow: { file: sub.e2e.yaml }\n'))
    const seen = watch()
    expect(await runFlows(cfgFor('screens'), [parent])).toBe(0)
    expect(seen.map((s) => s.names)).toEqual([['settings-menu']])
  })

  it('flows never write maps', async () => {
    library()
    const a = put('flows/a.e2e.yaml', flowText(undefined, probe))
    watch()
    const before = fs.readdirSync(path.join(dir, 'screens')).sort()
    await runFlows(cfgFor('screens'), [a])
    expect(fs.readdirSync(path.join(dir, 'screens')).sort()).toEqual(before)
  })
})
