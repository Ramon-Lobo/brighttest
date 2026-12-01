import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
process.env.BRIGHTTEST_CACHE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-prt-cache-')), 'devices.json')
const studio = require('../lib/studio/server.js')

// The profiling routes keep their methods, statuses, headers and bare {error} bodies.
describe('perf routes', () => {
  let server, port, root
  const call = (method, p, body) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: p,
          method,
          timeout: 5000,
          headers: body ? { 'content-type': 'application/json' } : {},
        },
        (res) => {
          const bufs = []
          res.on('data', (c) => bufs.push(c))
          res.on('end', () =>
            resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(bufs).toString() }),
          )
        },
      )
      req.on('error', reject)
      req.end(body ? JSON.stringify(body) : undefined)
    })
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-prt-root-'))
    server = await studio.start({
      host: '127.0.0.1',
      password: 'rokudev-test',
      port: 0,
      rootDir: root,
      leaseOpts: {
        acquireOpts: { dir: path.join(root, 'lease'), timers: false, identity: {}, foregroundCheck: false },
      },
    })
    port = server.address().port
  })
  afterEach(async () => {
    await call('POST', '/api/perf/stop', {}).catch(() => {})
    await new Promise((r) => server.close(r))
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('export with no session answers 400 {error} for any method', async () => {
    for (const method of ['GET', 'POST']) {
      const r = await call(method, '/api/perf/export', method === 'POST' ? {} : undefined)
      expect(r.status).toBe(400)
      expect(JSON.parse(r.text)).toEqual({ error: 'no session to export' })
    }
  })
  it('session with none answers {exists:false}; marker with none answers 400', async () => {
    expect(JSON.parse((await call('GET', '/api/perf/session')).text)).toEqual({ exists: false })
    const m = await call('POST', '/api/perf/marker', { label: 'x' })
    expect(m.status).toBe(400)
    expect(JSON.parse(m.text)).toEqual({ error: 'no session' })
  })
  it('export after a session starts: attachment headers for csv and json', async () => {
    expect((await call('POST', '/api/perf/start', {})).status).toBe(200)
    const csv = await call('GET', '/api/perf/export?format=csv')
    expect(csv.status).toBe(200)
    expect(csv.headers['content-type']).toBe('text/csv')
    expect(csv.headers['content-disposition']).toMatch(/^attachment; filename="perf-.*\.csv"$/)
    expect(csv.headers['cache-control']).toBe('no-store')
    const json = await call('GET', '/api/perf/export')
    expect(json.headers['content-type']).toBe('application/json')
    expect(json.headers['content-disposition']).toMatch(/\.json"$/)
  })
  it('a wrong method on a POST-only route is not answered by the route', async () => {
    const r = await call('GET', '/api/perf/start')
    expect(r.headers['content-type'] || '').not.toMatch(/application\/json/)
  })
})
