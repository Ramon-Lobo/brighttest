import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const nc = require('../lib/net-capture.js')
const rules = require('../lib/instrument/net-rules.js')
const { requestRow } = require('../lib/instrument/net-rows.js')
const { netFlags } = require('../bin/cli.js')
const HERE = path.dirname(fileURLToPath(import.meta.url))
const RECORD_HAR = path.join(HERE, 'fixtures', 'net-convert', 'sample.har')

let tmp
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-netlist-'))
})
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

// The rows `net capture --out` writes: requestRow with the capture's redactor, one JSON object per line.
function captureRows() {
  const redactor = rules.makeRedactor({ enabled: true })
  const mk = (e) => requestRow(e, { redactor, sizes: new Map([[e.id, e.bytes ?? null]]), split: true })
  return [
    mk({
      id: 'n1',
      method: 'GET',
      url: 'https://user:pw@api.example.test/v1/home?token=abc&page=1',
      status: 200,
      ms: 12,
      source: 'passthrough',
      headers: { authorization: 'Bearer secret-value', accept: 'application/json' },
      bytes: 2048,
    }),
    mk({ id: 'n2', method: 'POST', url: 'https://api.example.test/v1/track', status: 204, ms: 5, headers: {} }),
    mk({
      id: 'n3',
      method: 'GET',
      url: 'https://other.example.test/x',
      status: 403,
      source: 'refused',
      headers: {},
    }),
    mk({
      id: 'n4',
      method: 'GET',
      url: 'https://api.example.test/v1/slow',
      status: null,
      error: 'upstream response aborted',
      source: 'error',
      headers: {},
    }),
  ]
}
const writeNdjson = (rows, name = 'capture.ndjson') => {
  const f = path.join(tmp, name)
  fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  return f
}
// A HAR as `net capture --har` writes it (the proxy's writeHar is buildHar): bodies included.
function writeCaptureHar() {
  const har = rules.buildHar(
    [
      {
        startedDateTime: 1000,
        time: 42.4,
        method: 'GET',
        url: 'https://u:p@api.example.test/v1/me?token=abc&q=1',
        reqHeaders: { Authorization: 'Bearer secret-value', Accept: 'application/json' },
        reqBody: null,
        status: 200,
        resHeaders: { 'content-type': 'application/json' },
        resBody: Buffer.from('{"password":"hunter2-body"}'),
        timings: {},
      },
      {
        startedDateTime: 2000,
        time: 3,
        method: 'POST',
        url: 'https://api.example.test/v1/track',
        reqHeaders: {},
        reqBody: Buffer.from('a=1'),
        status: 204,
        resHeaders: {},
        resBody: null,
        timings: {},
      },
    ],
    {},
  )
  const f = path.join(tmp, 'capture.har')
  fs.writeFileSync(f, JSON.stringify(har, null, 2))
  return f
}

function run(fn, opts) {
  const out = []
  const err = []
  const code = fn(opts, { stdout: (s) => out.push(s), stderr: (s) => err.push(s) })
  return { code, out: out.join(''), err: err.join('') }
}
const list = (o) => run(nc.runList, o)
const show = (o) => run(nc.runShow, o)

describe('net list on a capture NDJSON', () => {
  it('prints one line per row, newest last, with the id first', () => {
    const f = writeNdjson(captureRows())
    const r = list({ file: f })
    expect(r.code).toBe(0)
    const lines = r.out.trimEnd().split('\n')
    expect(lines).toHaveLength(4)
    expect(lines[0]).toBe(
      'n1 200 GET https://api.example.test/v1/home?token=%3Credacted%3Atoken%3E&page=1  passthrough 2.0 KB  12ms',
    )
    expect(lines[3]).toBe('n4 --- GET https://api.example.test/v1/slow  error: upstream response aborted')
    expect(r.err).toContain('4 of 4 requests')
  })

  it('filters by method, status and url glob, and every filter must match', () => {
    const f = writeNdjson(captureRows())
    expect(list({ file: f, method: 'post' }).out).toMatch(/^n2 204 POST /)
    expect(list({ file: f, status: '403' }).out).toMatch(/^n3 403 GET .*refused/)
    expect(list({ file: f, url: '**/v1/slow' }).out.trimEnd().split('\n')).toHaveLength(1)
    expect(list({ file: f, method: 'GET', status: '204' }).out).toBe('')
    expect(list({ file: f, status: '200' }).err).toContain('1 of 1 request (4 in the file)')
  })

  it('keeps the last --limit rows and says so', () => {
    const f = writeNdjson(captureRows())
    const r = list({ file: f, limit: '2' })
    expect(
      r.out
        .trimEnd()
        .split('\n')
        .map((l) => l.split(' ')[0]),
    ).toEqual(['n3', 'n4'])
    expect(r.err).toContain('showing the last 2, raise --limit for more')
  })

  it('prints one JSON row per line', () => {
    const f = writeNdjson(captureRows())
    const rows = list({ file: f, json: true }).out.trimEnd().split('\n').map(JSON.parse)
    expect(rows.map((x) => x.id)).toEqual(['n1', 'n2', 'n3', 'n4'])
    expect(rows[0]).toMatchObject({ method: 'GET', host: 'api.example.test', status: 200, bytes: 2048 })
  })

  it('skips blank lines and a byte order mark', () => {
    const f = path.join(tmp, 'x.ndjson')
    fs.writeFileSync(f, '﻿' + JSON.stringify(captureRows()[0]) + '\n\n' + JSON.stringify(captureRows()[1]) + '\n')
    expect(list({ file: f }).out.trimEnd().split('\n')).toHaveLength(2)
  })
})

describe('masking on read', () => {
  it('keeps a masked value masked and never prints the secret', () => {
    const f = writeNdjson(captureRows())
    const all = list({ file: f, json: true }).out + show({ file: f, row: 'n1' }).out
    expect(all).not.toContain('secret-value')
    expect(all).not.toContain('user:pw')
    expect(all).not.toContain('token=abc')
    expect(show({ file: f, row: 'n1' }).out).toContain('authorization: <redacted:authorization>')
  })

  it('masks again a file that was edited to hold a secret', () => {
    const raw = {
      id: 'e1',
      method: 'GET',
      url: 'https://u:pw@h.example.test/a?token=zzz',
      headers: { Cookie: 'sid=1' },
    }
    const f = writeNdjson([raw])
    const r = show({ file: f, row: 'e1', json: true })
    expect(r.out).not.toMatch(/zzz|u:pw|sid=1/)
    expect(JSON.parse(r.out).headers.Cookie).toBe('<redacted:cookie>')
  })

  it('strips terminal control characters from printed lines', () => {
    const f = writeNdjson([{ id: 'e1', method: 'GET', url: 'https://h.example.test/\u001b[31mred' }])
    expect(list({ file: f }).out).not.toContain('\u001b')
  })
})

describe('net list and show on a HAR', () => {
  it('reads a capture HAR with 1..n ids, masks it and never prints a body', () => {
    const f = writeCaptureHar()
    const r = list({ file: f })
    expect(r.code).toBe(0)
    expect(r.out.trimEnd().split('\n')).toEqual([
      '1 200 GET https://api.example.test/v1/me?token=%3Credacted%3Atoken%3E&q=1  - 27 B  42ms',
      '2 204 POST https://api.example.test/v1/track  - 0 B  3ms',
    ])
    const s = show({ file: f, row: '1' })
    expect(s.code).toBe(0)
    expect(s.out).toContain('Authorization: <redacted:authorization>')
    expect(s.out).toContain('Accept: application/json')
    expect(s.out + r.out).not.toMatch(/hunter2|secret-value|u:p@/)
  })

  it('reads a HAR recorded by recordHttp', () => {
    const r = list({ file: RECORD_HAR, json: true })
    expect(r.code).toBe(0)
    const rows = r.out.trimEnd().split('\n').map(JSON.parse)
    expect(rows).toHaveLength(5)
    expect(rows[3].url).toBe('https://api.example.test/v1/me?token=%3Credacted%3Atoken%3E')
    expect(list({ file: RECORD_HAR, method: 'POST' }).out).toMatch(/^5 204 POST /)
  })
})

describe('net show', () => {
  it('prints status, time, size, source, error and headers for the id', () => {
    const f = writeNdjson(captureRows())
    const s = show({ file: f, row: 'n1' })
    expect(s.code).toBe(0)
    expect(s.out.split('\n').slice(0, 5)).toEqual([
      'row n1',
      'GET https://api.example.test/v1/home?token=%3Credacted%3Atoken%3E&page=1',
      'status: 200',
      'time: 12ms',
      'size: 2.0 KB',
    ])
    expect(show({ file: f, row: 'n4' }).out).toContain('error: upstream response aborted')
    expect(show({ file: f, row: 'n2' }).out).toContain('request headers: none')
  })

  it('exits 1 for a row that is not in the file and 2 without a row', () => {
    const f = writeNdjson(captureRows())
    const miss = show({ file: f, row: 'n9' })
    expect(miss.code).toBe(1)
    expect(miss.err).toContain('no row "n9"')
    expect(miss.out).toBe('')
    expect(show({ file: f }).code).toBe(2)
  })

  it('does not match a row by a prefix of its id', () => {
    const f = writeNdjson(captureRows())
    expect(show({ file: f, row: 'n' }).code).toBe(1)
    expect(show({ file: writeCaptureHar(), row: '01' }).code).toBe(1)
  })
})

describe('refusals', () => {
  it('refuses an NDJSON row that carries a body, with exit 1 and no output', () => {
    const f = writeNdjson([...captureRows().slice(0, 1), { ...captureRows()[1], body: 'password=hunter2' }])
    const r = list({ file: f })
    expect(r.code).toBe(1)
    expect(r.out).toBe('')
    expect(r.err).toContain('line 2 carries "body"')
    expect(r.err).not.toContain('hunter2')
  })

  it('refuses unknown shapes with exit 1', () => {
    const bad = {
      'not-json.ndjson': '{"id":"a","method":"GET","url":"https://h/x"}\nnot json\n',
      'no-url.ndjson': '{"id":"a","method":"GET"}\n',
      'no-id.ndjson': '{"method":"GET","url":"https://h/x"}\n',
      'array.json': '[1,2]',
      'empty.ndjson': '',
      'har-no-entries.har': '{"log":{"version":"1.2"}}',
      'har-bad-entry.har': '{"log":{"entries":[{"request":{"method":"GET"}}]}}',
    }
    for (const [name, text] of Object.entries(bad)) {
      const f = path.join(tmp, name)
      fs.writeFileSync(f, text)
      const r = list({ file: f })
      expect(r.code, name).toBe(1)
      expect(r.out, name).toBe('')
    }
  })

  it('exits 1 for a missing file and a directory, and 2 with no file', () => {
    expect(list({ file: path.join(tmp, 'nope.ndjson') }).code).toBe(1)
    expect(list({ file: tmp }).code).toBe(1)
    expect(list({}).code).toBe(2)
    expect(show({}).code).toBe(2)
  })

  it('exits 2 for a bad --status, --url or --limit before reading the file', () => {
    const f = writeNdjson(captureRows())
    expect(list({ file: f, status: '20' }).code).toBe(2)
    expect(list({ file: f, limit: '0' }).code).toBe(2)
    expect(list({ file: f, limit: '-1' }).code).toBe(2)
    expect(list({ file: f, limit: '2x' }).code).toBe(2)
    expect(list({ file: path.join(tmp, 'nope'), status: 'x' }).code).toBe(2)
  })
})

describe('net list and show arguments', () => {
  const parse = (...a) => netFlags(a)
  it('takes a file, and a row for show', () => {
    expect(parse('list', 'f.ndjson', '--limit', '5', '--json').o).toMatchObject({
      action: 'list',
      file: 'f.ndjson',
      limit: '5',
      json: true,
    })
    expect(parse('show', 'f.har', '3').o).toMatchObject({ action: 'show', file: 'f.har', row: '3' })
    expect(parse('list', 'f').errors).toEqual([])
    expect(parse('show', 'f', '3').errors).toEqual([])
  })
  it('refuses flags and extra arguments that do not apply', () => {
    expect(parse('list', 'f', '3').errors[0]).toContain('unexpected argument "3"')
    expect(parse('show', 'f', '3', '4').errors[0]).toContain('unexpected argument "4"')
    expect(parse('show', 'f', '3', '--method', 'GET').errors[0]).toContain('--method does not apply to net show')
    expect(parse('show', 'f', '3', '--limit', '2').errors[0]).toContain('--limit does not apply to net show')
    expect(parse('list', 'f', '--har', 'x').errors[0]).toContain('--har does not apply to net list')
    expect(parse('list', 'f', '--out', 'x').errors[0]).toContain('--out does not apply')
    expect(parse('list', 'f', '--host', '1.2.3.4').errors[0]).toContain('--host does not apply')
    expect(parse('capture', '--limit', '2').errors[0]).toContain('--limit is only for net list')
    expect(parse('convert', 'f.har', '--limit', '2').errors[0]).toContain('--limit is only for net list')
  })
})
