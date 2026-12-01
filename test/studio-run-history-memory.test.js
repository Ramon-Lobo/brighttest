import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRequire } from 'node:module'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const studio = require('../lib/studio/server.js')

let dir, server, port, runsDir
const get = (p) =>
  new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: p }, (res) => {
        let b = ''
        res.on('data', (c) => (b += c))
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            text: b,
            json: (() => {
              try {
                return JSON.parse(b)
              } catch {
                return null
              }
            })(),
          }),
        )
      })
      .on('error', reject)
  })
const bigNodes = (n) =>
  Array.from({ length: n }, (_, i) => ({ id: `n${i}`, text: i === 0 ? 'SECRETVAL' : 'x', attrs: {} }))
const writeRun = (id, nodesInMeta, nodeCount = 50) => {
  const d = path.join(runsDir, String(id))
  fs.mkdirSync(d, { recursive: true })
  const nodes = bigNodes(nodeCount)
  const appState = { present: true, state: { token: 'SECRETVAL', n: 1 }, error: null }
  const steps = [0, 1].map((index) => ({
    index,
    op: 'press',
    status: 'pass',
    detail: '',
    selector: null,
    scene: null,
    frame: false,
    ...(nodesInMeta ? { nodes, appState } : { nodesFile: true }),
  }))
  fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ id, flow: `f${id}`, startedAt: 1, ok: true, steps }))
  if (!nodesInMeta)
    for (const i of [0, 1]) fs.writeFileSync(path.join(d, `${i}.nodes.json`), JSON.stringify({ nodes, appState }))
}
const boot = async (cfg = {}) => {
  server = await studio.start({
    host: '127.0.0.1',
    password: 'rokudev-test',
    port: 0,
    rootDir: dir,
    cfg,
    leaseOpts: { acquireOpts: { dir, timers: false, identity: {} }, tickMs: 20 },
  })
  port = server.address().port
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-run-history-'))
  runsDir = path.join(dir, '.brighttest', 'studio', 'runs')
  fs.mkdirSync(runsDir, { recursive: true })
  process.env.BRIGHTTEST_LEASE_DIR = dir
  process.env.BRIGHTTEST_CACHE = path.join(dir, 'devices.json')
})
afterEach(() => {
  vi.restoreAllMocks()
  if (server) server.close()
  server = null
  delete process.env.BRIGHTTEST_LEASE_DIR
  delete process.env.BRIGHTTEST_CACHE
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('studio run history memory', () => {
  it('startup opens only each meta.json, never a step file, whatever the node count', async () => {
    writeRun(1, false, 5)
    writeRun(2, false, 5000)
    const spy = vi.spyOn(fs, 'readFileSync')
    await boot()
    const runFiles = spy.mock.calls.map((c) => String(c[0])).filter((f) => f.startsWith(runsDir))
    expect(runFiles.sort()).toEqual([path.join(runsDir, '1', 'meta.json'), path.join(runsDir, '2', 'meta.json')])
    const list = await get('/api/runs')
    expect(list.json.map((r) => r.total)).toEqual([2, 2])
  })

  it('opens only the newest runs at startup and keeps older ids reserved', async () => {
    for (let i = 1; i <= 25; i++) writeRun(i, false, 2)
    const spy = vi.spyOn(fs, 'readFileSync')
    await boot()
    const opened = spy.mock.calls.map((c) => String(c[0])).filter((f) => f.startsWith(runsDir))
    expect(opened).toHaveLength(20)
    expect(opened).not.toContain(path.join(runsDir, '5', 'meta.json'))
    const list = await get('/api/runs')
    expect(list.json).toHaveLength(20)
  })

  it('serves one step masked with the redact paths in force at request time', async () => {
    writeRun(1, false)
    const cfg = { instrument: { state: { redact: { paths: [] } } } }
    await boot(cfg)
    const before = await get('/api/runs/1?step=1')
    expect(before.status).toBe(200)
    expect(before.json.index).toBe(1)
    expect(before.json.appState.state.token).toBe('<redacted:token>') // key-name rule always applies
    expect(before.json.appState.state.n).toBe(1)
    expect(before.json.nodesFile).toBeUndefined()
    cfg.instrument.state.redact.paths = ['n']
    const after = await get('/api/runs/1?step=1')
    expect(after.json.appState.state.n).toBe('<redacted:n>')
    expect((await get('/api/runs/1?step=9')).status).toBe(404)
    const whole = await get('/api/runs/1')
    expect(whole.json.steps).toHaveLength(2)
    expect(whole.json.steps[0].nodes).toBeUndefined()
    expect((await get('/api/runs/1?step=0')).json.nodes).toHaveLength(50)
  })

  it('still lists and serves a run stored with nodes inside meta.json, and does not rewrite it', async () => {
    writeRun(3, true)
    const file = path.join(runsDir, '3', 'meta.json')
    const raw = fs.readFileSync(file, 'utf8')
    await boot()
    expect((await get('/api/runs')).json[0].total).toBe(2)
    const one = await get('/api/runs/3?step=0')
    expect(one.status).toBe(200)
    expect(one.json.nodes).toHaveLength(50)
    expect(one.json.appState.state.token).toBe('<redacted:token>')
    expect(fs.readFileSync(file, 'utf8')).toBe(raw)
  })

  it('leaves the previous meta.json readable when a write stopped before the rename', async () => {
    writeRun(4, false)
    fs.writeFileSync(path.join(runsDir, '4', 'meta.json.tmp'), '{"id":4,"flow":"trunc')
    await boot()
    const list = await get('/api/runs')
    expect(list.json).toHaveLength(1)
    expect(list.json[0].flow).toBe('f4')
  })
})
