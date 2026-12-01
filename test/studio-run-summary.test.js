import { describe, it, expect, beforeEach, afterEach } from 'vitest'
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
const nodes = Array.from({ length: 200 }, (_, i) => ({ id: `n${i}`, text: 'x', attrs: {} }))
const appState = { present: true, state: { n: 1 }, error: null }
const statuses = ['pass', 'fail', 'pass']

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-run-summary-'))
  runsDir = path.join(dir, '.brighttest', 'studio', 'runs')
  const d = path.join(runsDir, '1')
  fs.mkdirSync(d, { recursive: true })
  const steps = statuses.map((status, index) => ({
    index,
    op: 'press',
    status,
    detail: '',
    selector: null,
    scene: null,
    frame: false,
    nodesFile: true,
  }))
  fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ id: 1, flow: 'f1', startedAt: 1, ok: false, steps }))
  for (let i = 0; i < steps.length; i++)
    fs.writeFileSync(path.join(d, `${i}.nodes.json`), JSON.stringify({ nodes, appState }))
  process.env.BRIGHTTEST_LEASE_DIR = dir
  process.env.BRIGHTTEST_CACHE = path.join(dir, 'devices.json')
  server = await studio.start({
    host: '127.0.0.1',
    password: 'rokudev-test',
    port: 0,
    rootDir: dir,
    cfg: {},
    leaseOpts: { acquireOpts: { dir, timers: false, identity: {} }, tickMs: 20 },
  })
  port = server.address().port
})
afterEach(() => {
  if (server) server.close()
  server = null
  delete process.env.BRIGHTTEST_LEASE_DIR
  delete process.env.BRIGHTTEST_CACHE
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('studio run summary', () => {
  it('serves the step list without nodes or app state and far smaller than the full steps', async () => {
    const r = await get('/api/runs/1')
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ id: 1, flow: 'f1', startedAt: 1, ok: false })
    expect(r.json.steps.map((s) => s.status)).toEqual(statuses)
    for (const s of r.json.steps) {
      expect('nodes' in s).toBe(false)
      expect('appState' in s).toBe(false)
      expect('nodesFile' in s).toBe(false)
    }
    const full = (await Promise.all(statuses.map((_, i) => get(`/api/runs/1?step=${i}`)))).reduce(
      (n, x) => n + x.text.length,
      0,
    )
    expect(r.text.length / full).toBeLessThan(0.2)
  })

  it('still serves one step with its nodes on ?step=N', async () => {
    const r = await get('/api/runs/1?step=1')
    expect(r.status).toBe(200)
    expect(r.json.index).toBe(1)
    expect(r.json.nodes).toHaveLength(200)
    expect(r.json.appState).toBeTruthy()
  })

  it('keeps 404 for an out-of-range or non-numeric step', async () => {
    expect((await get('/api/runs/1?step=9')).status).toBe(404)
    expect((await get('/api/runs/1?step=abc')).status).toBe(404)
  })
})
