import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { run, makeFilter, humanLine } = require('../lib/net-capture.js')

const TOKEN = 'a'.repeat(32)
const dirs = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-capture-unit-'))
  dirs.push(d)
  return d
}

// Everything is faked: no device, no network, no hub. A proxy fake keeps the emit the command gave it.
function harness({
  cfg,
  env = { BRIGHTTEST_HUB_TOKEN: TOKEN },
  leaseCode,
  hubError,
  hellos = 0,
  netHellos = 0,
  settings,
} = {}) {
  const dir = tmp()
  const out = []
  const err = []
  const calls = {
    acquire: [],
    hubStart: [],
    released: 0,
    hubStopped: 0,
    proxyClosed: 0,
    deferred: 0,
    undeferred: 0,
    exit: [],
  }
  const proc = new EventEmitter()
  proc.pid = 4242
  const lease = {
    leaseId: 'lease-1',
    release: () => {
      calls.released++
      calls.atRelease = { out: out.length, err: err.length }
    },
  }
  const rows = []
  const proxy = {
    exchanges: () => rows.map((r) => ({ id: r.id, resBytes: r.bytes })),
    requests: () => rows,
    settled: async () => {},
    close: () => {
      calls.proxyClosed++
    },
    refusedHosts: () => [],
    recordedOverflow: 0,
    writeHar: (f) => {
      fs.writeFileSync(f, '{"log":{"entries":[]}}')
      return 0
    },
  }
  const state = { emit: null }
  const hub = {
    port: 8790,
    hellos,
    netHellos,
    stop: async () => {
      calls.hubStopped++
    },
  }
  const deps = {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    env,
    process: proc,
    tmpdir: dir,
    graceMs: 400,
    hintMs: 40,
    deferSigint: () => {
      calls.deferred++
      return () => {
        calls.undeferred++
      }
    },
    exit: (c) => {
      calls.exit.push(c)
    },
    deviceCommand: {
      ambiguousHostMessage: () => null,
      resolveTarget: () => ({ host: '192.0.2.10', password: 'pw-secret', source: 'flag', ecpPort: 8060 }),
      announceCachedHost: () => {},
    },
    acquireForLane: async (a) => {
      calls.acquire.push(a)
      return leaseCode != null ? { code: leaseCode } : { lease }
    },
    createNetProxy: (o) => {
      state.emit = o.emit
      state.opts = o
      return proxy
    },
    startLanHub: async (o) => {
      calls.hubStart.push(o)
      if (hubError) throw hubError
      return hub
    },
  }
  const baseCfg = {
    stagingDir: path.join(dir, 'stage'),
    instrument: { net: { upstreamHosts: ['api.demo-app.test'] }, hub: { port: 8790 } },
  }
  if (settings) deps.lease = { resolveSettings: () => settings }
  return { deps, calls, out, err, proc, state, dir, hub, proxy, lease, cfg: cfg || baseCfg, rows }
}

// One finished exchange through the proxy fake.
function exchange(
  h,
  id,
  { method = 'GET', url = 'https://api.demo-app.test/a', status = 200, bytes = 10, source = 'passthrough' } = {},
) {
  h.state.emit('net.request', { id, method, url, headers: { accept: '*/*', authorization: 'Bearer x' }, rule: null })
  h.state.emit('net.response', { id, status, bytes, source, headers: {} })
  h.rows.push({
    id,
    method,
    url,
    status,
    ms: 5,
    source,
    rule: null,
    error: null,
    headers: { accept: '*/*' },
    body: 'SECRETBODY',
  })
}

describe('net capture printer masks fragments and error urls', () => {
  const rawUrl = 'https://api.demo-app.test/cb?page=1#access_token=SECRETFRAG'
  const errUrl = 'https://api.demo-app.test/e?token=SECRETQ#sig=SECRETERR'
  const go = async (json) => {
    const h = harness()
    const file = path.join(h.dir, 'frag.ndjson')
    await finishWith(h, { json, out: file }, () => {
      h.state.emit('net.request', { id: 'f-1', method: 'GET', url: rawUrl, headers: {}, rule: null })
      h.state.emit('net.error', { id, detail: `upstream failed for ${errUrl}`, kind: 'x' })
    })
    return { h, file }
  }
  const id = 'f-1'
  const finishWith = async (h, opts, fn) => {
    const p = run(opts, h.cfg, h.deps)
    await new Promise((r) => setTimeout(r, 20))
    fn()
    h.proc.emit('SIGINT')
    return await p
  }
  it.each([false, true])('masks the printed line (json %s) and keeps the raw fragment in the file', async (json) => {
    const { h, file } = await go(json)
    const printed = h.out.join('')
    expect(printed).toContain('redacted')
    expect(printed).not.toMatch(/SECRET/)
    const disk = fs.readFileSync(file, 'utf8')
    expect(disk).toContain('SECRETFRAG')
  })
})

describe('net capture preflight (no lease, no hub)', () => {
  const refused = async (over, opts = {}, wantText) => {
    const h = harness(over)
    const code = await run(opts, h.cfg, h.deps)
    expect(code).toBe(2)
    expect(h.calls.acquire).toHaveLength(0)
    expect(h.calls.hubStart).toHaveLength(0)
    if (wantText) expect(h.err.join('')).toContain(wantText)
    return h
  }

  it('refuses a missing hub token and names the fix', async () => {
    const h = await refused({ env: {} }, {}, 'BRIGHTTEST_HUB_TOKEN')
    expect(h.err.join('')).toContain('net token --ensure')
    expect(h.err.join('')).toContain('NO_HUB_TOKEN: BRIGHTTEST_HUB_TOKEN')
  })
  it('refuses a malformed hub token', async () => {
    await refused({ env: { BRIGHTTEST_HUB_TOKEN: 'nope' } }, {}, 'BRIGHTTEST_HUB_TOKEN')
  })
  it('refuses an empty upstreamHosts and names the key', async () => {
    await refused(
      { cfg: { instrument: { net: { upstreamHosts: [] } } } },
      {},
      'NO_UPSTREAM_HOSTS: instrument.net.upstreamHosts',
    )
    await refused({ cfg: { instrument: {} } }, {}, 'NO_UPSTREAM_HOSTS: instrument.net.upstreamHosts')
  })
  it('refuses an invalid net config', async () => {
    await refused(
      { cfg: { instrument: { net: { upstreamHosts: ['x.test'], unmatched: 'bogus' } } } },
      {},
      'NET_CONFIG: net config',
    )
  })
  it('refuses a bad hub port', async () => {
    await refused(
      { cfg: { instrument: { net: { upstreamHosts: ['x.test'] }, hub: { port: 99999 } } } },
      {},
      'HUB_CONFIG: ',
    )
  })
  it('refuses a bad duration, status, url glob and file arguments', async () => {
    await refused({}, { duration: 'soon' }, '--duration')
    await refused({}, { duration: '0s' }, '--duration')
    const bare = await refused({}, { duration: '60' }, 'needs a unit')
    expect(bare.err.join('')).toContain('USAGE: --duration')
    await refused({}, { duration: 60 }, 'needs a unit')
    await refused({}, { duration: '0' }, 'needs a unit')
    await refused({}, { duration: '60.5' }, 'needs a unit')
    await refused({}, { duration: ' 60 ' }, 'needs a unit')
    await refused({}, { duration: 60.5 }, 'needs a unit')
    await refused({}, { status: '20' }, '--status')
    await refused({}, { url: '' }, '--url')
    await refused({}, { out: '' }, '--out')
    await refused({}, { har: os.tmpdir() }, '--har')
  })
  it('refuses a missing or ambiguous device host', async () => {
    const h = harness()
    h.deps.deviceCommand.resolveTarget = () => ({ host: null })
    expect(await run({}, h.cfg, h.deps)).toBe(2)
    expect(h.err.join('')).toContain('no device host')
    const a = harness()
    a.deps.deviceCommand.ambiguousHostMessage = () => 'two hosts'
    expect(await run({}, a.cfg, a.deps)).toBe(2)
    expect(a.calls.acquire).toHaveLength(0)
  })
  it('never prints the token or the device password', async () => {
    const h = harness({ env: { BRIGHTTEST_HUB_TOKEN: TOKEN, X: '1' } })
    h.deps.createNetProxy = () => {
      throw new Error(`boom ${TOKEN}`)
    }
    await run({ duration: '1s' }, h.cfg, h.deps)
    const all = h.err.join('') + h.out.join('')
    expect(all).not.toContain(TOKEN)
    expect(all).not.toContain('pw-secret')
  })
})

describe('net capture lease', () => {
  it('maps a busy device to 75 without starting a hub (default --wait 0, no Home press)', async () => {
    const h = harness({ leaseCode: 75 })
    expect(await run({}, h.cfg, h.deps)).toBe(75)
    expect(h.calls.acquire[0]).toMatchObject({
      verb: 'net-capture',
      hygiene: false,
      allowBypass: false,
      host: '192.0.2.10',
    })
    expect(h.calls.acquire[0].opts.wait).toBe('0')
    expect(h.calls.acquire[0].opts.purpose).toBe('net capture')
    expect(h.calls.hubStart).toHaveLength(0)
  })
  it('passes --wait, --as and --purpose through and returns the lease code (78)', async () => {
    const h = harness({ leaseCode: 78 })
    expect(await run({ wait: '5m', as: 'dev#1', purpose: 'watch' }, h.cfg, h.deps)).toBe(78)
    expect(h.calls.acquire[0].opts).toMatchObject({ wait: '5m', as: 'dev#1', purpose: 'watch' })
  })
  it('a lost lease stops the capture and exits 77, still writing the file and releasing', async () => {
    const h = harness()
    const p = run({ duration: '60s', quiet: true }, h.cfg, h.deps)
    await new Promise((r) => setTimeout(r, 20))
    h.lease.onLost('reclaimed')
    expect(await p).toBe(77)
    expect(h.calls.hubStopped).toBe(1)
    expect(h.calls.released).toBe(1)
    expect(h.err.join('')).toContain('lease was lost')
  })
})

describe('net capture run', () => {
  const finishWith = async (h, opts, fn) => {
    const p = run(opts, h.cfg, h.deps)
    await new Promise((r) => setTimeout(r, 20))
    if (fn) fn()
    h.proc.emit('SIGINT')
    return await p
  }

  it('starts the hub with the env token, port from config, masked proxy and no mocks', async () => {
    const h = harness()
    expect(await finishWith(h, {})).toBe(0)
    const o = h.calls.hubStart[0]
    expect(o).toMatchObject({ deviceHost: '192.0.2.10', tokens: [TOKEN], port: 8790 })
    expect(o.lease.leaseId).toBe('lease-1')
    expect(h.state.opts.unmatched).toBe('passthrough')
    expect(h.state.opts.redact.enabled).toBe(true)
    expect(h.state.opts.upstreamHosts).toEqual(['api.demo-app.test'])
    expect(h.state.opts.record).toBe(false)
    expect(h.state.opts.bodyDir).toContain('brighttest-capture-4242')
  })
  it('does not mark its own environment when it runs no command', async () => {
    const h = harness()
    expect(await finishWith(h, {})).toBe(0)
    expect(h.deps.env.BRIGHTTEST_NET_CAPTURE).toBeUndefined()
  })
  it('keeps redaction on even when the config turns it off', async () => {
    const h = harness({
      cfg: { instrument: { net: { upstreamHosts: ['x.test'], redact: { enabled: false } } } },
    })
    h.cfg.stagingDir = path.join(h.dir, 'stage')
    await finishWith(h, {})
    expect(h.state.opts.redact.enabled).toBe(true)
  })
  it('EADDRINUSE exits 1 with the port text and releases the lease', async () => {
    const h = harness({ hubError: Object.assign(new Error('in use'), { code: 'EADDRINUSE' }) })
    expect(await run({}, h.cfg, h.deps)).toBe(1)
    expect(h.err.join('')).toContain('port 8790 is already in use')
    expect(h.calls.released).toBe(1)
    expect(h.calls.proxyClosed).toBe(1)
  })
  it('prints one human line per exchange on stdout and applies the display filters only', async () => {
    const h = harness()
    const file = path.join(h.dir, 'all.ndjson')
    await finishWith(h, { method: 'post', out: file }, () => {
      exchange(h, 'n-1', { method: 'GET' })
      exchange(h, 'n-2', { method: 'POST', status: 201 })
    })
    const lines = h.out.join('').trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/201 POST https:\/\/api\.demo-app\.test\/a/)
    // the file keeps everything
    expect(fs.readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(2)
  })
  it('--json prints requestRow shaped rows with headers redacted and no body', async () => {
    const h = harness()
    await finishWith(h, { json: true, out: path.join(h.dir, 'j.ndjson') }, () => exchange(h, 'n-1'))
    const row = JSON.parse(h.out.join('').trim())
    expect(Object.keys(row).sort()).toEqual(
      [
        'bytes',
        'error',
        'headers',
        'host',
        'id',
        'method',
        'mocked',
        'path',
        'rule',
        'ms',
        'source',
        'status',
        'url',
      ].sort(),
    )
    expect(row).toMatchObject({
      id: 'n-1',
      method: 'GET',
      status: 200,
      bytes: 10,
      host: 'api.demo-app.test',
      path: '/a',
    })
    expect(row.headers.authorization).toMatch(/redacted/)
    expect(JSON.stringify(row)).not.toContain('Bearer x')
  })
  it('--quiet prints no rows', async () => {
    const h = harness()
    await finishWith(h, { quiet: true, out: path.join(h.dir, 'q.ndjson') }, () => exchange(h, 'n-1'))
    expect(h.out.join('')).toBe('')
  })
  it('strips URL userinfo and redacts query values in rows', async () => {
    const h = harness()
    await finishWith(h, { json: true, out: path.join(h.dir, 'u.ndjson') }, () =>
      exchange(h, 'n-1', { url: 'https://user:pw@api.demo-app.test/a?token=abc' }),
    )
    const text = h.out.join('')
    expect(text).not.toContain('user:pw')
    expect(text).not.toContain('abc')
  })
  it('a refused exchange (net.error with status 403) is one row with source refused', async () => {
    const h = harness()
    await finishWith(h, { json: true, out: path.join(h.dir, 'r.ndjson') }, () => {
      h.state.emit('net.request', { id: 'n-1', method: 'GET', url: 'https://other.test/', headers: {}, rule: null })
      h.state.emit('net.error', {
        id: 'n-1',
        kind: 'upstream',
        detail: 'refused: host not allowed',
        refused: true,
        status: 403,
        bytes: 5,
      })
    })
    const row = JSON.parse(h.out.join('').trim())
    expect(row).toMatchObject({ status: 403, source: 'refused', error: 'refused: host not allowed' })
  })
  it('writes the NDJSON file (default under the staging dir) without bodies', async () => {
    const h = harness()
    await finishWith(h, { quiet: true }, () => exchange(h, 'n-1'))
    const dirp = path.join(h.cfg.stagingDir, 'net')
    const files = fs.readdirSync(dirp)
    expect(files).toHaveLength(1)
    expect(files[0]).toMatch(/^capture-\d{8}-\d{6}\.ndjson$/)
    const text = fs.readFileSync(path.join(dirp, files[0]), 'utf8')
    expect(text).not.toContain('SECRETBODY')
    expect(JSON.parse(text.trim())).not.toHaveProperty('body')
    expect(h.err.join('')).toContain(files[0])
  })
  it('--har turns recording on and writes the file; an overflowed recording writes no HAR and exits 1', async () => {
    const h = harness()
    const har = path.join(h.dir, 'x.har')
    expect(await finishWith(h, { har, quiet: true, out: path.join(h.dir, 'a.ndjson') })).toBe(0)
    expect(h.state.opts.record).toBe(true)
    expect(fs.existsSync(har)).toBe(true)
    const o = harness()
    o.proxy.recordedOverflow = 3
    const har2 = path.join(o.dir, 'y.har')
    expect(await finishWith(o, { har: har2, quiet: true, out: path.join(o.dir, 'b.ndjson') })).toBe(1)
    expect(fs.existsSync(har2)).toBe(false)
    expect(o.err.join('')).toContain('HAR was not written')
  })
  it('exit 1 when the output file cannot be written', async () => {
    const h = harness()
    const blocker = path.join(h.dir, 'file')
    fs.writeFileSync(blocker, 'x')
    expect(await finishWith(h, { out: path.join(blocker, 'sub', 'o.ndjson'), quiet: true })).toBe(1)
    expect(h.err.join('')).toContain('could not write')
  })
  it('the duration timer stops the capture (exit 0), caps at the lease limit and says so', async () => {
    const h = harness()
    const p = run({ duration: '50ms', quiet: true, out: path.join(h.dir, 'd.ndjson') }, h.cfg, h.deps)
    expect(await p).toBe(0)
    expect(h.err.join('')).toContain('time limit')
    const c = harness()
    const q = run({ duration: '99h', quiet: true, out: path.join(c.dir, 'e.ndjson') }, c.cfg, c.deps)
    await new Promise((r) => setTimeout(r, 20))
    expect(c.err.join('')).toContain('capped at')
    c.proc.emit('SIGTERM')
    await q
  })
  it('summary counts requests and hellos, warns to relaunch only after a net hello, and prints after the release', async () => {
    const h = harness({ hellos: 1, netHellos: 2 })
    await finishWith(h, { quiet: true, out: path.join(h.dir, 's.ndjson') }, () => exchange(h, 'n-1'))
    const e = h.err.join('')
    expect(e).toContain('1 request, 0 refused, hellos agent 1 / net 2')
    expect(e).toContain('relaunch the app')
    expect(e).toContain('may keep its capture settings')
    expect(e).not.toContain('network fails')
    expect(h.calls.released).toBe(1)
    expect(h.calls.atRelease.err).toBeLessThan(h.err.length) // summary lines came after the release
    const n = harness({ hellos: 1, netHellos: 0 })
    await finishWith(n, { quiet: true, out: path.join(n.dir, 't.ndjson') })
    expect(n.err.join('')).not.toContain('relaunch the app')
  })
  it('removes the body temp dir and the signal handlers when it stops', async () => {
    const h = harness()
    fs.mkdirSync(path.join(h.deps.tmpdir, 'brighttest-capture-4242', 'net-bodies'), { recursive: true })
    await finishWith(h, { quiet: true, out: path.join(h.dir, 'z.ndjson') })
    expect(fs.existsSync(path.join(h.deps.tmpdir, 'brighttest-capture-4242'))).toBe(false)
    expect(h.proc.listenerCount('SIGINT')).toBe(0)
    expect(h.proc.listenerCount('SIGTERM')).toBe(0)
    expect(h.proc.listenerCount('exit')).toBe(0)
    expect(h.calls.proxyClosed).toBe(1)
  })
})

describe('net capture: file, HAR and signals', () => {
  const ndjson = (f) => fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean)
  const stopSoon = async (h, opts, fn) => {
    const p = run(opts, h.cfg, h.deps)
    await new Promise((r) => setTimeout(r, 20))
    if (fn) fn()
    h.proc.emit('SIGINT')
    return await p
  }

  it('the NDJSON keeps every exchange, even past the proxy ring of 2000', async () => {
    const h = harness()
    const file = path.join(h.dir, 'many.ndjson')
    await stopSoon(h, { quiet: true, out: file }, () => {
      for (let i = 0; i < 2500; i++) exchange(h, `n-${i}`)
    })
    const lines = ndjson(file)
    expect(lines).toHaveLength(2500)
    expect(JSON.parse(lines[0]).id).toBe('n-0')
    expect(JSON.parse(lines[2499]).id).toBe('n-2499')
    expect(h.err.join('')).toContain('2500 requests')
  })
  it('a net.error after the net.response of the same exchange is one row', async () => {
    const h = harness()
    const file = path.join(h.dir, 'dup.ndjson')
    await stopSoon(h, { quiet: true, out: file }, () => {
      exchange(h, 'n-1')
      h.state.emit('net.error', { id: 'n-1', kind: 'upstream', detail: 'late' })
    })
    expect(ndjson(file)).toHaveLength(1)
  })
  it('text rows never show userinfo or query values', async () => {
    const h = harness()
    await stopSoon(h, { out: path.join(h.dir, 't.ndjson') }, () =>
      exchange(h, 'n-1', { url: 'https://user:pw@api.demo-app.test/a?token=abc&page=2' }),
    )
    const text = h.out.join('')
    expect(text).toContain('api.demo-app.test/a')
    expect(text).not.toContain('user:pw')
    expect(text).not.toContain('abc')
  })
  it('warns on stderr when --har runs with no body rules, and not when body rules are set', async () => {
    const a = harness()
    await stopSoon(a, { har: path.join(a.dir, 'a.har'), quiet: true, out: path.join(a.dir, 'a.ndjson') })
    expect(a.err.join('')).toContain('the HAR keeps request and response bodies')
    for (const redact of [{ bodyKeys: ['secret'] }, { jsonPaths: ['$.user.token'] }]) {
      const b = harness({ cfg: { instrument: { net: { upstreamHosts: ['x.test'], redact } } } })
      b.cfg.stagingDir = path.join(b.dir, 'stage')
      await stopSoon(b, { har: path.join(b.dir, 'b.har'), quiet: true, out: path.join(b.dir, 'b.ndjson') })
      expect(b.err.join('')).not.toContain('the HAR keeps request and response bodies')
    }
    const c = harness()
    await stopSoon(c, { quiet: true, out: path.join(c.dir, 'c.ndjson') })
    expect(c.err.join('')).not.toContain('the HAR keeps')
  })
  it('hints on stderr while no app has dialed the hub, and stops hinting once one has', async () => {
    const h = harness()
    const p = run({ quiet: true, out: path.join(h.dir, 'h.ndjson') }, h.cfg, h.deps)
    await new Promise((r) => setTimeout(r, 150))
    h.proc.emit('SIGINT')
    await p
    expect(h.err.join('')).toContain('no app has dialed this hub yet')
    const g = harness({ hellos: 1 })
    const q = run({ quiet: true, out: path.join(g.dir, 'g.ndjson') }, g.cfg, g.deps)
    await new Promise((r) => setTimeout(r, 150))
    g.proc.emit('SIGINT')
    await q
    expect(g.err.join('')).not.toContain('no app has dialed this hub yet')
  })
  it('defers SIGINT for the lease and ends the deferral on release', async () => {
    const h = harness()
    await stopSoon(h, { quiet: true, out: path.join(h.dir, 'd.ndjson') })
    expect(h.calls.deferred).toBe(1)
    expect(h.calls.undeferred).toBe(1)
  })
  it('the lease is released only after the hub stops and the file is closed', async () => {
    const h = harness()
    const order = []
    h.hub.stop = async () => order.push('hub')
    h.lease.release = () => order.push('release')
    await stopSoon(h, { quiet: true, out: path.join(h.dir, 'o.ndjson') })
    expect(order).toEqual(['hub', 'release'])
  })
  it('a second signal while stopping ends the process at once and removes the spilled bodies', async () => {
    const h = harness()
    fs.mkdirSync(path.join(h.deps.tmpdir, 'brighttest-capture-4242', 'net-bodies'), { recursive: true })
    let release
    h.hub.stop = () => new Promise((r) => (release = r)) // stopping takes a while
    const p = run({ quiet: true, out: path.join(h.dir, 's.ndjson') }, h.cfg, h.deps)
    await new Promise((r) => setTimeout(r, 20))
    h.proc.emit('SIGINT')
    await new Promise((r) => setTimeout(r, 20))
    h.proc.emit('SIGINT')
    expect(h.calls.exit).toEqual([130])
    expect(fs.existsSync(path.join(h.deps.tmpdir, 'brighttest-capture-4242'))).toBe(false)
    release()
    await p
  })
})

describe('net capture lease limits', () => {
  it('stays clear of the lease deadline when maxHold is the smaller cap', async () => {
    const h = harness({ settings: { sessionMaxMs: 3600000, maxHoldMs: 20000 } })
    const p = run({ duration: '10m', quiet: true, out: path.join(h.dir, 'l.ndjson') }, h.cfg, h.deps)
    await new Promise((r) => setTimeout(r, 20))
    h.proc.emit('SIGINT')
    await p
    const e = h.err.join('')
    expect(e).toContain('capped at 10s') // 20s maxHold - 5s expiry margin - 5s start allowance
    expect(e).toContain('for up to 10s')
  })
  it('a lease that reaches its deadline stops the capture and exits 77', async () => {
    const h = harness()
    const p = run({ duration: '60s', quiet: true, out: path.join(h.dir, 'x.ndjson') }, h.cfg, h.deps)
    await new Promise((r) => setTimeout(r, 20))
    h.lease.onExpire()
    expect(await p).toBe(77)
    expect(h.err.join('')).toContain('reached its deadline')
    expect(h.calls.released).toBe(1)
  })
})

describe('net capture with a command', () => {
  // The skipIf tests below need POSIX signals (SIGTERM exit 143) or process groups with bash and sleep; Windows has neither.
  const node = process.execPath
  const sh = (c) => ['/bin/sh', '-c', c]
  const alive = (pid) => {
    if (!(pid > 0)) throw new Error(`bad pid ${pid}`)
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  // NaN until the shell has written a whole pid (the file exists, empty, a moment before): never pid 0, which means "my group".
  const readPid = (f) => {
    const t = fs.readFileSync(f, 'utf8').trim()
    return /^\d+$/.test(t) ? Number(t) : NaN
  }
  // The pid file can appear a moment after the run ends under load (the shell is slow to start), and a killed process
  // stays signalable until its parent reaps it: poll both instead of reading or probing once.
  const pidWhenWritten = async (f, ms = 10000) => {
    const t0 = Date.now()
    for (;;) {
      const pid = fs.existsSync(f) ? readPid(f) : NaN
      if (pid > 0) return pid
      if (Date.now() - t0 > ms) throw new Error(`no pid written to ${f} within ${ms} ms`)
      await new Promise((r) => setTimeout(r, 20))
    }
  }
  const expectGone = async (f, ms = 10000) => {
    const pid = await pidWhenWritten(f, ms)
    const t0 = Date.now()
    while (alive(pid) && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 20))
    expect(alive(pid)).toBe(false)
  }
  const killLeft = (f) => {
    try {
      process.kill(readPid(f), 'SIGKILL')
    } catch {
      /* gone */
    }
  }

  it('runs the command under the lease env, returns its exit code and stops the capture', async () => {
    const h = harness()
    const seen = []
    h.deps.spawn = (cmd, args, o) => {
      seen.push({ cmd, args, env: o.env, stdio: o.stdio, detached: o.detached })
      return require('node:child_process').spawn(cmd, args, o)
    }
    const code = await run(
      {
        cmd: [node, '-e', 'process.exit(process.env.BRIGHTTEST_LEASE === "lease-1" ? 7 : 9)'],
        ecpPort: '8061',
        quiet: true,
        out: path.join(h.dir, 'c.ndjson'),
      },
      h.cfg,
      h.deps,
    )
    expect(code).toBe(7)
    expect(seen[0].stdio).toBe('inherit')
    expect(seen[0].detached).toBe(process.platform !== 'win32') // a process group leader where groups exist
    expect(seen[0].env.BRIGHTTEST_LEASE).toBe('lease-1')
    expect(seen[0].env.BRIGHTTEST_NET_CAPTURE).toBe('8790') // the capture's hub port: a wrapped e2e run on it leaves the hub alone
    expect(seen[0].env.ROKU_HOST).toBe('192.0.2.10')
    expect(seen[0].env.ROKU_ECP_PORT).toBe('8060') // the resolved port (the fake target says 8060)
    expect(h.calls.hubStopped).toBe(1)
    expect(h.calls.released).toBe(1)
    expect(h.calls.acquire[0].command).toEqual(['brighttest', 'net', 'capture', '--', node, '-e', expect.any(String)])
  })
  it('does not pass ROKU_ECP_PORT unless --ecp-port was given', async () => {
    const h = harness()
    const seen = []
    h.deps.spawn = (cmd, args, o) => {
      seen.push(o.env)
      return require('node:child_process').spawn(cmd, args, o)
    }
    await run({ cmd: [node, '-e', '0'], quiet: true, out: path.join(h.dir, 'p.ndjson') }, h.cfg, h.deps)
    expect(seen[0].ROKU_ECP_PORT).toBeUndefined()
  })
  it('a command that cannot start gives 127', async () => {
    const h = harness()
    const code = await run(
      { cmd: ['/nonexistent/bt-cmd'], quiet: true, out: path.join(h.dir, 'n.ndjson') },
      h.cfg,
      h.deps,
    )
    expect(code).toBe(127)
    expect(h.calls.released).toBe(1)
  })
  it.skipIf(process.platform === 'win32')('Ctrl-C ends a long command and does not leave it running', async () => {
    const h = harness()
    const p = run(
      { cmd: [node, '-e', 'setInterval(()=>{},1000)'], quiet: true, out: path.join(h.dir, 'k.ndjson') },
      h.cfg,
      h.deps,
    )
    await new Promise((r) => setTimeout(r, 300))
    h.proc.emit('SIGINT')
    const code = await p
    expect(code).toBe(128 + os.constants.signals.SIGTERM)
    expect(h.calls.hubStopped).toBe(1)
  })
  it.skipIf(process.platform === 'win32')(
    'the time limit stops the command: exit 1, said in the summary, and the whole process group ends',
    async () => {
      const h = harness()
      const pidFile = path.join(h.dir, 'sleep.pid')
      try {
        const code = await run(
          {
            duration: '1500ms',
            cmd: sh(`sleep 25 & echo $! > ${pidFile}; wait; true`),
            quiet: true,
            out: path.join(h.dir, 'g.ndjson'),
          },
          h.cfg,
          h.deps,
        )
        expect(code).toBe(1)
        expect(h.err.join('')).toContain('the time limit stopped the command before it finished; exit 1')
        await expectGone(pidFile)
        expect(h.calls.released).toBe(1)
      } finally {
        killLeft(pidFile)
      }
    },
  )
  it.skipIf(process.platform === 'win32')(
    'a command whose own child outlives it is cleaned up when the command exits by itself',
    async () => {
      const h = harness()
      const pidFile = path.join(h.dir, 'orphan.pid')
      try {
        const code = await run(
          { cmd: sh(`sleep 25 & echo $! > ${pidFile}; true`), quiet: true, out: path.join(h.dir, 'o.ndjson') },
          h.cfg,
          h.deps,
        )
        expect(code).toBe(0)
        await expectGone(pidFile)
      } finally {
        killLeft(pidFile)
      }
    },
  )
  it.skipIf(process.platform === 'win32')(
    'a lost lease ends the whole process group of the command and exits 77',
    async () => {
      const h = harness()
      const pidFile = path.join(h.dir, 'lost.pid')
      try {
        const p = run(
          {
            duration: '60s',
            cmd: sh(`sleep 25 & echo $! > ${pidFile}; wait; true`),
            quiet: true,
            out: path.join(h.dir, 'q.ndjson'),
          },
          h.cfg,
          h.deps,
        )
        const t0 = Date.now()
        while (!(fs.existsSync(pidFile) && readPid(pidFile) > 0) && Date.now() - t0 < 5000)
          await new Promise((r) => setTimeout(r, 20))
        await new Promise((r) => setTimeout(r, 50))
        h.lease.onLost('reclaimed')
        expect(await p).toBe(77)
        await expectGone(pidFile)
      } finally {
        killLeft(pidFile)
      }
    },
  )
  it('the time limit stops a long command (portable): exit 1 and the summary says so', async () => {
    const h = harness()
    const code = await run(
      {
        duration: '400ms',
        cmd: [node, '-e', 'setInterval(()=>{},1000)'],
        quiet: true,
        out: path.join(h.dir, 'pt.ndjson'),
      },
      h.cfg,
      h.deps,
    )
    expect(code).toBe(1)
    expect(h.err.join('')).toContain('the time limit stopped the command before it finished; exit 1')
    expect(h.calls.released).toBe(1)
  })
  it('a lost lease stops a long command (portable) and exits 77', async () => {
    const h = harness()
    const p = run(
      {
        duration: '60s',
        cmd: [node, '-e', 'setInterval(()=>{},1000)'],
        quiet: true,
        out: path.join(h.dir, 'pl.ndjson'),
      },
      h.cfg,
      h.deps,
    )
    await new Promise((r) => setTimeout(r, 300))
    h.lease.onLost('reclaimed')
    expect(await p).toBe(77)
  })
})

describe('helpers', () => {
  it('makeFilter combines method, status and url', () => {
    const rules = require('../lib/instrument/net-rules')
    const f = makeFilter({ method: 'get', status: '200', url: 'https://a.test/**' }, rules)
    expect(f.active).toBe(true)
    expect(f.test({ method: 'GET', status: 200, url: 'https://a.test/x/y' })).toBe(true)
    expect(f.test({ method: 'POST', status: 200, url: 'https://a.test/x' })).toBe(false)
    expect(f.test({ method: 'GET', status: 500, url: 'https://a.test/x' })).toBe(false)
    expect(makeFilter({}, rules).test({})).toBe(true)
  })
  it('humanLine shows status, method, url, source, size and time', () => {
    const line = humanLine(
      { method: 'GET', url: 'https://a.test/x', status: 200, source: 'passthrough', bytes: 2048, ms: 12, error: null },
      new Date(2026, 0, 2, 3, 4, 5),
    )
    expect(line).toBe('03:04:05 200 GET https://a.test/x  passthrough 2.0 KB  12ms')
  })
})

describe('net list --studio (unit)', () => {
  const { runListStudio } = require('../lib/net-capture.js')
  const row = (i, over = {}) => ({
    id: String(i),
    method: 'GET',
    url: `https://api.example.test/v1/item/${i}`,
    status: 200,
    ms: 12,
    bytes: 100,
    source: 'upstream',
    mocked: false,
    rule: null,
    error: null,
    headers: {},
    ...over,
  })
  function setup({ body, getError, findError, opts = {}, redact } = {}) {
    const out = []
    const err = []
    const calls = { find: [], get: [] }
    const deps = {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      redact,
      deviceCommand: {
        ambiguousHostMessage: () => null,
        resolveTarget: () => ({ host: '192.0.2.10', ecpPort: 8060 }),
        announceCachedHost: () => {},
      },
      studioClient: {
        findStudio: async (a) => {
          calls.find.push(a)
          if (findError) throw findError
          return { base: 'http://127.0.0.1:8702', port: 8702, via: 'lease' }
        },
        getJson: async (b, p) => {
          calls.get.push(p)
          if (getError) throw getError
          return body
        },
      },
    }
    const go = (o = opts) => runListStudio(o, deps)
    return { go, out, err, calls }
  }
  const wrap = (requests, over = {}) => ({ total: requests.length, agentHellos: 1, netHellos: 3, requests, ...over })
  const coded = (code, message) => Object.assign(new Error(message), { code })

  it('asks for lite rows (limit 100 by default), prints lines and the hello header', async () => {
    const s = setup({ body: wrap([row(1), row(2)], { total: 412 }) })
    expect(await s.go({})).toBe(0)
    expect(s.calls.get).toEqual(['/api/net/requests?lite=1&limit=100'])
    expect(s.out.join('')).toContain('1 200 GET https://api.example.test/v1/item/1')
    expect(s.err.join('')).toBe('[brighttest net list] via Studio :8702, 2 of 412 requests, hellos agent 1 / net 3\n')
  })
  it('--limit is sent to Studio without filters; with filters the newest 500 are fetched and filtered here', async () => {
    const a = setup({ body: wrap([row(1)]) })
    await a.go({ limit: '20' })
    expect(a.calls.get).toEqual(['/api/net/requests?lite=1&limit=20'])
    const b = setup({ body: wrap([row(1), row(2, { status: 500 }), row(3, { status: 500 })]) })
    expect(await b.go({ status: '500', limit: '1' })).toBe(0)
    expect(b.calls.get).toEqual(['/api/net/requests?lite=1&limit=500'])
    expect(b.out.join('')).toContain('3 500 GET')
    expect(b.out.join('')).not.toContain('2 500 GET')
  })
  it('keeps only the newest 100 rows by default, in text and in --json, and --limit goes up to 500', async () => {
    const many = Array.from({ length: 150 }, (_, i) => row(i + 1))
    const a = setup({ body: wrap(many) })
    expect(await a.go({})).toBe(0)
    const lines = a.out.join('').trim().split('\n')
    expect(lines).toHaveLength(100)
    expect(lines[0]).toContain(' GET https://api.example.test/v1/item/51')
    expect(lines[99]).toContain('/item/150')
    const j = setup({ body: wrap(many) })
    expect(await j.go({ json: true })).toBe(0)
    const rows = j.out
      .join('')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    expect(rows.map((r) => r.id)).toEqual(many.slice(50).map((r) => r.id))
    const big = Array.from({ length: 500 }, (_, i) => row(i + 1))
    const m = setup({ body: wrap(big) })
    expect(await m.go({ limit: '500' })).toBe(0)
    expect(m.calls.get).toEqual(['/api/net/requests?lite=1&limit=500'])
    expect(m.out.join('').trim().split('\n')).toHaveLength(500)
    const f = setup({ body: wrap(many) })
    expect(await f.go({ method: 'GET' })).toBe(0)
    expect(f.out.join('').trim().split('\n')).toHaveLength(100)
  })
  it('refuses a limit outside 1 to 500 before any request', async () => {
    for (const limit of ['0', '501', 'x']) {
      const s = setup({ body: wrap([]) })
      expect(await s.go({ limit })).toBe(2)
      expect(s.err.join('')).toContain('--limit needs a whole number from 1 to 500 with --studio')
      expect(s.calls.find).toEqual([])
    }
  })
  it('userinfo and a header masked only by the local config are hidden', async () => {
    const s = setup({
      redact: { headers: ['x-team-id'] },
      body: wrap([
        row(1, {
          url: 'https://user:hunter2@api.example.test/a?demo_q=zzz',
          headers: { 'X-Team-Id': 'abc123', 'X-Ok': 'fine' },
        }),
      ]),
    })
    expect(await s.go({ json: true, studio: true })).toBe(0)
    const text = s.out.join('')
    expect(text).not.toContain('hunter2')
    expect(text).not.toContain('abc123')
    const r = JSON.parse(text)
    expect(r.headers['X-Ok']).toBe('fine')
    expect(r.url).toBe('https://api.example.test/a?demo_q=zzz')
  })
  it('a query value masked only by the local config is hidden', async () => {
    const s = setup({
      redact: { query: ['demo_q'] },
      body: wrap([row(1, { url: 'https://api.example.test/a?demo_q=zzz&k=1' })]),
    })
    expect(await s.go({})).toBe(0)
    expect(s.out.join('')).not.toContain('zzz')
    expect(s.out.join('')).toContain('k=1')
  })
  it('output over 128 KB is NET_OUTPUT_TOO_LARGE, exit 1, nothing printed', async () => {
    const rows = Array.from({ length: 400 }, (_, i) =>
      row(i + 1, { url: `https://api.example.test/${'p'.repeat(400)}/${i}` }),
    )
    const s = setup({ body: wrap(rows) })
    expect(await s.go({ limit: '400' })).toBe(1)
    expect(s.out).toEqual([])
    expect(s.err.join('')).toMatch(/NET_OUTPUT_TOO_LARGE.*Narrow with --limit or filters/)
  })
  it('netHellos 0 adds the hint, null hellos print a question mark', async () => {
    const a = setup({ body: wrap([row(1)], { netHellos: 0 }) })
    await a.go({})
    expect(a.err.join('')).toContain("hellos agent 1 / net 0; the app has not dialed Studio's hub")
    const b = setup({ body: wrap([], { agentHellos: null, netHellos: null }) })
    await b.go({})
    expect(b.err.join('')).toContain('hellos agent ? / net ?')
    expect(b.err.join('')).not.toContain('dialed')
  })
  it.each([
    ['find', 'STUDIO_NOT_FOUND', 69],
    ['find', 'DEVICE_BUSY', 75],
    ['find', 'LEASE_DIR', 78],
    ['get', 'DEVICE_BUSY', 75],
    ['get', 'STUDIO_NO_HUB', 1],
    ['get', 'STUDIO_UNREACHABLE', 1],
  ])('%s error %s is exit %i', async (where, code, exit) => {
    const e = coded(code, 'said so')
    const s = setup({ [where === 'find' ? 'findError' : 'getError']: e, body: wrap([]) })
    expect(await s.go({})).toBe(exit)
    expect(s.err.join('')).toContain(`${code}: said so`)
    expect(s.out).toEqual([])
  })
  it('--studio-url ignores a host from the environment or cache (only --host counts)', async () => {
    const a = setup({ body: wrap([row(1)]) })
    expect(await a.go({ studioUrl: 'http://127.0.0.1:8702' })).toBe(0)
    expect(a.calls.find[0]).toMatchObject({ url: 'http://127.0.0.1:8702', host: undefined })
    const b = setup({ body: wrap([row(1)]) })
    expect(await b.go({ studioUrl: 'http://127.0.0.1:8702', host: '192.0.2.10' })).toBe(0)
    expect(b.calls.find[0].host).toBe('192.0.2.10')
  })
  it('a malformed list is exit 1', async () => {
    const s = setup({ body: { total: 1, requests: [{ nope: 1 }] } })
    expect(await s.go({})).toBe(1)
    const t = setup({ body: { total: 1 } })
    expect(await t.go({})).toBe(1)
  })
})
