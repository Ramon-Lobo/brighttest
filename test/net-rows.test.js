import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { requestRow, listRows } = require('../lib/instrument/net-rows.js')
const { makeRedactor } = require('../lib/instrument/net-rules.js')
const { netProxyOptions } = require('../lib/instrument/net-headless.js')

const entry = (o = {}) => ({
  id: 'r-1',
  method: 'GET',
  url: 'https://api.example.test/v1/items?sid=SECRET&p=1',
  headers: { authorization: 'Bearer tok', accept: 'application/json' },
  body: '',
  status: 200,
  ms: 12,
  source: 'passthrough',
  rule: null,
  error: null,
  ...o,
})

const fakeProxy = (entries, sizes = {}) => ({
  requests: (f = {}) => entries.filter((e) => !f.method || e.method === f.method),
  exchanges: () => Object.entries(sizes).map(([id, resBytes]) => ({ id, resBytes })),
})

const red = makeRedactor({ query: ['sid'] })

describe('requestRow', () => {
  it('shapes a passthrough entry with bytes, host and path', () => {
    const row = requestRow(entry(), { redactor: red, sizes: new Map([['r-1', 42]]), split: true })
    expect(row).toMatchObject({
      id: 'r-1',
      method: 'GET',
      status: 200,
      ms: 12,
      bytes: 42,
      source: 'passthrough',
      mocked: false,
      host: 'api.example.test',
    })
    expect(row.url).not.toContain('SECRET')
    expect(row.path.startsWith('/v1/items')).toBe(true)
    expect(row.headers.authorization).not.toContain('tok')
    expect(row.headers.accept).toBe('application/json')
  })

  it('has no host or path unless split is asked', () => {
    const row = requestRow(entry(), { redactor: red })
    expect(row).not.toHaveProperty('host')
    expect(row).not.toHaveProperty('path')
  })

  it('marks a mocked entry and names the rule', () => {
    const row = requestRow(entry({ source: 'mock', rule: 'rule-1' }), { redactor: red })
    expect(row).toMatchObject({ mocked: true, rule: 'rule-1', bytes: null })
  })

  it('shows a refused 403 entry', () => {
    const row = requestRow(entry({ source: 'refused', status: 403, error: 'host not allowed' }), { redactor: red })
    expect(row).toMatchObject({ source: 'refused', status: 403, error: 'host not allowed', mocked: false })
  })

  it('uses null for a request still in flight', () => {
    const row = requestRow(entry({ status: undefined, ms: undefined, source: undefined }), { redactor: red })
    expect(row).toMatchObject({ status: null, ms: null, source: null })
  })

  it('strips URL userinfo when redacting, and keeps the entry as logged without a redactor', () => {
    const e = entry({ url: 'https://bob:hunter2@api.example.test/x?sid=SECRET' })
    const safe = requestRow(e, { redactor: red, split: true })
    expect(safe.url).not.toContain('hunter2')
    expect(safe.url).not.toContain('bob')
    expect(safe.host).toBe('api.example.test')
    const raw = requestRow(e, { redactor: null })
    expect(raw.url).toBe(e.url)
    expect(raw.headers.authorization).toBe('Bearer tok')
  })

  it('cuts a body over max after redacting it, and reports the request length', () => {
    const e = entry({ method: 'POST', body: JSON.stringify({ a: 'x'.repeat(100) }) })
    const row = requestRow(e, { redactor: red, body: { max: 10 }, reqBytes: true })
    expect(row.body.length).toBe(10)
    expect(row.bodyTruncated).toBe(true)
    expect(row.reqBytes).toBe(Buffer.byteLength(e.body))
    expect(requestRow(e, { redactor: red })).not.toHaveProperty('body')
  })
})

describe('listRows', () => {
  const entries = [
    entry({ id: 'r-1' }),
    entry({ id: 'r-2', method: 'POST' }),
    entry({ id: 'r-3', source: 'refused', status: 403 }),
  ]

  it('returns the newest rows up to limit with sizes', () => {
    const out = listRows(fakeProxy(entries, { 'r-3': 7 }), { limit: 2, redactor: red })
    expect(out.rows.map((r) => r.id)).toEqual(['r-2', 'r-3'])
    expect(out.rows[1].bytes).toBe(7)
    expect(out.total).toBe(3)
    expect(out.truncated).toBe(true)
  })

  it('passes the filter to the proxy', () => {
    const out = listRows(fakeProxy(entries), { filter: { method: 'POST' }, redactor: red })
    expect(out.rows.map((r) => r.id)).toEqual(['r-2'])
    expect(out.truncated).toBe(false)
  })

  it('drops hidden ids before counting', () => {
    const out = listRows(fakeProxy(entries), { hidden: new Set(['r-1', 'r-2']), redactor: red })
    expect(out.rows.map((r) => r.id)).toEqual(['r-3'])
    expect(out.total).toBe(1)
  })

  it('throws NET_OUTPUT_TOO_LARGE instead of truncating', () => {
    let err
    try {
      listRows(fakeProxy(entries), { maxBytes: 50, redactor: red })
    } catch (e) {
      err = e
    }
    expect(err.code).toBe('NET_OUTPUT_TOO_LARGE')
    expect(err.data.cap).toBe(50)
    expect(err.data.bytes).toBeGreaterThan(50)
  })
})

describe('netProxyOptions', () => {
  const cfg = (net) => ({ instrument: { net } })

  it('returns the defaults for an empty config', () => {
    expect(netProxyOptions({})).toEqual({ upstreamHosts: [], unmatched: undefined, redact: {} })
  })

  it('reads hosts, policy and redact', () => {
    const net = { upstreamHosts: ['api.example.test'], unmatched: 'passthrough', redact: { query: ['sid'] } }
    expect(netProxyOptions(cfg(net))).toEqual(net)
  })

  it('rejects passthrough with no hosts only when checking', () => {
    const bad = cfg({ unmatched: 'passthrough' })
    expect(() => netProxyOptions(bad)).toThrow(/instrument.net: passthrough needs/)
    expect(netProxyOptions(bad, { check: false }).unmatched).toBe('passthrough')
    expect(netProxyOptions(cfg({ unmatched: 'fail' })).unmatched).toBe('fail')
  })

  it('throws on an invalid policy, or ignores it when lenient', () => {
    expect(() => netProxyOptions(cfg({ unmatched: 'sometimes' }))).toThrow(/must be "fail" or "passthrough"/)
    expect(netProxyOptions(cfg({ unmatched: 'sometimes' }), { lenient: true }).unmatched).toBeUndefined()
  })
})
