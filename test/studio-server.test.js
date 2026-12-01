import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { createRequire } from 'node:module'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
// Isolate from the developer's real device cache: Studio resolves its device like the CLI lanes.
process.env.BRIGHTTEST_CACHE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-studio-cache-')), 'devices.json')
const studio = require('../lib/studio/server.js')

// Studio request guard (REL-02): loopback Host only, same-origin only, JSON-only mutating requests.
// No device is connected; /api/flow (writes a file under <root>/flows) is the observable side effect.
let server, port, root
const FLOW = JSON.stringify({ file: 'x.e2e.yaml', text: 'appId: dev\nsteps:\n  - launch\n' })

function req(method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      let b = ''
      res.on('data', (c) => (b += c))
      res.on('end', () => resolve({ status: res.statusCode, body: b }))
    })
    r.on('error', reject)
    if (body !== undefined) r.write(body)
    r.end()
  })
}
const post = (headers, body = FLOW) =>
  req('POST', '/api/flow', { headers: { 'Content-Type': 'application/json', ...headers }, body })
const written = () => fs.existsSync(path.join(root, 'flows', 'x.e2e.yaml'))
const clean = () => fs.rmSync(path.join(root, 'flows'), { recursive: true, force: true })

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-guard-'))
  server = await studio.start({ port: 0, rootDir: root })
  port = server.address().port
})
afterAll(() => {
  server.close()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('studio Host guard', () => {
  it.each(['rebind.example:1', 'rebind.example', '10.0.0.5:8700', 'localhost.evil.example', '127.0.0.1.evil.example'])(
    'rejects Host %s on every kind of route',
    async (h) => {
      for (const p of ['/api/device', '/', '/api/tree', '/api/flows'])
        expect((await req('GET', p, { headers: { Host: h } })).status).toBe(403)
      expect((await post({ Host: h })).status).toBe(403)
      expect(written()).toBe(false)
    },
  )
  it.each([`127.0.0.1:PORT`, 'localhost:PORT', '[::1]:PORT', 'LOCALHOST:PORT', 'localhost.:PORT', 'localhost'])(
    'allows Host %s',
    async (h) => {
      expect((await req('GET', '/api/device', { headers: { Host: h.replace('PORT', port) } })).status).toBe(200)
    },
  )
})

describe('studio Origin / Sec-Fetch-Site guard', () => {
  const sameOrigin = () => `http://127.0.0.1:${port}`
  it.each([
    ['cross-site Origin', () => ({ Origin: 'https://evil.example' })],
    ['Origin: null', () => ({ Origin: 'null' })],
    ['other local port', () => ({ Origin: 'http://localhost:9999' })],
    ['Sec-Fetch-Site: cross-site', () => ({ 'Sec-Fetch-Site': 'cross-site' })],
    ['Sec-Fetch-Site: same-site', () => ({ 'Sec-Fetch-Site': 'same-site' })],
  ])('rejects %s with 403 and no side effect', async (_n, h) => {
    expect((await post(h())).status).toBe(403)
    expect(written()).toBe(false)
  })
  it('rejects a cross-site GET /api/run too', async () => {
    const r = await req('GET', '/api/run?file=source/tests/Any.spec.bs', {
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    })
    expect(r.status).toBe(403)
    expect(
      (await req('GET', '/api/run?file=source/tests/Any.spec.bs', { headers: { Origin: 'https://evil.example' } }))
        .status,
    ).toBe(403)
  })
  it('rejects a cross-site GET too', async () => {
    expect((await req('GET', '/api/device', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403)
  })
  it.each([
    ['same-origin Origin', () => ({ Origin: sameOrigin() })],
    ['localhost same-origin Origin', () => ({ Origin: `http://localhost:${port}` })],
    ['Sec-Fetch-Site: same-origin, no Origin', () => ({ 'Sec-Fetch-Site': 'same-origin' })],
    ['no Origin headers (curl)', () => ({})],
  ])('allows %s', async (_n, h) => {
    clean()
    expect((await post(h())).status).toBe(200)
    expect(written()).toBe(true)
    clean()
  })
})

describe('studio JSON-only mutating requests', () => {
  const routes = [
    '/api/connect',
    '/api/flow',
    '/api/keypress',
    '/api/perf/start',
    '/api/perf/stop',
    '/api/perf/marker',
    '/api/perf/console',
    '/api/launch',
    '/api/perf/perfetto/start',
  ]
  const types = ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', null]
  for (const route of routes) {
    it(`${route} rejects non-JSON content types with 415`, async () => {
      for (const t of types) {
        const headers = t ? { 'Content-Type': t } : {}
        expect((await req('POST', route, { headers, body: FLOW })).status).toBe(415)
      }
    })
  }
  it('does not write a flow for a text/plain POST', async () => {
    clean()
    expect((await req('POST', '/api/flow', { headers: { 'Content-Type': 'text/plain' }, body: FLOW })).status).toBe(415)
    expect(written()).toBe(false)
  })
  it('accepts application/json with a charset', async () => {
    clean()
    expect((await post({ 'Content-Type': 'application/json; charset=utf-8' })).status).toBe(200)
    clean()
  })
  it('still lets the .bsprof import send application/octet-stream (past the guard)', async () => {
    const r = await req('POST', '/api/perf/bsprof', {
      headers: { 'Content-Type': 'application/octet-stream' },
      body: 'x',
    })
    expect(r.status).not.toBe(415)
    expect(r.status).not.toBe(403)
  })
  it('does not allow octet-stream on other routes', async () => {
    expect(
      (await req('POST', '/api/flow', { headers: { 'Content-Type': 'application/octet-stream' }, body: FLOW })).status,
    ).toBe(415)
  })
})

// BUG-B1: /api/perf/console passes the active channel title so targeted commands select the console target.
describe('/api/perf/console target selection', () => {
  const sgdebug = require('../lib/studio/sgdebug.js')
  const { createFakeRoku } = require('./fixtures/fake-roku/server.js')
  let stub, srv, p2, ecpUrl, origQuery, calls, queryImpl
  const run = (command) =>
    new Promise((resolve, reject) => {
      const body = JSON.stringify({ command })
      const r = http.request(
        {
          host: '127.0.0.1',
          port: p2,
          method: 'POST',
          path: '/api/perf/console',
          headers: { 'Content-Type': 'application/json' },
        },
        (res) => {
          let b = ''
          res.on('data', (c) => (b += c))
          res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b) }))
        },
      )
      r.on('error', reject)
      r.end(body)
    })
  beforeAll(async () => {
    stub = createFakeRoku({ scenario: 'healthy' })
    const a = await stub.start()
    ecpUrl = a.ecpUrl
    process.env.ROKU_ECP_PORT = String(a.ecpPort)
    srv = await studio.start({ port: 0, rootDir: root, host: '127.0.0.1', password: 'fake-pw' })
    delete process.env.ROKU_ECP_PORT
    p2 = srv.address().port
    origQuery = sgdebug.query
    sgdebug.query = async (host, name, opts) => {
      calls.push({ host, name, opts })
      return queryImpl(name, opts)
    }
  })
  afterAll(async () => {
    sgdebug.query = origQuery
    srv.close()
    await stub.stop()
  })
  const reset = () => {
    calls = []
    queryImpl = (name) => ({ name, raw: '', parsed: null })
  }

  it('passes the active-app title as channel for a targeted command', async () => {
    reset()
    const r = await run('sgperf_report')
    expect(r.status).toBe(200)
    expect(calls[0].opts).toEqual({ channel: 'Fake Channel' })
  })
  it('does not need an active app for untargeted commands', async () => {
    reset()
    const r = await run('plugins')
    expect(r.status).toBe(200)
    expect(calls[0].opts).toEqual({ channel: null })
  })
  it('maps "target not found" to a clear 409', async () => {
    reset()
    queryImpl = () => {
      throw new Error('console target not found for channel "Fake Channel" (targets: none)')
    }
    const r = await run('chanperf')
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('TARGET_NOT_FOUND')
    expect(r.json.error).toMatch(/target not found/)
  })
  it('200 body carries status and reason from the console reply', async () => {
    reset()
    queryImpl = (name) => ({
      name,
      raw: '',
      parsed: null,
      status: 'empty',
      reason: 'no output came back before the quiet wait ended',
    })
    const r = await run('sgperf_report')
    expect(r.status).toBe(200)
    expect(r.json.status).toBe('empty')
    expect(r.json.reason).toMatch(/quiet wait/)
  })
  it('502 for a stub-target error carries status and reason', async () => {
    reset()
    queryImpl = () => {
      const e = new Error('target answered "Command not recognized"')
      e.status = 'stub-target'
      e.reason = 'stub command set'
      throw e
    }
    const r = await run('chanperf')
    expect(r.status).toBe(502)
    expect(r.json.status).toBe('stub-target')
    expect(r.json.reason).toBe('stub command set')
    expect(r.json.error).toMatch(/Command not recognized/)
  })
  it('409 when Home is in front for a targeted command', async () => {
    reset()
    await fetch(`${ecpUrl}/keypress/Home`, { method: 'POST' })
    const r = await run('sgperf_report')
    expect(r.status).toBe(409)
    expect(r.json.error).toMatch(/no channel in front/)
    expect(calls).toEqual([])
  })
})

// ROB-11: the Studio mirror obeys the large-tree policy (full reads of >3,000-node trees are spaced out;
// in between, /api/tree answers from cache).
describe('/api/tree large-tree rate limit', () => {
  const { createFakeRoku } = require('./fixtures/fake-roku/server.js')
  let stub, srv, p3
  beforeAll(async () => {
    stub = createFakeRoku({ scenario: 'large-tree-6k' })
    const a = await stub.start()
    process.env.ROKU_ECP_PORT = String(a.ecpPort)
    srv = await studio.start({ port: 0, rootDir: root, host: '127.0.0.1', password: 'fake-pw' })
    delete process.env.ROKU_ECP_PORT
    p3 = srv.address().port
  })
  afterAll(async () => {
    srv.close()
    await stub.stop()
  })
  const get = (path) =>
    new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: p3, path }, (res) => {
          let b = ''
          res.on('data', (c) => (b += c))
          res.on('end', () => resolve(res.statusCode))
        })
        .on('error', reject)
    })
  it('issues one full sgnodes read for a burst of /api/tree calls on a 6k tree', async () => {
    for (let i = 0; i < 5; i++) expect(await get('/api/tree')).toBe(200)
    const full = stub.log.filter((e) => /\/query\/sgnodes\/all/.test(JSON.stringify(e)))
    expect(full).toHaveLength(1)
  }, 30000)
})

// STA-S-T3: /api/tree carries the agent snapshot as read-only layers (stubbed device on loopback).
describe('/api/tree agent layers (read-only)', () => {
  const { createFakeRoku } = require('./fixtures/fake-roku/server.js')
  let stub, srv, p4
  let doc
  const publish = (d) => {
    doc = d
    stub.setAgentText(JSON.stringify(d))
  }
  const call = (method, path, headers = {}) =>
    new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: p4, method, path, headers }, (res) => {
        let b = ''
        res.on('data', (c) => (b += c))
        res.on('end', () => resolve({ status: res.statusCode, body: b }))
      })
      r.on('error', reject)
      r.end(method === 'POST' ? '{}' : undefined)
    })
  beforeAll(async () => {
    stub = createFakeRoku({ scenario: 'healthy' })
    const a = await stub.start()
    process.env.ROKU_ECP_PORT = String(a.ecpPort)
    srv = await studio.start({ port: 0, rootDir: root, host: '127.0.0.1', password: 'fake-pw' })
    delete process.env.ROKU_ECP_PORT
    p4 = srv.address().port
  })
  afterAll(async () => {
    srv.close()
    await stub.stop()
  })

  it('includes the layers from the agent snapshot', async () => {
    publish({
      v: 1,
      seq: 7,
      snapshot: { layers: { global: { user: { tier: 'gold' } }, registry: { prefs: { a: 1 } }, focus: ['Grid'] } },
      truncated: [],
    })
    const r = await call('GET', '/api/tree')
    expect(r.status).toBe(200)
    const agent = JSON.parse(r.body).agent
    expect(agent.present).toBe(true)
    expect(agent.seq).toBe(7)
    expect(Object.keys(agent.layers)).toEqual(['global', 'registry', 'focus'])
    expect(agent.layers.global.state).toEqual({ user: { tier: 'gold' } })
    expect(agent.layers.global.truncated).toEqual([])
  })
  it('marks a truncated layer and never drops the marker', async () => {
    publish({
      v: 1,
      seq: 8,
      snapshot: { layers: { global: { big: '$truncated:bytes' }, focus: [] } },
      truncated: ['global.big:bytes'],
    })
    const agent = JSON.parse((await call('GET', '/api/tree')).body).agent
    expect(agent.layers.global.truncated).toEqual(['global.big:bytes'])
    expect(agent.layers.focus.truncated).toEqual([])
    expect(agent.truncated).toEqual(['global.big:bytes'])
  })
  it('reports an over-limit document as an error, not a cut', async () => {
    publish({ v: 1, snapshot: { layers: { global: { s: 'x'.repeat(256 * 1024 + 1) } } } })
    const agent = JSON.parse((await call('GET', '/api/tree')).body).agent
    expect(agent.error).toMatch(/256 KB/)
    expect(agent.layers).toEqual({})
  })
  it('has no write route for layers', async () => {
    for (const p of ['/api/state', '/api/state/layers', '/api/agent', '/api/layers']) {
      const r = await call('POST', p, { 'Content-Type': 'application/json' })
      expect([403, 404, 405]).toContain(r.status)
    }
  })
  it('rejects a foreign Host on the tree route', async () => {
    publish({ v: 1, snapshot: { layers: { global: {} } }, truncated: [] })
    const r = await call('GET', '/api/tree', { Host: 'rebind.example:1' })
    expect(r.status).toBe(403)
    expect(r.body).not.toMatch(/layers/)
  })
})

// PRF-04: /api/perf/session carries fps from /query/graphics-frame-rate, or null when the device does not answer.
describe('/api/perf/session fps', () => {
  const { createFakeRoku } = require('./fixtures/fake-roku/server.js')
  let stub, proxy, srv, p5, answer
  const call = (method, path) =>
    new Promise((resolve, reject) => {
      const r = http.request(
        { host: '127.0.0.1', port: p5, method, path, headers: { 'Content-Type': 'application/json' } },
        (res) => {
          let b = ''
          res.on('data', (c) => (b += c))
          res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b) }))
        },
      )
      r.on('error', reject)
      r.end(method === 'POST' ? '{}' : undefined)
    })
  beforeAll(async () => {
    stub = createFakeRoku({ scenario: 'healthy' })
    const a = await stub.start()
    // Front the fake device: answer the frame-rate query here, forward everything else.
    proxy = http.createServer((rq, rs) => {
      if (rq.url === '/query/graphics-frame-rate') {
        if (answer === null) {
          rs.statusCode = 404
          return rs.end('not found')
        }
        rs.setHeader('Content-Type', 'text/xml')
        return rs.end(`<graphics-frame-rate><frame-rate>${answer}</frame-rate></graphics-frame-rate>`)
      }
      const up = http.request(
        { host: '127.0.0.1', port: a.ecpPort, method: rq.method, path: rq.url, headers: rq.headers },
        (ur) => {
          rs.writeHead(ur.statusCode, ur.headers)
          ur.pipe(rs)
        },
      )
      up.on('error', () => {
        rs.statusCode = 502
        rs.end()
      })
      rq.pipe(up)
    })
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r))
    process.env.ROKU_ECP_PORT = String(proxy.address().port)
    srv = await studio.start({ port: 0, rootDir: root, host: '127.0.0.1', password: 'fake-pw' })
    delete process.env.ROKU_ECP_PORT
    p5 = srv.address().port
  })
  afterAll(async () => {
    await call('POST', '/api/perf/stop')
    srv.close()
    proxy.close()
    await stub.stop()
  })
  const sample = async () => {
    expect((await call('POST', '/api/perf/start')).status).toBe(200)
    const deadline = Date.now() + 8000
    for (;;) {
      const r = await call('GET', '/api/perf/session')
      if (r.json.samples && r.json.samples.length) {
        await call('POST', '/api/perf/stop')
        return r.json.samples[0]
      }
      if (Date.now() > deadline) throw new Error('no sample')
      await new Promise((r2) => setTimeout(r2, 100))
    }
  }
  it('reports fps when the device answers', async () => {
    answer = 60
    expect((await sample()).fps).toBe(60)
  })
  it('reports fps null with a reason, not an error, when it does not', async () => {
    answer = null
    const s = await sample()
    expect(s.fps).toBeNull()
    expect(typeof s.fpsReason).toBe('string')
  })
})

// Mock-this and the HAR route mask a body key by name only when the Studio net config lists it.
describe('net body key redaction is opt-in (mock-this, HAR)', () => {
  const { EventEmitter } = require('node:events')
  const { createEventLog } = require('../lib/instrument/events.js')
  const { startHarness, request } = require('./fixtures/net/harness.js')
  const { createFakeRoku } = require('./fixtures/fake-roku/server.js')
  let dir, fake, srv, sp, harness, prevPort
  const call = (p) =>
    new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: sp, path: p }, (res) => {
          let b = ''
          res.on('data', (c) => (b += c))
          res.on('end', () => resolve({ status: res.statusCode, text: b }))
        })
        .on('error', reject)
    })
  const boot = async (redact) => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-studio-redact-'))
    fake = createFakeRoku({ scenario: 'healthy', ecpPort: 0, installerPort: 0, consolePort: 0, debugPort: 0 })
    const a = await fake.start()
    prevPort = process.env.ROKU_ECP_PORT
    process.env.ROKU_ECP_PORT = String(a.ecpPort)
    process.env.BRIGHTTEST_LEASE_DIR = dir
    const prevCache = process.env.BRIGHTTEST_CACHE
    process.env.BRIGHTTEST_CACHE = path.join(dir, 'devices.json')
    const log = createEventLog({ sessionId: 'sess1' })
    const bus = new EventEmitter()
    harness = await startHarness({ emit: (kind, data) => bus.emit('event', log.push({ src: 'hub', kind, data })) })
    srv = await studio.start({
      host: '127.0.0.1',
      password: 'fake-pw',
      port: 0,
      rootDir: dir,
      net: { proxy: harness.proxy, events: bus, log, redact },
      leaseOpts: { acquireOpts: { dir, timers: false, identity: {} }, tickMs: 20 },
    })
    sp = srv.address().port
    process.env.BRIGHTTEST_CACHE = prevCache
    harness.proxy.ruleSet.add({
      id: 'login',
      url: 'https://api.example.test/login*',
      status: 200,
      headers: { 'content-type': 'application/json' },
      json: { token: 'REDACTED-TEST-VALUE', name: 'keep-me' },
    })
    await request(harness.base + 'https://api.example.test/login')
  }
  afterEach(async () => {
    srv.close()
    await harness.stop()
    await fake.stop()
    if (prevPort === undefined) delete process.env.ROKU_ECP_PORT
    else process.env.ROKU_ECP_PORT = prevPort
    delete process.env.BRIGHTTEST_LEASE_DIR
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('does not mask a body token when bodyKeys is not configured', async () => {
    await boot({})
    expect((await call('/api/net/mock-this?id=r-1')).text).toContain('REDACTED-TEST-VALUE')
    expect((await call('/api/net/har')).text).toContain('REDACTED-TEST-VALUE')
  })
  it('masks a body token in mock-this and the HAR when listed', async () => {
    await boot({ bodyKeys: ['token'] })
    const m = await call('/api/net/mock-this?id=r-1')
    expect(m.status).toBe(200)
    expect(m.text).not.toContain('REDACTED-TEST-VALUE')
    expect(m.text).toContain('<redacted:token>')
    expect(m.text).toContain('keep-me')
    const h = await call('/api/net/har')
    expect(h.text).not.toContain('REDACTED-TEST-VALUE')
    expect(h.text).toContain('keep-me')
  })
  it('redacts a request body before truncating it to 64 KB (non-raw view)', async () => {
    await boot({ bodyKeys: ['password'] })
    const big = JSON.stringify({ password: 'REDACTED-TEST-VALUE-2', pad: 'x'.repeat(70 * 1024) })
    harness.proxy.ruleSet.add({ id: 'post', url: 'https://api.example.test/post*', status: 200 })
    await request(harness.base + 'https://api.example.test/post', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: big,
    })
    const list = JSON.parse((await call('/api/net/requests')).text).requests
    const mine = list.find((r) => r.url.includes('/post'))
    expect(mine.bodyTruncated).toBe(true)
    expect(mine.body.length).toBeLessThanOrEqual(64 * 1024)
    expect(mine.body).not.toContain('REDACTED-TEST-VALUE-2')
    const raw = JSON.parse((await call('/api/net/requests?raw=1')).text).requests.find((r) => r.url.includes('/post'))
    expect(raw.body.length).toBeLessThanOrEqual(64 * 1024)
  })
  it('answers a bad bodyKeys with a clear error, not a TypeError', async () => {
    await boot({})
    srv.close()
    // the route builds its redactor from the live net config
    const bad = await studio.start({
      host: '127.0.0.1',
      password: 'fake-pw',
      port: 0,
      rootDir: dir,
      net: {
        proxy: harness.proxy,
        events: new EventEmitter(),
        log: createEventLog({ sessionId: 's2' }),
        redact: { bodyKeys: 'token' },
      },
      leaseOpts: { acquireOpts: { dir, timers: false, identity: {} }, tickMs: 20 },
    })
    try {
      const r = await new Promise((resolve, reject) =>
        http
          .get({ host: '127.0.0.1', port: bad.address().port, path: '/api/net/requests' }, (res) => {
            let b = ''
            res.on('data', (c) => (b += c))
            res.on('end', () => resolve({ status: res.statusCode, text: b }))
          })
          .on('error', reject),
      )
      expect(r.status).toBe(400)
      expect(r.text).toMatch(/redact\.bodyKeys must be an array of strings/)
    } finally {
      bad.close()
      srv = { close() {} }
    }
  })
})

// .bsprof import and device pull: parsed off the main thread, capped at 64 MiB, answered 413 past the cap.
describe('studio bsprof import and pull', () => {
  const MIB = 1024 * 1024
  let srv, p, dir, parseCalls, release
  const call = (method, urlPath, { headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: p, method, path: urlPath, headers }, (res) => {
        let b = ''
        res.on('data', (c) => (b += c))
        res.on('end', () => resolve({ status: res.statusCode, body: b }))
      })
      r.on('error', reject)
      if (body !== undefined) r.write(body)
      r.end()
    })
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-bsprof-'))
    parseCalls = []
    srv = await studio.start({
      host: '127.0.0.1',
      password: 'rokudev-test',
      port: 0,
      rootDir: dir,
      leaseOpts: { acquireOpts: { dir: path.join(dir, 'lease'), timers: false, identity: {} } },
      bsprofParse: (buf) => {
        parseCalls.push(buf.length)
        return new Promise((resolve) => {
          release = () => resolve({ ok: true, result: { kind: 'bsprof', totals: {}, functions: [] } })
        })
      },
    })
    p = srv.address().port
  })
  afterAll(() => {
    srv.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('answers a concurrent main-thread GET while an import parse is still pending', async () => {
    const octet = { 'Content-Type': 'application/octet-stream' }
    let importDone = false
    const imp = call('POST', '/api/perf/bsprof', { headers: octet, body: Buffer.alloc(1024, 1) }).then((r) => {
      importDone = true
      return r
    })
    while (parseCalls.length < 1) await new Promise((r) => setImmediate(r))
    const get = await call('GET', '/api/lease/board')
    expect(get.status).toBe(200)
    expect(importDone).toBe(false) // the parse is still pending when the GET has completed
    release()
    const done = await imp
    expect(done.status).toBe(200)
    expect(JSON.parse(done.body).kind).toBe('bsprof')
  })

  it('answers 413 JSON for an oversize import without parsing it', async () => {
    const before = parseCalls.length
    const r = await call('POST', '/api/perf/bsprof', {
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.alloc(64 * MIB + 1),
    })
    expect(r.status).toBe(413)
    expect(JSON.parse(r.body).error).toMatch(/exceeds/)
    expect(parseCalls.length).toBe(before)
  })

  it('answers 413 for a device pull whose Content-Length is over the cap', async () => {
    vi.stubGlobal(
      'fetch',
      async () => new Response('x', { status: 200, headers: { 'content-length': String(64 * MIB + 1) } }),
    )
    const before = parseCalls.length
    const r = await call('GET', '/api/perf/bsprof-pull')
    expect(r.status).toBe(413)
    expect(JSON.parse(r.body).error).toMatch(/exceeds/)
    expect(parseCalls.length).toBe(before)
  })

  it('answers 413 and stops reading a device pull that streams past the cap', async () => {
    let pulled = 0,
      cancelled = false
    const stream = new ReadableStream({
      pull(c) {
        pulled++
        c.enqueue(new Uint8Array(MIB))
      },
      cancel() {
        cancelled = true
      },
    })
    vi.stubGlobal('fetch', async () => new Response(stream, { status: 200 }))
    const before = parseCalls.length
    const r = await call('GET', '/api/perf/bsprof-pull')
    expect(r.status).toBe(413)
    expect(cancelled).toBe(true)
    expect(pulled).toBeLessThan(80)
    expect(parseCalls.length).toBe(before)
  })
})
