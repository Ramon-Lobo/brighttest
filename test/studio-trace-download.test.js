import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'

const require = createRequire(import.meta.url)
process.env.BRIGHTTEST_CACHE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-trd-cache-')), 'devices.json')
const studio = require('../lib/studio/server.js')

describe('trace download', () => {
  let server, port, root, prof
  const get = (p) =>
    new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: p, timeout: 5000 }, (res) => {
          const bufs = []
          res.on('data', (c) => bufs.push(c))
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(bufs) }))
        })
        .on('error', reject)
    })
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-trd-root-'))
    prof = path.join(root, '.brighttest', 'studio', 'profiling')
    fs.mkdirSync(prof, { recursive: true })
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
    await new Promise((r) => server.close(r))
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('missing file: 404 JSON error and the server keeps answering', async () => {
    const r = await get('/api/perf/perfetto/download?file=nope.perfetto-trace')
    expect(r.status).toBe(404)
    expect(JSON.parse(r.body.toString()).error).toMatch(/not found/)
    fs.writeFileSync(path.join(prof, 'ok.perfetto-trace'), 'z')
    expect((await get('/api/perf/perfetto/download?file=ok.perfetto-trace')).status).toBe(200)
  })
  it('existing file with no device: 200 and the exact bytes', async () => {
    const bytes = Buffer.from([0, 1, 2, 250, 255])
    fs.writeFileSync(path.join(prof, 'a.perfetto-trace'), bytes)
    const r = await get('/api/perf/perfetto/download?file=a.perfetto-trace')
    expect(r.status).toBe(200)
    expect(r.body.equals(bytes)).toBe(true)
  })
  it('traversal name: 400', async () => {
    expect((await get('/api/perf/perfetto/download?file=..%2Fx.perfetto-trace')).status).toBe(400)
  })
})

describe('serveTraceDownload unit', () => {
  const { serveTraceDownload } = studio._test
  let dir
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-trd-u-'))
    fs.writeFileSync(path.join(dir, 'a.perfetto-trace'), 'abc')
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))
  const fakeRes = () => {
    const calls = []
    const res = new EventEmitter()
    Object.assign(res, {
      headersSent: false,
      calls,
      writeHead(c) {
        calls.push(['head', c])
        this.headersSent = true
      },
      end(b) {
        calls.push(['end', b])
      },
      destroy() {
        calls.push(['destroy'])
      },
      write() {
        return true
      },
    })
    return res
  }
  it('stream error mid-read ends the response without throwing', () => {
    const res = fakeRes()
    const rs = new Readable({ read() {} })
    serveTraceDownload(res, dir, 'a.perfetto-trace', () => rs)
    rs.emit('error', new Error('boom'))
    expect(res.calls.some((c) => c[0] === 'destroy' || c[0] === 'end')).toBe(true)
  })
  it('stat failure never sends a 200 header', () => {
    const res = fakeRes()
    const orig = fs.statSync
    fs.statSync = () => {
      throw Object.assign(new Error('x'), { code: 'EIO' })
    }
    try {
      serveTraceDownload(res, dir, 'a.perfetto-trace', () => {
        throw new Error('should not open')
      })
    } finally {
      fs.statSync = orig
    }
    expect(res.calls[0]).toEqual(['head', 404])
    expect(res.calls.some((c) => c[0] === 'head' && c[1] === 200)).toBe(false)
  })
})
