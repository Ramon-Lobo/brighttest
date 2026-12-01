import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { readBody, readJson, BodyError } = require('../lib/http-body.js')
const studio = require('../lib/studio/server.js')
const { createFakeRoku } = require('./fixtures/fake-roku/server.js')

const servers = []
afterEach(async () => {
  while (servers.length) await new Promise((r) => servers.pop().close(r))
})

// A localhost server that hands each request to `handler(req, res, calls)`.
async function serve(handler) {
  const calls = { handler: 0, responses: 0 }
  const s = http.createServer((req, res) => {
    calls.handler++
    handler(req, res, calls)
  })
  servers.push(s)
  await new Promise((r) => s.listen(0, '127.0.0.1', r))
  return { port: s.address().port, calls }
}
function post(port, chunks, headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/', headers }, (res) => {
      let b = ''
      res.on('data', (c) => (b += c))
      res.on('end', () => resolve({ status: res.statusCode, text: b }))
    })
    r.on('error', reject)
    for (const c of [].concat(chunks)) r.write(c)
    r.end()
  })
}

describe('readBody', () => {
  it('joins chunks to the same bytes as one write', async () => {
    const whole = Buffer.from('héllo wörld, split across several writes')
    const seen = []
    const { port } = await serve(async (req, res) => {
      const g = await readBody(req, { max: 1024 })
      seen.push(g.buf)
      res.end('ok')
    })
    await post(port, [whole])
    await post(port, [whole.subarray(0, 2), whole.subarray(2, 9), whole.subarray(9)])
    expect(seen).toHaveLength(2)
    expect(seen[0].equals(whole)).toBe(true)
    expect(seen[1].equals(whole)).toBe(true)
  })

  it('reports over: true past the cap and the 413 still reaches the client', async () => {
    const { port, calls } = await serve(async (req, res) => {
      const g = await readBody(req, { max: 8 })
      if (g.over) {
        res.writeHead(413)
        res.end()
        return
      }
      calls.accepted = true
      res.end('ok')
    })
    const r = await post(port, [Buffer.alloc(5, 1), Buffer.alloc(5, 1)])
    expect(r.status).toBe(413)
    expect(calls.accepted).toBeUndefined()
    expect((await post(port, Buffer.alloc(8, 1))).status).toBe(200) // exactly the cap is allowed
  })

  it('rejects with ABORTED when the client closes mid-body, and the handler writes no response', async () => {
    let outcome
    const done = new Promise((resolve) => {
      serve(async (req, res) => {
        try {
          await readBody(req, { max: 1024 })
          outcome = 'resolved'
          res.end('x')
        } catch (e) {
          outcome = e
        }
        resolve()
      }).then(({ port }) => {
        const s = net.connect(port, '127.0.0.1', () => {
          s.write('POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\npartial')
          setTimeout(() => s.destroy(), 20)
        })
      })
    })
    await done
    expect(outcome).toBeInstanceOf(BodyError)
    expect(outcome.code).toBe('ABORTED')
  })
})

describe('readJson', () => {
  it('parses an object, treats an empty body as {}, and maps failures to a status', async () => {
    const results = []
    const { port } = await serve(async (req, res) => {
      try {
        results.push(await readJson(req, { max: 64 }))
      } catch (e) {
        results.push(`${e.status}:${e.code}`)
      }
      res.end('ok')
    })
    await post(port, '{"a":1}')
    await post(port, '')
    await post(port, '{nope')
    await post(port, '[1]')
    await post(port, JSON.stringify({ pad: 'x'.repeat(100) }))
    expect(results).toEqual([{ a: 1 }, {}, '400:BAD_JSON', '400:BAD_JSON', '413:TOO_LARGE'])
  })
})

describe('studio /api/keypress body handling', () => {
  it('answers 400 for malformed JSON and 413 for an over-cap body, without pressing a key', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-http-body-'))
    const fake = createFakeRoku({ scenario: 'healthy', ecpPort: 0, installerPort: 0, consolePort: 0, debugPort: 0 })
    const a = await fake.start()
    const prev = {
      ecp: process.env.ROKU_ECP_PORT,
      lease: process.env.BRIGHTTEST_LEASE_DIR,
      cache: process.env.BRIGHTTEST_CACHE,
    }
    process.env.ROKU_ECP_PORT = String(a.ecpPort)
    process.env.BRIGHTTEST_LEASE_DIR = dir
    process.env.BRIGHTTEST_CACHE = path.join(dir, 'devices.json')
    const server = await studio.start({
      host: '127.0.0.1',
      password: 'rokudev-test',
      port: 0,
      rootDir: dir,
      leaseOpts: { acquireOpts: { dir, timers: false, identity: {} }, tickMs: 20 },
    })
    try {
      const port = server.address().port
      const h = { 'Content-Type': 'application/json' }
      const url = (body) =>
        new Promise((resolve, reject) => {
          const r = http.request(
            { host: '127.0.0.1', port, method: 'POST', path: '/api/keypress', headers: h },
            (res) => {
              let b = ''
              res.on('data', (c) => (b += c))
              res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b) }))
            },
          )
          r.on('error', reject)
          r.end(body)
        })
      const r400 = await url('{not json')
      expect(r400.status).toBe(400)
      expect(r400.json.code).toBe('BAD_JSON')
      const r413 = await url(JSON.stringify({ key: 'Home', pad: 'x'.repeat(1024 * 1024 + 10) }))
      expect(r413.status).toBe(413)
      expect(r413.json.code).toBe('TOO_LARGE')
    } finally {
      await new Promise((r) => server.close(r))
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
    }
  })
})
