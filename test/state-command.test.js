import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { run } = require('../lib/state-command.js')
const { createFakeRoku } = require('./fixtures/fake-roku/server.js')
const cli = path.join(__dirname, '..', 'bin', 'cli.js')

// Unit: fake lease, fake device command, fake readStateView. No device, no network, no sleep.
function harness({ view, readError, leaseCode, target } = {}) {
  const calls = { acquire: [], read: [], released: 0, announced: 0 }
  const out = []
  const err = []
  // What had been written when the lease was released: nothing may be printed while the device is held.
  const lease = {
    release: () => {
      calls.released++
      calls.atRelease = { out: out.length, err: err.length }
    },
  }
  const deps = {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    deviceCommand: {
      ambiguousHostMessage: () => null,
      resolveTarget: () => target || { host: '192.0.2.10', password: null, source: 'flag', ecpPort: 8060 },
      announceCachedHost: () => {
        calls.announced++
      },
    },
    acquireForLane: async (a) => {
      calls.acquire.push(a)
      return leaseCode != null ? { code: leaseCode } : { lease }
    },
    createDevice: (o) => ({ fake: true, ...o }),
    appstate: {
      stateMasks: (cfg) => (cfg.instrument && cfg.instrument.state.redact.paths) || [],
      readStateView: async (device, o) => {
        calls.read.push({ device, o })
        if (readError) throw readError
        return view
      },
    },
  }
  return { deps, calls, out, err }
}
const view = { source: 'agent', layer: 'scene', value: { current: 'Home' }, bytes: 2314, seq: 4, truncated: [] }
const coded = (code, message, data) => Object.assign(new Error(message), { code, ...(data ? { data } : {}) })

describe('state get (unit)', () => {
  it('human mode: header on stderr, indented JSON on stdout, lease taken without hygiene and released', async () => {
    const h = harness({ view: { ...view, path: 'current' } })
    const code = await run({ layer: 'scene', path: 'current' }, {}, h.deps)
    expect(code).toBe(0)
    expect(h.err.join('')).toBe('state from agent node, layer scene, path current, 2,314 bytes\n')
    expect(h.out.join('')).toBe(JSON.stringify({ current: 'Home' }, null, 2) + '\n')
    expect(h.calls.read[0].o).toMatchObject({ layer: 'scene', path: 'current', maxBytes: 128 * 1024 })
    const a = h.calls.acquire[0]
    expect(a.hygiene).toBe(false)
    expect(a.allowBypass).toBe(false)
    expect(a.opts.wait).toBe('0')
    expect(a.opts.purpose).toBe('state get')
    expect(h.calls.released).toBe(1)
    expect(h.calls.atRelease).toEqual({ out: 0, err: 0 })
  })

  it('header has no layer or path part when none was asked for', async () => {
    const h = harness({ view: { source: 'legacy', value: {}, bytes: 2 } })
    await run({}, {}, h.deps)
    expect(h.err.join('')).toBe('state from legacy node, 2 bytes\n')
  })

  it('--json prints the view as one line; --wait and --purpose reach the lease', async () => {
    const h = harness({ view })
    const code = await run({ json: true, wait: '5s', purpose: 'check', as: 'dev#1' }, {}, h.deps)
    expect(code).toBe(0)
    expect(h.out).toHaveLength(1)
    expect(h.out[0].endsWith('\n')).toBe(true)
    expect(JSON.parse(h.out[0])).toEqual(view)
    expect(h.err).toEqual([])
    expect(h.calls.acquire[0].opts).toMatchObject({ wait: '5s', purpose: 'check', as: 'dev#1' })
  })

  it('passes the configured masks to the read', async () => {
    const h = harness({ view })
    await run({}, { instrument: { state: { redact: { paths: ['global.x'] } } } }, h.deps)
    expect(h.calls.read[0].o.masks).toEqual(['global.x'])
  })

  it.each([
    ['STATE_NOT_PUBLISHED', 3],
    ['STATE_UNREADABLE', 1],
    ['STATE_LAYER_NOT_FOUND', 1],
    ['STATE_PATH_NOT_FOUND', 1],
    ['APP_STATE_TOO_LARGE', 1],
    ['ECONNREFUSED', 1],
  ])('maps %s to exit %i, releases the lease', async (code, exit) => {
    const h = harness({ readError: coded(code, 'boom', { keys: ['a'] }) })
    expect(await run({}, {}, h.deps)).toBe(exit)
    expect(h.err.join('')).toContain('boom')
    expect(h.out).toEqual([])
    expect(h.calls.released).toBe(1)
    expect(h.calls.atRelease).toEqual({ out: 0, err: 0 })
  })

  it('--json error object on stdout, nothing on stderr', async () => {
    const h = harness({ readError: coded('STATE_PATH_NOT_FOUND', 'no value at "x"', { keys: ['a', 'b'] }) })
    expect(await run({ json: true }, {}, h.deps)).toBe(1)
    expect(JSON.parse(h.out[0])).toEqual({
      error: { code: 'STATE_PATH_NOT_FOUND', message: 'no value at "x"', data: { keys: ['a', 'b'] } },
    })
    expect(h.err).toEqual([])
    expect(h.calls.atRelease).toEqual({ out: 0, err: 0 })
  })

  it('a bad --ecp-port (resolveTarget throws) is a usage error, not a crash', async () => {
    const h = harness({ view })
    h.deps.deviceCommand.resolveTarget = () => {
      throw new Error('invalid ECP port "abc"')
    }
    expect(await run({}, {}, h.deps)).toBe(2)
    expect(h.err.join('')).toContain('invalid ECP port "abc"')
    const j = harness({ view })
    j.deps.deviceCommand.resolveTarget = h.deps.deviceCommand.resolveTarget
    expect(await run({ json: true }, {}, j.deps)).toBe(2)
    expect(JSON.parse(j.out[0]).error).toMatchObject({ code: 'USAGE', data: null })
    expect(j.calls.acquire).toEqual([])
  })

  it('a plain error without a code still exits 1 with a null data field', async () => {
    const h = harness({ readError: new Error('socket hang up') })
    expect(await run({ json: true }, {}, h.deps)).toBe(1)
    expect(JSON.parse(h.out[0]).error).toMatchObject({ code: 'STATE_READ_FAILED', data: null })
  })

  it('busy lease: exit 75 and no read (the holder line comes from the lease helper)', async () => {
    const h = harness({ view, leaseCode: 75 })
    expect(await run({}, {}, h.deps)).toBe(75)
    expect(h.calls.read).toEqual([])
    expect(h.out).toEqual([])
  })

  it('busy lease with --json adds an error object', async () => {
    const h = harness({ view, leaseCode: 75 })
    expect(await run({ json: true }, {}, h.deps)).toBe(75)
    expect(JSON.parse(h.out[0]).error.code).toBe('LEASE_BUSY')
  })

  it('usage: empty --layer, and no device host', async () => {
    const h = harness({ view })
    expect(await run({ layer: '' }, {}, h.deps)).toBe(2)
    expect(h.err.join('')).toContain('--layer needs a value')
    const n = harness({ view, target: { host: null } })
    expect(await run({ json: true }, {}, n.deps)).toBe(2)
    expect(JSON.parse(n.out[0]).error.code).toBe('USAGE')
    expect(n.calls.acquire).toEqual([])
  })

  it('an ambiguous cached device is a usage error before any lease', async () => {
    const h = harness({ view })
    h.deps.deviceCommand.ambiguousHostMessage = () => 'multiple devices are cached'
    expect(await run({}, {}, h.deps)).toBe(2)
    expect(h.calls.acquire).toEqual([])
  })
})

// CLI against the fake Roku: the real binary, a temp lease dir and project, loopback only.
describe('brighttest state get (CLI, fake Roku)', () => {
  const doc = {
    v: 1,
    seq: 4,
    instrumented: true,
    thread: 'render',
    renderMs: 3,
    truncated: [],
    snapshot: {
      layers: {
        global: { channel: 'demo-app', cfg: { token: 'not-a-real-secret', n: 7 } },
        scene: { current: 'PlayerPanel' },
        focus: [{ id: 'rail' }],
      },
    },
  }
  let stub
  let bare
  let ecpPort
  let bareEcpPort
  let proj
  let leaseDir
  beforeAll(async () => {
    stub = createFakeRoku({ scenario: 'healthy', agentText: JSON.stringify(doc) })
    ecpPort = (await stub.start()).ecpPort
    bare = createFakeRoku({ scenario: 'system-dialog-root' }) // no agent node at all: nothing published
    bareEcpPort = (await bare.start()).ecpPort
    proj = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-state-'))
    leaseDir = path.join(proj, 'leases')
    fs.mkdirSync(leaseDir)
    fs.writeFileSync(
      path.join(proj, 'brighttest.json'),
      JSON.stringify({ instrument: { state: { redact: { paths: ['scene.current'] } } } }),
    )
  })
  afterAll(async () => {
    await stub.stop()
    await bare.stop()
    fs.rmSync(proj, { recursive: true, force: true })
  })
  const bt = (args, env = {}, dir = leaseDir) =>
    new Promise((resolve) => {
      const e = {
        ...process.env,
        BRIGHTTEST_LEASE_DIR: dir,
        ROKU_HOST: '127.0.0.1',
        ROKU_ECP_PORT: String(ecpPort),
        ...env,
      }
      delete e.ROKU_PASSWORD
      delete e.BRIGHTTEST_LEASE
      delete e.BRIGHTTEST_NO_LEASE
      execFile(
        process.execPath,
        [cli, 'state', ...args],
        { cwd: proj, env: e, timeout: 30000 },
        (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr }),
      )
    })

  // No holder is left behind: every lease key directory holds only its bookkeeping files, and the log says released.
  const noHolder = (dir) => {
    for (const k of fs.readdirSync(dir)) {
      const p = path.join(dir, k)
      if (!fs.statSync(p).isDirectory()) continue
      expect(fs.readdirSync(p).sort()).toEqual(['dir.id', 'events.log', 'queue'])
    }
    const logs = fs
      .readdirSync(dir)
      .map((k) => path.join(dir, k, 'events.log'))
      .filter((f) => fs.existsSync(f))
    expect(logs.map((f) => fs.readFileSync(f, 'utf8')).join('')).toContain('released')
  }

  it('whole state: header on stderr, masked JSON on stdout', async () => {
    const r = await bt(['get'])
    expect(r.status).toBe(0)
    expect(r.stderr).toMatch(/state from agent node, \d[\d,]* bytes/)
    const v = JSON.parse(r.stdout)
    expect(v.global.channel).toBe('demo-app')
    expect(v.global.cfg.token).toMatch(/^<redacted:/)
    expect(v.scene.current).toMatch(/^<redacted:/)
    expect(r.stdout).not.toContain('not-a-real-secret')
    noHolder(leaseDir)
  })

  it('--layer and --path narrow the read; --json is one line', async () => {
    const r = await bt(['get', '--layer', 'global', '--path', 'channel', '--json'])
    expect(r.status).toBe(0)
    expect(r.stdout.trim().split('\n')).toHaveLength(1)
    expect(JSON.parse(r.stdout)).toMatchObject({ source: 'agent', layer: 'global', path: 'channel', value: 'demo-app' })
    const h = await bt(['get', '--layer', 'global'])
    expect(h.stderr).toContain('layer global')
  })

  it('a masked path prints <redacted:...>', async () => {
    const r = await bt(['get', '--layer', 'scene', '--path', 'current'])
    expect(r.status).toBe(0)
    expect(r.stdout).toMatch(/<redacted:/)
    expect(r.stdout).not.toContain('PlayerPanel')
  })

  it('an unknown path exits 1 with the --json error object', async () => {
    const r = await bt(['get', '--layer', 'scene', '--path', 'nope', '--json'])
    expect(r.status).toBe(1)
    expect(JSON.parse(r.stdout).error.code).toBe('STATE_PATH_NOT_FOUND')
    noHolder(leaseDir)
  })

  it('a bare state get presses no key (no Home hygiene), takes the lease and releases it', async () => {
    const dir = fs.mkdtempSync(path.join(proj, 'lnh-'))
    stub.keypresses.length = 0
    const r = await bt(['get', '--json'], {}, dir)
    expect(r.status).toBe(0)
    expect(stub.keypresses).toEqual([])
    const logs = fs.readdirSync(dir).map((k) => path.join(dir, k, 'events.log'))
    const log = logs
      .filter((f) => fs.existsSync(f))
      .map((f) => fs.readFileSync(f, 'utf8'))
      .join('')
    expect(log).toMatch(/acquired/)
    expect(log).toMatch(/released/)
    noHolder(dir)
  })

  it('when the channel is truly not running it says so (exit 1), still presses no key and releases the lease', async () => {
    const idle = createFakeRoku({ scenario: 'channel-not-running' })
    const port = (await idle.start()).ecpPort
    try {
      const dir = fs.mkdtempSync(path.join(proj, 'lnr-'))
      const r = await bt(['get'], { ROKU_ECP_PORT: String(port) }, dir)
      expect(r.status).toBe(1)
      expect(r.stderr).toMatch(/Channel not running/)
      expect(idle.keypresses).toEqual([])
      noHolder(dir)
    } finally {
      await idle.stop()
    }
  })

  it('exit 3 when the app publishes nothing, and the lease is released', async () => {
    const dir = fs.mkdtempSync(path.join(proj, 'l3-'))
    const env = { ROKU_ECP_PORT: String(bareEcpPort) }
    const r = await bt(['get'], env, dir)
    expect(r.status).toBe(3)
    expect(r.stdout).toBe('')
    expect(r.stderr).toMatch(/does not publish state/)
    const j = await bt(['get', '--json'], env, dir)
    expect(j.status).toBe(3)
    expect(JSON.parse(j.stdout).error.code).toBe('STATE_NOT_PUBLISHED')
    noHolder(dir)
  })

  it('exit 75 at once when another holder has the device, holder line on stderr', async () => {
    const dir = fs.mkdtempSync(path.join(proj, 'l75-'))
    const L = require('../lib/device-lease.js')
    const held = await L.acquire({
      dir,
      key: `127.0.0.1_p${ecpPort}`,
      agent: 'other#1',
      purpose: 'planted holder',
      pid: process.pid,
      waitMs: 0,
      exitOnLost: false,
      timers: false,
      identity: {},
    })
    try {
      const r = await bt(['get'], {}, dir)
      expect(r.status).toBe(75)
      expect(r.stdout).toBe('')
      expect(r.stderr).toMatch(/other#1|planted holder/)
      const j = await bt(['get', '--json'], {}, dir)
      expect(j.status).toBe(75)
      expect(JSON.parse(j.stdout).error.code).toBe('LEASE_BUSY')
    } finally {
      held.release()
    }
  })

  it('a bad --ecp-port is a usage error, with and without --json', async () => {
    const r = await bt(['get', '--ecp-port', 'abc'])
    expect(r.status).toBe(2)
    expect(r.stderr).not.toMatch(/\n\s+at /)
    const j = await bt(['get', '--ecp-port', 'abc', '--json'])
    expect(j.status).toBe(2)
    expect(JSON.parse(j.stdout).error.code).toBe('USAGE')
    const e = await bt(['get'], { ROKU_ECP_PORT: 'abc' })
    expect(e.status).toBe(2)
  })

  it.each([
    [['get', '--json', '--bogus']],
    [['get', '--json', 'extra']],
    [['get', '--layer', '--json']],
    [['nope', '--json']],
    [['get', '--layer=', '--json']],
    [['get', '--wait', 'bogus', '--json']],
  ])('--json usage error %j exits 2 with the error object on stdout', async (args) => {
    const r = await bt(args)
    expect(r.status).toBe(2)
    const o = JSON.parse(r.stdout)
    expect(o.error).toMatchObject({ code: 'USAGE', data: null })
    expect(typeof o.error.message).toBe('string')
  })

  it('without --json a usage error leaves stdout empty; bare state prints help on stderr', async () => {
    const r = await bt(['get', '--bogus'])
    expect(r.status).toBe(2)
    expect(r.stdout).toBe('')
    const b = await bt([])
    expect(b.status).toBe(2)
    expect(b.stdout).toBe('')
    expect(b.stderr).toContain('brighttest state get')
  })

  it('usage errors exit 2', async () => {
    expect((await bt(['get', '--bogus'])).status).toBe(2)
    expect((await bt(['get', 'extra'])).status).toBe(2)
    expect((await bt(['nope'])).status).toBe(2)
  })

  it('state --help prints the usage and exits 0', async () => {
    const r = await bt(['--help'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('brighttest state get')
    expect(r.stdout).toContain('--layer')
  })
})

// --studio: a fake Studio client, no lease, no ECP.
describe('state get --studio (unit)', () => {
  const layersBody = (over = {}) => ({
    layers: {
      global: { state: { channel: 'demo-app', cfg: { token: '<redacted:token>', pin: '1234' } }, truncated: [] },
      scene: { state: { current: 'Home', n: 2 }, truncated: ['scene.big'] },
    },
    treeAgeMs: 120,
    agentError: null,
    agentReadFailed: false,
    ...over,
  })
  function studio({ body = layersBody(), getError, findError } = {}) {
    const h = harness({ view })
    const calls = { find: [], get: [] }
    h.deps.acquireForLane = async () => {
      throw new Error('no lease may be taken with --studio')
    }
    h.deps.appstate = require('../lib/e2e/appstate')
    h.deps.studioClient = {
      findStudio: async (a) => {
        calls.find.push(a)
        if (findError) throw findError
        return { base: 'http://127.0.0.1:8701', port: 8701, via: 'lease', host: a.host }
      },
      getJson: async (base, p) => {
        calls.get.push({ base, p })
        if (getError) throw getError
        return body
      },
    }
    return { ...h, calls }
  }
  const cfg = { instrument: { state: { redact: { paths: ['global.cfg.pin'] } } } }

  it('reads /api/state?fresh=1, re-masks with the local config and prints via, studio and treeAgeMs', async () => {
    const h = studio()
    expect(await run({ studio: true, json: true }, cfg, h.deps)).toBe(0)
    expect(h.calls.get).toEqual([{ base: 'http://127.0.0.1:8701', p: '/api/state?fresh=1' }])
    expect(h.calls.find[0]).toMatchObject({ host: '192.0.2.10' })
    const o = JSON.parse(h.out[0])
    expect(o).toMatchObject({
      source: 'agent',
      via: 'studio',
      studio: 'http://127.0.0.1:8701',
      treeAgeMs: 120,
      seq: null,
    })
    expect(o.value.global.cfg.pin).toBe('<redacted:pin>')
    expect(o.value.global.cfg.token).toBe('<redacted:token>')
    expect(h.out.join('')).not.toContain('1234')
    expect(o.truncated).toEqual(['scene.big'])
  })
  it('a path masked only by the local config is hidden (Studio sent it plain)', async () => {
    const h = studio()
    expect(await run({ studio: true, layer: 'global', path: 'cfg.pin' }, cfg, h.deps)).toBe(0)
    expect(h.out.join('')).toBe('"<redacted:pin>"\n')
    expect(h.err.join('')).toBe(
      'state from agent node via Studio :8701, layer global, path cfg.pin, 16 bytes, tree 120 ms old\n',
    )
  })
  it('narrows like a direct read and maps layer and path misses to exit 1', async () => {
    const h = studio()
    expect(await run({ studio: true, layer: 'scene', json: true }, cfg, h.deps)).toBe(0)
    const o = JSON.parse(h.out[0])
    expect(o.layer).toBe('scene')
    expect(o.truncated).toEqual(['scene.big'])
    const g = studio()
    expect(await run({ studio: true, layer: 'global', json: true }, cfg, g.deps)).toBe(0)
    expect(JSON.parse(g.out[0]).truncated).toEqual([])
    const m = studio()
    expect(await run({ studio: true, layer: 'nope', json: true }, cfg, m.deps)).toBe(1)
    expect(JSON.parse(m.out[0]).error).toMatchObject({
      code: 'STATE_LAYER_NOT_FOUND',
      data: { layers: ['global', 'scene'] },
    })
    const p = studio()
    expect(await run({ studio: true, path: 'zzz', json: true }, cfg, p.deps)).toBe(1)
    expect(JSON.parse(p.out[0]).error.code).toBe('STATE_PATH_NOT_FOUND')
  })
  it('applies the 128 KB cap after masking', async () => {
    const h = studio({ body: layersBody({ layers: { global: { state: { blob: 'x'.repeat(130 * 1024) } } } }) })
    expect(await run({ studio: true, json: true }, cfg, h.deps)).toBe(1)
    expect(JSON.parse(h.out[0]).error.code).toBe('APP_STATE_TOO_LARGE')
  })
  it('layers null without agentReadFailed is STATE_NOT_PUBLISHED, exit 3', async () => {
    const h = studio({ body: layersBody({ layers: null }) })
    expect(await run({ studio: true, json: true }, cfg, h.deps)).toBe(3)
    const e = JSON.parse(h.out[0]).error
    expect(e.code).toBe('STATE_NOT_PUBLISHED')
    expect(e.message).toMatch(/__bt_agent only/)
  })
  it("layers null with agentReadFailed is STATE_UNREADABLE with Studio's error, exit 1", async () => {
    const h = studio({ body: layersBody({ layers: null, agentReadFailed: true, agentError: 'ECP read timed out' }) })
    expect(await run({ studio: true, json: true }, cfg, h.deps)).toBe(1)
    const e = JSON.parse(h.out[0]).error
    expect(e.code).toBe('STATE_UNREADABLE')
    expect(e.message).toMatch(/ECP read timed out/)
  })
  it.each([
    ['STUDIO_NO_HUB', 1],
    ['DEVICE_BUSY', 75],
    ['STUDIO_UNREACHABLE', 1],
  ])('a %s from the read is exit %i', async (code, exit) => {
    const h = studio({ getError: coded(code, 'from studio') })
    expect(await run({ studio: true, json: true }, cfg, h.deps)).toBe(exit)
    expect(JSON.parse(h.out[0]).error).toMatchObject({ code, message: 'from studio' })
  })
  it.each([
    ['STUDIO_NOT_FOUND', 69],
    ['DEVICE_BUSY', 75],
    ['LEASE_DIR', 78],
    ['USAGE', 2],
  ])('discovery %s is exit %i, with no data read', async (code, exit) => {
    const h = studio({ findError: coded(code, 'no') })
    expect(await run({ studio: true }, cfg, h.deps)).toBe(exit)
    expect(h.calls.get).toEqual([])
    expect(h.err.join('')).toContain('no')
  })
  it('--studio-url goes to the client as the url and the host is optional', async () => {
    const h = studio()
    h.deps.deviceCommand.resolveTarget = () => ({ host: '192.0.2.99', ecpPort: 8060 })
    expect(await run({ studioUrl: 'http://127.0.0.1:8701' }, cfg, h.deps)).toBe(0)
    expect(h.calls.find[0]).toMatchObject({ url: 'http://127.0.0.1:8701', host: undefined })
    const g = studio()
    expect(await run({ studioUrl: 'http://127.0.0.1:8701', host: '192.0.2.10' }, cfg, g.deps)).toBe(0)
    expect(g.calls.find[0].host).toBe('192.0.2.10')
  })
  it('refuses --wait, --as and --purpose, and takes no lease', async () => {
    for (const k of ['wait', 'as', 'purpose']) {
      const h = studio()
      expect(await run({ studio: true, [k]: 'x' }, cfg, h.deps)).toBe(2)
      expect(h.calls.find).toEqual([])
    }
  })
  it('without a host and without a url it is a usage error', async () => {
    const h = studio({ findError: coded('USAGE', 'no device host') })
    h.deps.deviceCommand.resolveTarget = () => ({ host: null, ecpPort: 8060 })
    expect(await run({ studio: true }, cfg, h.deps)).toBe(2)
  })
})
