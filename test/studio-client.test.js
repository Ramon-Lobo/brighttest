import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'

const require = createRequire(import.meta.url)
const client = require('../lib/studio-client.js')

// A stub Studio on 127.0.0.1:0 that records every request it gets.
function stub(handler) {
  const seen = []
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers })
    handler(req, res)
  })
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        seen,
        port: server.address().port,
        base: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))),
      }),
    ),
  )
}
const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}
const lease = (over = {}) => ({
  host: '192.0.2.10',
  pool: false,
  poolState: null,
  holding: true,
  yielded: false,
  ...over,
})

let open = []
const start = async (h) => {
  const s = await stub(h)
  open.push(s)
  return s
}
afterEach(async () => {
  await Promise.all(open.map((s) => s.close()))
  open = []
})

describe('parseStudioUrl', () => {
  it('accepts loopback http with a port', () => {
    expect(client.parseStudioUrl('http://127.0.0.1:8700')).toEqual({ base: 'http://127.0.0.1:8700', port: 8700 })
    expect(client.parseStudioUrl('http://localhost:8701/').base).toBe('http://127.0.0.1:8701')
    expect(client.parseStudioUrl('HTTP://LOCALHOST:8702').port).toBe(8702)
    expect(client.parseStudioUrl('http://[::1]:8703').base).toBe('http://[::1]:8703')
  })
  it.each([
    'https://127.0.0.1:8700',
    'http://192.168.0.5:8700',
    'http://127.0.0.1',
    'http://127.0.0.1:0',
    'http://127.0.0.1:99999',
    'http://user:pw@127.0.0.1:8700',
    'http://127.0.0.1:8700/api',
    'http://127.0.0.1:8700/?a=1',
    'http://127.0.0.1:8700#x',
    'http://127.0.0.1.evil.test:8700',
    'http://localhost.evil.test:8700',
    'ftp://127.0.0.1:8700',
    '',
    undefined,
  ])('refuses %s', (u) => {
    expect(() => client.parseStudioUrl(u)).toThrow(expect.objectContaining({ code: 'USAGE' }))
  })
})

describe('getJson', () => {
  it('sends one GET with only the allowed headers and returns the body', async () => {
    const s = await start((req, res) => json(res, 200, { ok: 1 }))
    expect(await client.getJson(s.base, '/api/state?fresh=1')).toEqual({ ok: 1 })
    expect(s.seen).toHaveLength(1)
    const r = s.seen[0]
    expect(r.method).toBe('GET')
    expect(r.url).toBe('/api/state?fresh=1')
    for (const h of ['origin', 'sec-fetch-site', 'cookie', 'authorization', 'content-type', 'content-length'])
      expect(r.headers[h]).toBeUndefined()
    expect(r.headers.accept).toBe('application/json')
    expect(r.headers['user-agent']).toMatch(/^brighttest-cli\/\d/)
    expect(r.url).not.toMatch(/raw=/)
    expect(r.headers.host).toBe(`127.0.0.1:${s.port}`)
  })
  it('exports no verb but GET', () => {
    expect(Object.keys(client).sort()).toEqual(['PROBE_PORTS', 'findStudio', 'getJson', 'parseStudioUrl'])
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'studio-client.js'), 'utf8')
    expect(src).not.toMatch(/method:|\.request\(|POST|PUT|DELETE|PATCH|setHeader/)
  })
  it('maps 423 to DEVICE_BUSY, 503 NO_HUB to STUDIO_NO_HUB, other statuses and non JSON to STUDIO_UNREACHABLE', async () => {
    const s = await start((req, res) => {
      if (req.url === '/busy') return json(res, 423, { error: 'Device in use by x', code: 'LOCKED' })
      if (req.url === '/nohub') return json(res, 503, { error: 'no hub here', code: 'NO_HUB' })
      if (req.url === '/other503') return json(res, 503, { error: 'x', code: 'OTHER' })
      if (req.url === '/text') return res.end('hello')
      if (req.url === '/500') return json(res, 500, { error: 'boom' })
      json(res, 200, [1])
    })
    await expect(client.getJson(s.base, '/busy')).rejects.toMatchObject({
      code: 'DEVICE_BUSY',
      message: 'Device in use by x',
    })
    await expect(client.getJson(s.base, '/nohub')).rejects.toMatchObject({
      code: 'STUDIO_NO_HUB',
      message: 'no hub here',
    })
    await expect(client.getJson(s.base, '/other503')).rejects.toMatchObject({ code: 'STUDIO_UNREACHABLE' })
    await expect(client.getJson(s.base, '/text')).rejects.toMatchObject({ code: 'STUDIO_UNREACHABLE' })
    await expect(client.getJson(s.base, '/500')).rejects.toMatchObject({ code: 'STUDIO_UNREACHABLE' })
  })
  it('connection refused is STUDIO_UNREACHABLE', async () => {
    const s = await stub((q, r) => r.end())
    await s.close()
    await expect(client.getJson(s.base, '/x')).rejects.toMatchObject({ code: 'STUDIO_UNREACHABLE' })
  })
  it('a Studio that never answers times out', async () => {
    const s = await start(() => {})
    const t = Date.now()
    await expect(client.getJson(s.base, '/x', { timeoutMs: 150 })).rejects.toMatchObject({
      code: 'STUDIO_UNREACHABLE',
      message: expect.stringMatching(/did not answer/),
    })
    expect(Date.now() - t).toBeLessThan(2000)
  })
})

describe('getJson limits', () => {
  it('refuses a body over the 16 MB cap', async () => {
    const s = await start((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('"' + 'x'.repeat(17 * 1024 * 1024) + '"')
    })
    await expect(client.getJson(s.base, '/big', { timeoutMs: 20000 })).rejects.toMatchObject({
      code: 'STUDIO_UNREACHABLE',
      message: expect.stringMatching(/sent more than 16 MB/),
    })
  })
  it('cuts off a Studio that trickles bytes at the total timeout', async () => {
    let timer
    const s = await start((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.write('[')
      timer = setInterval(() => res.write('1,'), 30)
    })
    const t = Date.now()
    await expect(client.getJson(s.base, '/slow', { timeoutMs: 400 })).rejects.toMatchObject({
      code: 'STUDIO_UNREACHABLE',
      message: expect.stringMatching(/did not answer/),
    })
    clearInterval(timer)
    expect(Date.now() - t).toBeLessThan(2000)
  })
  it('gives up on a connection that is never accepted at the connect timeout, not the total one', async () => {
    const t = Date.now()
    await expect(
      client.getJson('http://10.255.255.1:81', '/x', { timeoutMs: 5000, connectMs: 150 }),
    ).rejects.toMatchObject({ code: 'STUDIO_UNREACHABLE' })
    expect(Date.now() - t).toBeLessThan(2500)
  })
  it('does not follow a redirect', async () => {
    const other = await start((req, res) => json(res, 200, lease()))
    const s = await start((req, res) => {
      res.writeHead(302, { Location: `${other.base}/api/lease` })
      res.end()
    })
    await expect(client.getJson(s.base, '/api/lease')).rejects.toMatchObject({
      code: 'STUDIO_UNREACHABLE',
      message: expect.stringMatching(/answered 302/),
    })
    expect(other.seen).toHaveLength(0)
  })
  it('the confirmation of a Studio that never answers ends at about 2 s, not the 15 s read timeout', async () => {
    const s = await start(() => {})
    const t = Date.now()
    await expect(client.findStudio({ url: s.base })).rejects.toMatchObject({ code: 'STUDIO_NOT_FOUND' })
    const ms = Date.now() - t
    expect(ms).toBeGreaterThan(1500)
    expect(ms).toBeLessThan(5000)
  })
})

describe('findStudio', () => {
  let held
  const fakeLease = (rec) => ({
    normalizeKey: async () => 'k_addr',
    defaultDir: () => '/nowhere',
    status: ({ key }) => {
      held = (held || []).concat(key)
      if (rec instanceof Error) throw rec
      return [rec && key === (rec.key || 'k_addr') ? rec.s : { holder: null, stale: false }]
    },
  })
  const holder = (purpose, extra = {}) => ({
    s: { holder: { holder: { agent: 'studio#1', purpose } }, stale: false, ...extra },
  })
  const deps = (rec, more = {}) => ({ lease: fakeLease(rec), recalledKey: () => null, ...more })
  beforeEach(() => {
    held = []
  })

  it('reads purpose "studio :<port>" from the lease record and confirms it', async () => {
    const s = await start((req, res) => json(res, 200, lease()))
    const r = await client.findStudio({ host: '192.0.2.10', deps: deps(holder(`studio :${s.port}`)) })
    expect(r).toMatchObject({ base: s.base, port: s.port, via: 'lease', host: '192.0.2.10' })
    expect(s.seen.map((x) => x.url)).toEqual(['/api/lease'])
  })
  it('also looks under the remembered identity key', async () => {
    const s = await start((req, res) => json(res, 200, lease()))
    const d = deps({ key: 'id-1', s: holder(`studio :${s.port}`).s }, { recalledKey: () => 'id-1' })
    expect((await client.findStudio({ host: '192.0.2.10', deps: d })).via).toBe('lease')
    expect(held).toEqual(['id-1'])
  })
  it('purpose "studio" without a port probes the ports in order', async () => {
    const wrong = await start((req, res) => json(res, 200, lease({ host: '192.0.2.99' })))
    const right = await start((req, res) => json(res, 200, lease()))
    const r = await client.findStudio({
      host: '192.0.2.10',
      deps: deps(holder('studio'), { probePorts: [1, wrong.port, right.port] }),
    })
    expect(r).toMatchObject({ base: right.base, via: 'probe' })
    expect(wrong.seen).toHaveLength(1)
  })
  it('a probe that finds nothing is STUDIO_NOT_FOUND', async () => {
    await expect(
      client.findStudio({ host: '192.0.2.10', deps: deps(holder('studio'), { probePorts: [1] }) }),
    ).rejects.toMatchObject({ code: 'STUDIO_NOT_FOUND' })
  })
  it('a non-Studio holder is DEVICE_BUSY and names the holder', async () => {
    await expect(
      client.findStudio({
        host: '192.0.2.10',
        deps: deps({ s: { holder: { holder: { agent: 'dev#2', purpose: 'with vitest' } }, stale: false } }),
      }),
    ).rejects.toMatchObject({
      code: 'DEVICE_BUSY',
      message: expect.stringMatching(/dev#2 \(with vitest\), not by a Studio/),
    })
  })
  it('a purpose that only starts with "studio" is not a Studio', async () => {
    await expect(client.findStudio({ host: '192.0.2.10', deps: deps(holder('studio-report')) })).rejects.toMatchObject({
      code: 'DEVICE_BUSY',
    })
  })
  it('no holder, and a stale holder, are STUDIO_NOT_FOUND', async () => {
    await expect(client.findStudio({ host: '192.0.2.10', deps: deps(null) })).rejects.toMatchObject({
      code: 'STUDIO_NOT_FOUND',
      message: expect.stringMatching(/device is free/),
    })
    await expect(
      client.findStudio({ host: '192.0.2.10', deps: deps(holder('studio :1', { stale: true })) }),
    ).rejects.toMatchObject({ code: 'STUDIO_NOT_FOUND' })
  })
  it.each(['studio :99999', 'studio :0', 'studio :00000'])(
    'a corrupt port in the lease purpose (%s) is STUDIO_NOT_FOUND, not a usage error',
    async (purpose) => {
      await expect(client.findStudio({ host: '192.0.2.10', deps: deps(holder(purpose)) })).rejects.toMatchObject({
        code: 'STUDIO_NOT_FOUND',
        message: expect.stringMatching(/invalid Studio port/),
      })
    },
  )
  it('a stale holder that is not a Studio is not DEVICE_BUSY', async () => {
    await expect(
      client.findStudio({ host: '192.0.2.10', deps: deps(holder('with vitest', { stale: true })) }),
    ).rejects.toMatchObject({ code: 'STUDIO_NOT_FOUND' })
  })
  it('an unreadable lease directory is LEASE_DIR', async () => {
    await expect(client.findStudio({ host: '192.0.2.10', deps: deps(new Error('EACCES')) })).rejects.toMatchObject({
      code: 'LEASE_DIR',
    })
  })
  it('needs a host without a url', async () => {
    await expect(client.findStudio({ deps: deps(null) })).rejects.toMatchObject({ code: 'USAGE' })
  })

  describe('confirmation through /api/lease', () => {
    const find = (s, host = '192.0.2.10') => client.findStudio({ host, deps: deps(holder(`studio :${s.port}`)) })
    it.each([
      ['not holding', { holding: false }, /does not hold/],
      ['yielded', { holding: false, yielded: true }, /yielded/],
      ['another host', { host: '192.0.2.77' }, /another device/],
      ['a simulator Studio with no host', { host: null }, /simulator/],
    ])('%s is STUDIO_NOT_FOUND', async (_n, over, re) => {
      const s = await start((req, res) => json(res, 200, lease(over)))
      await expect(find(s)).rejects.toMatchObject({ code: 'STUDIO_NOT_FOUND', message: expect.stringMatching(re) })
    })
    it('something that is not a Studio, or not JSON, is refused', async () => {
      const a = await start((req, res) => json(res, 200, { hello: 1 }))
      await expect(find(a)).rejects.toMatchObject({
        code: 'STUDIO_NOT_FOUND',
        message: expect.stringMatching(/not a brighttest Studio/),
      })
      const b = await start((req, res) => res.end('<html>'))
      await expect(find(b)).rejects.toMatchObject({ code: 'STUDIO_NOT_FOUND' })
    })
    it('nothing listening is STUDIO_NOT_FOUND', async () => {
      const s = await stub((q, r) => r.end())
      await s.close()
      await expect(find(s)).rejects.toMatchObject({ code: 'STUDIO_NOT_FOUND' })
    })
    it('a pool Studio counts when a holder entry is mine and on that host', async () => {
      const pool = (holders) =>
        lease({ pool: true, holding: true, host: null, poolState: { size: 2, busy: 1, holders } })
      const ok = await start((req, res) => json(res, 200, pool([{ host: '192.0.2.10', mine: true }])))
      expect((await find(ok)).via).toBe('lease')
      const other = await start((req, res) => json(res, 200, pool([{ host: '192.0.2.11', mine: true }])))
      await expect(find(other)).rejects.toMatchObject({ code: 'STUDIO_NOT_FOUND' })
      const notMine = await start((req, res) => json(res, 200, pool([{ host: '192.0.2.10', mine: false }])))
      await expect(find(notMine)).rejects.toMatchObject({ code: 'STUDIO_NOT_FOUND' })
    })
  })

  describe('with a url', () => {
    it('confirms that Studio and needs no lease lookup', async () => {
      const s = await start((req, res) => json(res, 200, lease()))
      const r = await client.findStudio({ url: s.base, deps: { lease: fakeLease(new Error('never read')) } })
      expect(r).toMatchObject({ base: s.base, via: 'url', host: null })
      expect(held).toEqual([])
    })
    it('a given host must match', async () => {
      const s = await start((req, res) => json(res, 200, lease()))
      expect((await client.findStudio({ url: s.base, host: '192.0.2.10' })).host).toBe('192.0.2.10')
      await expect(client.findStudio({ url: s.base, host: '192.0.2.99' })).rejects.toMatchObject({
        code: 'STUDIO_NOT_FOUND',
      })
    })
    it('refuses a non loopback url before any request', async () => {
      await expect(client.findStudio({ url: 'http://192.0.2.5:8700' })).rejects.toMatchObject({ code: 'USAGE' })
    })
  })
})
