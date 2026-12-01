import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'

const require = createRequire(import.meta.url)
const studio = require('../lib/studio/server.js')
const { createEventLog } = require('../lib/instrument/events.js')
const { createStateOps } = require('../lib/instrument/state-ops.js')
const { createFakeRoku } = require('./fixtures/fake-roku/server.js')

// Connecting from the Devices page creates or replaces Studio's hub, and is refused while a run is in flight.
// Fake Roku + a fake hub factory; no device.
const TOKEN = '0123456789abcdef0123456789abcdef' // dummy
let dir, fake, server, port, prevPort, prevHost, prevCache, hubs, starts, streams, overlaps, startGate

function req(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body)
    const r = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: p,
        headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
      },
      (res) => {
        let b = ''
        res.on('data', (c) => (b += c))
        res.on('end', () => {
          let json = null
          try {
            json = JSON.parse(b)
          } catch {
            /* not json */
          }
          resolve({ status: res.statusCode, json })
        })
      },
    )
    r.on('error', reject)
    if (data) r.write(data)
    r.end()
  })
}
const until = async (fn, ms = 6000) => {
  const t = Date.now()
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 15))
  }
}

async function boot(opts = {}) {
  hubs = []
  starts = []
  overlaps = [] // a hub that started while an earlier one had not finished stopping
  startGate = null // a promise the next start waits on (a start still in progress)
  const startLanHub = async (o) => {
    const n = hubs.length + 1
    if (startGate) {
      const g = startGate
      startGate = null
      await g
    }
    for (const h of hubs) if (!h.stopped) overlaps.push(`hub ${n} started while hub ${h.n} was running`)
    const log = createEventLog({ sessionId: `sess${n}` })
    const hub = {
      host: '0.0.0.0',
      port: 8790,
      n,
      stopped: false,
      events: new EventEmitter(),
      log,
      hellos: 1,
      lastHelloAt: 1000,
      sessionId: `sess${n}`,
      stateOps: createStateOps({ session: `sess${n}` }),
      stop: async () => {
        await new Promise((r) => setTimeout(r, 30)) // a slow stop: the next hub must wait for it
        hub.stopped = true
      },
      emitLocal(kind, data) {
        const s = log.push({ src: 'hub', kind, data })
        hub.events.emit('event', s)
        return s
      },
    }
    hubs.push(hub)
    starts.push(o)
    return hub
  }
  server = await studio.start({
    port: 0,
    rootDir: dir,
    cfg: { instrument: { hub: { host: '10.0.0.5', port: 8791 } }, rootDir: dir },
    hubOpts: { startLanHub, env: { BRIGHTTEST_HUB_TOKEN: TOKEN } },
    leaseOpts: { acquireOpts: { dir, timers: false, identity: {} }, tickMs: 20 },
    ...opts,
  })
  port = server.address().port
}

beforeEach(async () => {
  streams = []
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-studio-connect-hub-'))
  fake = createFakeRoku({ scenario: 'healthy', ecpPort: 0, installerPort: 0, consolePort: 0, debugPort: 0 })
  const a = await fake.start()
  prevPort = process.env.ROKU_ECP_PORT
  prevHost = process.env.ROKU_HOST
  prevCache = process.env.BRIGHTTEST_CACHE
  process.env.ROKU_ECP_PORT = String(a.ecpPort)
  process.env.BRIGHTTEST_LEASE_DIR = dir
  process.env.BRIGHTTEST_CACHE = path.join(dir, 'devices.json') // empty: Studio starts hostless
  delete process.env.ROKU_HOST
})
afterEach(async () => {
  for (const s of streams) s.destroy()
  if (server) server.close()
  server = null
  await fake.stop()
  if (prevPort === undefined) delete process.env.ROKU_ECP_PORT
  else process.env.ROKU_ECP_PORT = prevPort
  if (prevHost !== undefined) process.env.ROKU_HOST = prevHost
  if (prevCache === undefined) delete process.env.BRIGHTTEST_CACHE
  else process.env.BRIGHTTEST_CACHE = prevCache
  delete process.env.BRIGHTTEST_LEASE_DIR
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('connect and the Studio hub', () => {
  it('a Studio started with no device gets a hub on its first connect; State and Network answer', async () => {
    await boot()
    expect((await req('GET', '/api/net/requests')).status).toBe(503) // nothing connected yet: no hub
    expect((await req('POST', '/api/connect', { host: '127.0.0.1', password: 'rokudev-test' })).status).toBe(200)
    const net = await req('GET', '/api/net/requests')
    expect(net.status).toBe(200)
    expect(starts).toHaveLength(1)
    expect(starts[0].deviceHost).toBe('127.0.0.1')
    const state = await req('GET', '/api/state')
    expect(state.status).not.toBe(503) // the State route sees the hub, not "no hub"
    expect(state.json && state.json.code).not.toBe('NO_HUB')
  })

  it('connecting to another device stops the old hub and serves the new one', async () => {
    await boot({ host: '127.0.0.1', password: 'rokudev-test' })
    expect((await req('GET', '/api/net/requests')).status).toBe(200)
    expect(starts.map((s) => s.deviceHost)).toEqual(['127.0.0.1'])
    hubs[0].emitLocal('net', { marker: 'first' })
    expect((await req('POST', '/api/connect', { host: 'localhost', password: 'rokudev-test' })).status).toBe(200)
    expect((await req('GET', '/api/net/requests')).status).toBe(200)
    await until(() => starts.length === 2)
    expect(starts[1].deviceHost).toBe('localhost')
    expect(hubs[0].stopped).toBe(true) // no stale hub keeps serving
    expect(hubs[1].stopped).toBe(false)
    expect(overlaps).toEqual([]) // the old hub was gone before the new one started
  })

  it('reconnecting to the same device keeps its hub', async () => {
    await boot({ host: '127.0.0.1', password: 'rokudev-test' })
    await req('GET', '/api/net/requests')
    expect((await req('POST', '/api/connect', { host: '127.0.0.1', password: 'rokudev-test' })).status).toBe(200)
    await req('GET', '/api/net/requests')
    expect(starts).toHaveLength(1)
    expect(hubs[0].stopped).toBe(false)
  })

  it('refuses a connect while a run is in flight and leaves the run alone', async () => {
    await boot({ host: '127.0.0.1', password: 'rokudev-test' })
    fs.mkdirSync(path.join(dir, 'flows'), { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'flows', 'slow.e2e.yaml'),
      'appId: dev\nsteps:\n  - wait: 10\n  - waitFor: { text: "never shown anywhere", timeout: 30 }\n',
    )
    const events = []
    const r = http.get({ host: '127.0.0.1', port, path: '/api/run?file=slow.e2e.yaml' }, (res) => {
      let buf = ''
      res.on('data', (c) => {
        buf += c
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i)
          buf = buf.slice(i + 2)
          if (chunk.startsWith('data: ')) events.push(JSON.parse(chunk.slice(6)))
        }
      })
    })
    streams.push(r)
    await until(() => events.some((e) => e.type === 'start'))
    const runId = events.find((e) => e.type === 'start').runId
    const c = await req('POST', '/api/connect', { host: 'localhost', password: 'rokudev-test' })
    expect(c.status).toBe(409)
    expect(c.json).toMatchObject({ code: 'RUN_IN_PROGRESS' })
    expect(c.json.error).toMatch(/run is in progress/)
    expect((await req('GET', '/api/device')).json.host).toBe('127.0.0.1') // still on the old device
    expect(events.some((e) => e.type === 'done' || e.type === 'stopped')).toBe(false) // the run is still going
    expect((await req('POST', '/api/run/stop', { runId })).status).toBe(200)
  })

  it('refuses when a run starts while the device is still answering the connect', async () => {
    await boot({ host: '127.0.0.1', password: 'rokudev-test' })
    fs.mkdirSync(path.join(dir, 'flows'), { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'flows', 'slow.e2e.yaml'),
      'appId: dev\nsteps:\n  - wait: 10\n  - waitFor: { text: "never shown anywhere", timeout: 30 }\n',
    )
    fake.setFault({ mode: 'slow', path: '/query/device-info', ms: 600 })
    const connecting = req('POST', '/api/connect', { host: 'localhost', password: 'rokudev-test' })
    await new Promise((r) => setTimeout(r, 100))
    const events = []
    const r = http.get({ host: '127.0.0.1', port, path: '/api/run?file=slow.e2e.yaml' }, (res) => {
      let buf = ''
      res.on('data', (c) => {
        buf += c
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i)
          buf = buf.slice(i + 2)
          if (chunk.startsWith('data: ')) events.push(JSON.parse(chunk.slice(6)))
        }
      })
    })
    streams.push(r)
    const c = await connecting
    fake.setFault(null)
    expect(c.status).toBe(409)
    expect(c.json).toMatchObject({ code: 'RUN_IN_PROGRESS' })
    await until(() => events.some((e) => e.type === 'start'))
    const runId = events.find((e) => e.type === 'start').runId
    expect((await req('GET', '/api/device')).json.host).toBe('127.0.0.1')
    expect(events.some((e) => e.type === 'aborted' || e.type === 'done')).toBe(false)
    expect((await req('POST', '/api/run/stop', { runId })).status).toBe(200)
  })

  it('12 alternating connects add at most one exit listener and no warning', async () => {
    await boot({ host: '127.0.0.1', password: 'rokudev-test' })
    const warnings = []
    const onWarn = (w) => warnings.push(w.name)
    process.on('warning', onWarn)
    const before = process.listenerCount('exit')
    try {
      for (let i = 0; i < 12; i++) {
        const host = i % 2 === 0 ? 'localhost' : '127.0.0.1'
        expect((await req('POST', '/api/connect', { host, password: 'rokudev-test' })).status).toBe(200)
      }
      await new Promise((r) => setTimeout(r, 50))
      expect(process.listenerCount('exit') - before).toBeLessThanOrEqual(1)
      expect(warnings).not.toContain('MaxListenersExceededWarning')
    } finally {
      process.off('warning', onWarn)
    }
  })

  it('a connect while the old hub is still starting waits for it, then starts the new one', async () => {
    let release
    await boot({ host: '127.0.0.1', password: 'rokudev-test' })
    startGate = new Promise((r) => {
      release = r
    })
    const first = req('GET', '/api/net/requests').catch(() => null) // takes the lease; the hub start hangs on the gate
    await new Promise((r) => setTimeout(r, 150))
    expect(starts).toHaveLength(0)
    expect((await req('POST', '/api/connect', { host: 'localhost', password: 'rokudev-test' })).status).toBe(200)
    release()
    await first
    expect((await req('GET', '/api/net/requests')).status).toBe(200)
    await until(() => starts.length >= 1 && hubs.length >= 1)
    expect(hubs.filter((h) => !h.stopped)).toHaveLength(1)
    expect(starts[starts.length - 1].deviceHost).toBe('localhost')
    expect(overlaps).toEqual([])
  })

  it('reconnecting the pool member Studio already holds starts a hub for it', async () => {
    await boot({
      password: 'rokudev-test', // a pool needs a known password for every member
      cfg: {
        instrument: { hub: { host: '10.0.0.5', port: 8791 } },
        deviceLease: { pool: ['127.0.0.1', 'localhost'] },
        rootDir: dir,
      },
    })
    expect((await req('POST', '/api/lease', { action: 'acquire' })).json).toMatchObject({ holding: true, pool: true })
    expect(starts).toHaveLength(0) // pool mode: no hub
    expect((await req('POST', '/api/connect', { host: '127.0.0.1', password: 'rokudev-test' })).status).toBe(200)
    expect((await req('GET', '/api/net/requests')).status).toBe(200)
    expect(starts.map((s) => s.deviceHost)).toEqual(['127.0.0.1'])
  })
})
