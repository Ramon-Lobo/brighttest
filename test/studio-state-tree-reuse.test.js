import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRequire } from 'node:module'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'

const require = createRequire(import.meta.url)
const studio = require('../lib/studio/server.js')
const sg = require('../lib/e2e/sgnodes.js')
const { SETTLE_WINDOW_MS } = require('../lib/studio/tree-freshness.js')
const { createEventLog } = require('../lib/instrument/events.js')
const { createStateOps } = require('../lib/instrument/state-ops.js')
const { createFakeRoku } = require('./fixtures/fake-roku/server.js')

// GET /api/state reuses a tree read at most one second earlier, unless something that could have changed the app
// happened since. The fake Roku's request log counts the full-tree reads; the tree clock is a seam.
let seam, dir, fake, server, port, prevPort, hub, clock, lines, prevDebug, streams

function req(method, p, body) {
  return new Promise((resolve, reject) => {
    const r = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: p,
        headers: method !== 'GET' ? { 'Content-Type': 'application/json' } : {},
      },
      (res) => {
        let b = ''
        res.on('data', (c) => (b += c))
        res.on('end', () => {
          let json
          try {
            json = JSON.parse(b)
          } catch {
            json = null
          }
          resolve({ status: res.statusCode, json })
        })
      },
    )
    r.on('error', reject)
    if (body !== undefined) r.write(JSON.stringify(body))
    r.end()
  })
}

function makeHub() {
  const log = createEventLog({ sessionId: 'sess1' })
  const stateOps = createStateOps({ session: 'sess1' })
  let seq = 0
  const h = {
    sessionId: 'sess1',
    hellos: 1,
    lastHelloAt: 1000,
    log,
    stateOps,
    events: new EventEmitter(),
    push(cmd, { ack } = {}) {
      const full = { v: 1, id: `c-${++seq}`, ...cmd, seq, session: 'sess1' }
      h.stateOps.track(full, { ack, now: Date.now() })
      return full
    },
  }
  return h
}

const reads = () => fake.log.filter((e) => e.endpoint === '/query/sgnodes/all').length
const publish = (layers) => fake.setAgentText(JSON.stringify({ v: 1, seq: 7, snapshot: { layers }, truncated: [] }))
const until = async (fn, ms = 6000) => {
  const t = Date.now()
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 15))
  }
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-state-reuse-'))
  fake = createFakeRoku({ scenario: 'healthy', ecpPort: 0, installerPort: 0, consolePort: 0, debugPort: 0 })
  const a = await fake.start()
  prevPort = process.env.ROKU_ECP_PORT
  process.env.ROKU_ECP_PORT = String(a.ecpPort)
  process.env.BRIGHTTEST_LEASE_DIR = dir
  process.env.BRIGHTTEST_CACHE = path.join(dir, 'devices.json')
  prevDebug = process.env.BRIGHTTEST_DEBUG
  process.env.BRIGHTTEST_DEBUG = '1'
  clock = 1000
  lines = []
  streams = []
  hub = makeHub()
  publish({ global: { user: { tier: 'free', nickname: 'Zed' } } })
  server = await studio.start({
    host: '127.0.0.1',
    password: 'rokudev-test',
    port: 0,
    rootDir: dir,
    treeClock: () => clock,
    treeSeam: (x) => (seam = x),
    net: { proxy: {}, hub, events: hub.events, log: hub.log, redactPaths: ['global.user.nickname'] },
    leaseOpts: { acquireOpts: { dir, timers: false, identity: {} }, tickMs: 20, log: (m) => lines.push(String(m)) },
  })
  port = server.address().port
  await req('POST', '/api/lease', { action: 'acquire' }) // take the lease now, then let its settle window pass
  clock += SETTLE_WINDOW_MS
})
afterEach(async () => {
  for (const s of streams) s.destroy()
  server.close()
  await fake.stop()
  if (prevPort === undefined) delete process.env.ROKU_ECP_PORT
  else process.env.ROKU_ECP_PORT = prevPort
  if (prevDebug === undefined) delete process.env.BRIGHTTEST_DEBUG
  else process.env.BRIGHTTEST_DEBUG = prevDebug
  delete process.env.BRIGHTTEST_LEASE_DIR
  delete process.env.BRIGHTTEST_CACHE
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('GET /api/state tree reuse', () => {
  it('answers from the tree a just-finished /api/tree read produced', async () => {
    expect((await req('GET', '/api/tree')).status).toBe(200)
    const n = reads()
    clock += 200
    const r = await req('GET', '/api/state')
    expect(reads()).toBe(n)
    expect(r.json.treeAgeMs).toBe(200)
    expect(r.json.layers.global.state.user.tier).toBe('free')
    expect(lines.some((l) => /state tree reused age=200ms/.test(l))).toBe(true)
  })
  it('two state reads inside the window cost one tree read', async () => {
    const a = await req('GET', '/api/state')
    expect(reads()).toBe(1)
    expect(a.json.treeAgeMs).toBe(0)
    clock += 100
    const b = await req('GET', '/api/state')
    expect(reads()).toBe(1)
    expect(b.json.treeAgeMs).toBe(100)
    expect(lines.filter((l) => /state tree read/.test(l))).toHaveLength(1)
  })
  it('a Studio write between two reads forces a second read', async () => {
    await req('GET', '/api/state')
    const w = await req('POST', '/api/state/cmd', { layer: 'global', path: 'user.tier', value: 'premium' })
    expect(w.status).toBe(202)
    await req('GET', '/api/state')
    expect(reads()).toBe(2)
  })
  it('a hub event between two reads forces a second read', async () => {
    await req('GET', '/api/state')
    hub.log.push({ kind: 'cmd.ack', data: {} })
    await req('GET', '/api/state')
    expect(reads()).toBe(2)
  })
  it('?fresh=1 always reads, and its read is then reused', async () => {
    await req('GET', '/api/state')
    await req('GET', '/api/state?fresh=1')
    expect(reads()).toBe(2)
    await req('GET', '/api/state')
    expect(reads()).toBe(2)
  })
  it('reads again once the tree is older than one second', async () => {
    await req('GET', '/api/state')
    clock += 1000
    await req('GET', '/api/state')
    expect(reads()).toBe(1)
    clock += 1
    const r = await req('GET', '/api/state')
    expect(reads()).toBe(2)
    expect(r.json.treeAgeMs).toBe(0)
  })
  it('a failed tree read records nothing, and a stale-served /api/tree answer does not make state reuse', async () => {
    const busy = () => Promise.reject(Object.assign(new Error('busy'), { code: 'RPC_TIMEOUT' }))
    const spy = vi.spyOn(sg, 'fetchTree').mockImplementation(busy)
    try {
      expect((await req('GET', '/api/tree')).status).toBe(503)
    } finally {
      spy.mockRestore()
    }
    let n = reads()
    await req('GET', '/api/state')
    expect(reads()).toBe(n + 1) // nothing was recorded by the failure
    // A good tree, then the render thread is busy: the stale answer is served but is not a new read.
    clock += 1500
    expect((await req('GET', '/api/tree')).status).toBe(200)
    clock += 1500
    const spy2 = vi.spyOn(sg, 'fetchTree').mockImplementation(busy)
    try {
      expect((await req('GET', '/api/tree')).json.stale).toBe(true)
    } finally {
      spy2.mockRestore()
    }
    n = reads()
    const r = await req('GET', '/api/state')
    expect(reads()).toBe(n + 1)
    expect(r.json.treeAgeMs).toBe(0)
  })
  it('does not reuse while a run is in flight', async () => {
    fs.mkdirSync(path.join(dir, 'flows'), { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'flows', 'slow.e2e.yaml'),
      'appId: dev\nsteps:\n  - wait: 10\n  - waitFor: { text: "never shown anywhere", timeout: 30 }\n',
    )
    const run = http.get({ host: '127.0.0.1', port, path: '/api/run?file=slow.e2e.yaml' })
    streams.push(run)
    let started = false
    run.on('response', (res) => {
      res.on('data', (c) => {
        if (String(c).includes('"type":"start"')) started = true
      })
    })
    await until(() => started)
    lines.length = 0
    await req('GET', '/api/state')
    await req('GET', '/api/state')
    expect(lines.filter((l) => /state tree reused/.test(l))).toHaveLength(0)
    expect(lines.filter((l) => /state tree read/.test(l))).toHaveLength(2)
  })
  it('?id= makes no tree read, and ?raw=1 on a reused tree still masks per request', async () => {
    await req('POST', '/api/state/snapshots', { action: 'save', name: 'before' })
    clock += SETTLE_WINDOW_MS
    const n = reads()
    expect((await req('GET', '/api/state?id=c-1')).status).toBe(200)
    expect(reads()).toBe(n)
    const masked = await req('GET', '/api/state')
    const raw = await req('GET', '/api/state?raw=1')
    expect(reads()).toBe(n + 1)
    expect(masked.json.layers.global.state.user.nickname).toBe('<redacted:nickname>')
    expect(raw.json.layers.global.state.user.nickname).toBe('Zed')
  })
})

describe('GET /api/state tree reuse: settle window after a write', () => {
  it('reads every poll inside the window, then reuse resumes', async () => {
    const w = await req('POST', '/api/keypress', { key: 'Down' })
    expect(w.status).toBeLessThan(300)
    const n = reads()
    await req('GET', '/api/state')
    clock += 400
    await req('GET', '/api/state')
    clock += 400
    await req('GET', '/api/state')
    expect(reads()).toBe(n + 3)
    clock += SETTLE_WINDOW_MS // past the window since the write
    const a = await req('GET', '/api/state')
    expect(reads()).toBe(n + 4)
    expect(a.json.treeAgeMs).toBe(0)
    clock += 100
    const b = await req('GET', '/api/state')
    expect(reads()).toBe(n + 4)
    expect(b.json.treeAgeMs).toBe(100)
  })
  it('a second write extends the window', async () => {
    await req('POST', '/api/keypress', { key: 'Down' })
    clock += 1000
    await req('POST', '/api/keypress', { key: 'Down' })
    clock += 1000 // 2000 ms after the first write, 1000 after the second
    const n = reads()
    await req('GET', '/api/state')
    await req('GET', '/api/state')
    expect(reads()).toBe(n + 2)
  })
})

describe('GET /api/state tree reuse: overlapping work', () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  it('a write that is in flight, or that ended, is never answered from an earlier tree', async () => {
    await req('GET', '/api/state')
    fake.setFault({ path: '/keypress/*', mode: 'slow', ms: 400 })
    const key = req('POST', '/api/keypress', { key: 'Down' })
    await sleep(120)
    await req('GET', '/api/state') // during the write: reads
    expect(reads()).toBe(2)
    await key
    await req('GET', '/api/state') // after it: reads again (the read above began during the write)
    expect(reads()).toBe(3)
  })
  it('a read in flight when a write lands is not reused afterwards', async () => {
    fake.setFault({ path: '/query/sgnodes/*', mode: 'slow', ms: 400 })
    const first = req('GET', '/api/state')
    await sleep(120)
    await req('POST', '/api/state/cmd', { layer: 'global', path: 'user.tier', value: 'premium' })
    await first
    fake.setFault(null)
    const n = reads()
    await req('GET', '/api/state')
    expect(reads()).toBe(n + 1)
  })
  it('a lease release and re-acquire is followed by a read', async () => {
    await req('GET', '/api/state')
    await req('POST', '/api/lease', { action: 'release' })
    await req('POST', '/api/lease', { action: 'acquire' })
    await req('GET', '/api/state')
    expect(reads()).toBe(2)
  })
  it('a read that finishes after a run ended is not reused', async () => {
    fs.mkdirSync(path.join(dir, 'flows'), { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'flows', 'slow.e2e.yaml'),
      'appId: dev\nsteps:\n  - wait: 10\n  - waitFor: { text: "never shown anywhere", timeout: 30 }\n',
    )
    let runId = null
    const run = http.get({ host: '127.0.0.1', port, path: '/api/run?file=slow.e2e.yaml' })
    streams.push(run)
    const ended = new Promise((resolve) => {
      run.on('response', (res) => {
        res.on('data', (c) => {
          const m = /"type":"start"[^}]*"runId":(\d+)|"runId":(\d+)[^}]*"type":"start"/.exec(String(c))
          if (m && runId == null) runId = Number(m[1] || m[2])
        })
        res.on('end', resolve)
      })
    })
    await until(() => runId != null)
    fake.setFault({ path: '/query/sgnodes/*', mode: 'slow', ms: 600 })
    const during = req('GET', '/api/state')
    await sleep(100)
    await req('POST', '/api/run/stop', { runId })
    await ended
    await during
    fake.setFault(null)
    const n = reads()
    await req('GET', '/api/state')
    expect(reads()).toBe(n + 1)
  })
  it('a lease acquire that is not an HTTP write is followed by a read', async () => {
    await req('GET', '/api/state')
    const g = seam.writeGen()
    seam.gotLease({ key: 'test', reentrant: true }, 'test')
    expect(seam.writeGen()).toBeGreaterThan(g)
    await req('GET', '/api/state')
    expect(reads()).toBe(2)
  })
  it('a run that starts and ends on its own bumps the write counter and drops a read it overlapped', async () => {
    const g0 = seam.writeGen()
    const ctl = { id: 1, ac: new AbortController() }
    seam.setActiveRun(ctl)
    const g1 = seam.writeGen()
    expect(g1).toBeGreaterThan(g0)
    seam.setActiveRun(null)
    expect(seam.writeGen()).toBeGreaterThan(g1)
    fake.setFault({ path: '/query/sgnodes/*', mode: 'slow', ms: 400 })
    const first = req('GET', '/api/state')
    await sleep(120)
    seam.setActiveRun(ctl)
    seam.setActiveRun(null) // the run ended by itself while the read was in flight: no HTTP write happened
    await first
    fake.setFault(null)
    const n = reads()
    await req('GET', '/api/state')
    expect(reads()).toBe(n + 1)
  })
  it('never reuses a large tree the mirror was handed from the shared cache', async () => {
    fake.config.tree = 'large-6k'
    await req('GET', '/api/state') // a real read of a large tree (the State lane)
    await req('POST', '/api/keypress', { key: 'Down' }) // a write: the app has moved on
    await req('GET', '/api/tree') // within two seconds: the mirror is served the first tree, unflagged
    const r = await req('GET', '/api/state')
    expect(reads()).toBe(2)
    expect(r.json.treeAgeMs).toBe(0)
  })
  it('?fresh=1 does not join a read that began before the request arrived', async () => {
    fake.setFault({ path: '/query/sgnodes/*', mode: 'slow', ms: 500 })
    clock = 1000
    const first = req('GET', '/api/state')
    await sleep(120)
    clock = 1200
    const fresh = req('GET', '/api/state?fresh=1')
    await Promise.all([first, fresh])
    expect(reads()).toBe(2)
  })
})

describe('GET /api/state on the simulator', () => {
  it('has treeAgeMs null', async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-state-reuse-sim-'))
    const log = createEventLog({ sessionId: 's1' })
    const stateOps = createStateOps({ session: 's1' })
    let seq = 0
    const h = {
      sessionId: 's1',
      hellos: 1,
      lastHelloAt: 1,
      log,
      stateOps,
      events: log,
      push(cmd, { ack } = {}) {
        const full = { v: 1, ...cmd, id: `sr-${++seq}`, seq, session: 's1' }
        stateOps.track(full, { ack, now: Date.now() })
        setTimeout(() => {
          stateOps.onAck({ id: full.id, seq, phase: 'received', session: 's1' })
          stateOps.onAck({
            id: full.id,
            seq,
            phase: 'applied',
            session: 's1',
            result: { layers: { global: { a: 1 } } },
          })
        }, 5)
        return full
      },
    }
    const sim = {
      net: { hub: h, proxy: null, redactPaths: [], events: h.events, log },
      info: () => ({ target: 'simulator', state: 'running' }),
      stop: () => {},
    }
    const srv = await studio.start({ port: 0, rootDir: d, simulator: true, simStart: async () => sim })
    try {
      const r = await new Promise((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port: srv.address().port, path: '/api/state' }, (res) => {
            let b = ''
            res.on('data', (c) => (b += c))
            res.on('end', () => resolve(JSON.parse(b)))
          })
          .on('error', reject)
      })
      expect(r.layers.global.state.a).toBe(1)
      expect(r.treeAgeMs).toBeNull()
    } finally {
      srv.close()
      fs.rmSync(d, { recursive: true, force: true })
    }
  })
})
