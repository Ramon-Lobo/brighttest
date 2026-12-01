import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createRequire } from 'node:module'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const studio = require('../lib/studio/server.js')
const { createFakeRoku } = require('./fixtures/fake-roku/server.js')

// A tree poll must not wait behind a large .bsprof import: the import is parsed in a worker thread, so the
// poll answers while the parse is still running. Asserted by ordering only (no wall-clock thresholds).
const MIB = 1024 * 1024
const varint = (n) => {
  const out = []
  do {
    let b = n % 128
    n = Math.floor(n / 128)
    if (n > 0) b |= 0x80
    out.push(b)
  } while (n > 0)
  return out
}
const utf8z = (s) => [...Buffer.from(s, 'utf8'), 0]
const tag = (type, rest) => varint(rest * 8 + type)

// Valid profile (spec header, one function path) followed by a repeated incremental cpu entry up to `size` bytes.
function buildProfile(size) {
  const head = [...Buffer.from('bsprof\0\0', 'latin1'), ...varint(3), ...varint(1), ...varint(0)]
  const sizeAt = head.length
  head.push(0)
  const f32 = (v) => {
    const b = Buffer.alloc(4)
    b.writeFloatLE(v)
    return [...b]
  }
  head.push(...f32(1), ...f32(0.98), ...varint(0), ...varint(0), ...varint(1754323200000))
  for (const s of ['Sample', 'sup', '1.0.0', 'Roku', 'Ultra', '15.0.0']) head.push(...utf8z(s))
  head[sizeAt] = head.length
  const defs = [
    ...tag(0, 1),
    ...utf8z('main'),
    ...tag(0, 2),
    ...utf8z('pkg:/source/main.brs'),
    ...tag(0, 3),
    ...utf8z('Main'),
    ...tag(1, 1),
    ...varint(3),
    ...tag(2, 1),
    ...varint(0),
    ...varint(1),
    ...varint(2),
    ...varint(10),
    ...varint(1),
  ]
  const entry = [...tag(4, 1), ...varint(1), ...varint(1)]
  const fixed = head.length + defs.length + 1
  const count = Math.floor((size - fixed) / entry.length)
  const buf = Buffer.alloc(fixed + count * entry.length)
  Buffer.from(head).copy(buf, 0)
  Buffer.from(defs).copy(buf, head.length)
  const pattern = Buffer.from(entry)
  for (let i = 0; i < count; i++) pattern.copy(buf, head.length + defs.length + i * entry.length)
  return buf // trailing zero byte is the end marker
}

describe('studio tree poll during a large bsprof import', () => {
  let dir, fake, server, port, prev
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-bsprof-conc-'))
    fake = createFakeRoku({ scenario: 'healthy', ecpPort: 0, installerPort: 0, consolePort: 0, debugPort: 0 })
    const a = await fake.start()
    prev = {
      ecp: process.env.ROKU_ECP_PORT,
      lease: process.env.BRIGHTTEST_LEASE_DIR,
      cache: process.env.BRIGHTTEST_CACHE,
    }
    process.env.ROKU_ECP_PORT = String(a.ecpPort)
    process.env.BRIGHTTEST_LEASE_DIR = dir
    process.env.BRIGHTTEST_CACHE = path.join(dir, 'devices.json')
    server = await studio.start({
      host: '127.0.0.1',
      password: 'rokudev-test',
      port: 0,
      rootDir: dir,
      leaseOpts: { acquireOpts: { dir, timers: false, identity: {} }, tickMs: 20 },
    })
    port = server.address().port
  })
  afterAll(async () => {
    server.close()
    await fake.stop()
    for (const [k, v] of [
      ['ROKU_ECP_PORT', prev.ecp],
      ['BRIGHTTEST_LEASE_DIR', prev.lease],
      ['BRIGHTTEST_CACHE', prev.cache],
    ]) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('answers the tree poll before a 63 MiB import response completes', async () => {
    const body = buildProfile(63 * MIB)
    expect(body.length).toBeLessThanOrEqual(64 * MIB)
    const t0 = Date.now()
    let importAt = 0
    let uploaded
    const uploadDone = new Promise((r) => {
      uploaded = r
    })
    const imp = new Promise((resolve, reject) => {
      const r = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/api/perf/bsprof',
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length },
        },
        (res) => {
          let b = ''
          res.on('data', (c) => (b += c))
          res.on('end', () => {
            importAt = Date.now() - t0
            resolve({ status: res.statusCode, body: b })
          })
        },
      )
      r.on('error', reject)
      r.on('finish', uploaded)
      r.end(body)
    })
    await uploadDone // request fully sent: the server is now reading/parsing it
    const p0 = Date.now()
    const poll = await new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: '/api/tree' }, (res) => {
          res.resume()
          res.on('end', () => resolve({ status: res.statusCode, at: Date.now() - t0, took: Date.now() - p0 }))
        })
        .on('error', reject)
    })
    const pollFinishedFirst = importAt === 0
    const done = await imp
    console.log(
      `bsprof import ${importAt}ms (status ${done.status}), tree poll ${poll.took}ms (status ${poll.status}), poll first: ${pollFinishedFirst}`,
    )
    expect(poll.status).toBe(200)
    expect(pollFinishedFirst).toBe(true)
    expect(done.status).toBe(200)
  }, 120000)
})
