import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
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

describe('userinfo in odd URL forms', () => {
  const forms = [
    ' https://usr:hunter2@h.example.test/x',
    'https:usr:pw2@h.example.test/x',
    'https:\\\\usr:pw3@h.example.test/x',
  ]
  it.each(forms)('never prints the userinfo of %j', (url) => {
    const f = writeNdjson([{ id: 'u1', method: 'GET', url }])
    const text = list({ file: f }).out
    const json = list({ file: f, json: true }).out
    for (const out of [text, json, show({ file: f, row: 'u1' }).out]) expect(out).not.toMatch(/usr|hunter2|pw2|pw3/)
    expect(text).toContain('h.example.test/x')
  })
})

describe("the project's masking rules", () => {
  const raw = [
    { id: 'p1', method: 'GET', url: 'https://h.example.test/a?api_key=k123&page=1', headers: { 'x-session': 's456' } },
  ]
  it('applies custom query and header names given by the config', () => {
    const f = writeNdjson(raw)
    const without = list({ file: f, json: true }).out
    expect(without).toContain('k123')
    const o = { stdout: () => {} }
    const out = []
    const code = nc.runList(
      { file: f, json: true },
      { stdout: (s) => out.push(s), stderr: () => {}, redact: { query: ['api_key'], headers: ['x-session'] } },
    )
    expect(code).toBe(0)
    expect(out.join('')).not.toMatch(/k123|s456/)
    expect(o).toBeTruthy()
    expect(out.join('')).toContain('page=1')
  })

  it('applies the config found by the command (bin/cli.js)', () => {
    const f = writeNdjson(raw)
    fs.writeFileSync(
      path.join(tmp, 'brighttest.json'),
      JSON.stringify({ instrument: { net: { redact: { query: ['api_key'], headers: ['x-session'] } } } }),
    )
    const cli = path.join(HERE, '..', 'bin', 'cli.js')
    const r = spawnSync(process.execPath, [cli, 'net', 'list', f, '--json'], {
      cwd: tmp,
      encoding: 'utf8',
      env: { ...process.env, ROKU_PASSWORD: '' },
    })
    expect(r.status).toBe(0)
    expect(r.stdout).not.toMatch(/k123|s456/)
    expect(r.stdout).toContain('page=1')
  })

  it('still lists with no config at all', () => {
    const f = writeNdjson(raw)
    const cli = path.join(HERE, '..', 'bin', 'cli.js')
    const r = spawnSync(process.execPath, [cli, 'net', 'list', f], { cwd: tmp, encoding: 'utf8' })
    expect(r.status).toBe(0)
  })
})

describe('reader edge cases', () => {
  it.each(['body', 'bodyTruncated', 'requestBody', 'responseBody', 'postData', 'content'])(
    'refuses an NDJSON row with a "%s" key',
    (key) => {
      const f = writeNdjson([{ ...captureRows()[0], [key]: 'x' }])
      const r = list({ file: f })
      expect(r.code).toBe(1)
      expect(r.err).toContain(`"${key}"`)
    },
  )

  it('refuses a file over the size cap and reads one just under it', () => {
    const f = writeNdjson(captureRows())
    const real = fs.statSync
    const spy = vi.spyOn(fs, 'statSync').mockImplementation((p, ...a) => {
      const st = real.call(fs, p, ...a)
      return p === f ? { isFile: () => true, size: nc.MAX_READ_BYTES + 1 } : st
    })
    try {
      const r = list({ file: f })
      expect(r.code).toBe(1)
      expect(r.err).toContain('over 64 MB')
      spy.mockImplementation((p, ...a) =>
        p === f ? { isFile: () => true, size: nc.MAX_READ_BYTES } : real.call(fs, p, ...a),
      )
      expect(list({ file: f }).code).toBe(0)
    } finally {
      spy.mockRestore()
    }
  })

  it('reads CRLF lines with trailing blank lines', () => {
    const f = path.join(tmp, 'crlf.ndjson')
    fs.writeFileSync(
      f,
      captureRows()
        .slice(0, 2)
        .map((r) => JSON.stringify(r))
        .join('\r\n') + '\r\n\r\n',
    )
    const r = list({ file: f })
    expect(r.code).toBe(0)
    expect(r.out.trimEnd().split('\n')).toHaveLength(2)
    expect(r.out).not.toContain('\r')
  })

  it('reads a single NDJSON line that has a log key as NDJSON, not as a HAR', () => {
    const f = writeNdjson([{ id: 'l1', method: 'GET', url: 'https://h.example.test/x', log: { entries: 'no' } }])
    const r = list({ file: f })
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/^l1 /)
    const g = writeNdjson(
      [{ id: 'l2', method: 'GET', url: 'https://h.example.test/y', log: { entries: [] } }],
      'g.ndjson',
    )
    expect(list({ file: g }).out).toMatch(/^l2 /)
  })
})

describe('read-time masking of url fragments and urls in error text', () => {
  const row = (extra) => ({ id: 'f1', method: 'GET', status: 200, headers: {}, ...extra })
  const ndjsonFile = (rows) => {
    const f = path.join(tmp, 'frag.ndjson')
    fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
    return f
  }
  const readNdjson = (rows) => nc.readCaptureFile(ndjsonFile(rows), rules, {}).rows
  const readHar = (url) => {
    const f = path.join(tmp, 'frag.har')
    const entry = { request: { method: 'GET', url, headers: [] }, response: { status: 200, content: { size: 1 } } }
    fs.writeFileSync(f, JSON.stringify({ log: { entries: [entry] } }))
    return nc.readCaptureFile(f, rules, {}).rows
  }
  const base = 'https://demo-app.example.test/cb'

  it('masks a sensitive fragment parameter with the query marker (ndjson)', () => {
    const [r] = readNdjson([row({ url: `${base}?page=1#access_token=abc&state=xyz` })])
    expect(r.url).toContain('#access_token=%3Credacted%3Aaccess_token%3E&state=xyz')
    expect(r.url).not.toContain('abc')
  })

  it('masks a sensitive fragment parameter (har)', () => {
    const [r] = readHar(`${base}#sig=zzz`)
    expect(r.url).not.toContain('zzz')
    expect(r.url).toContain('redacted')
  })

  it.each([
    ['#/route?token=SECRET', '#/route?token='],
    ['#!token=SECRET', '#!token='],
    ['#;token=SECRET', '#;token='],
    ['#a#token=SECRET', '#a#token='],
    ['#/route?x=1;token=SECRET', '#/route?x=1;token='],
    ['#token=SECRET?x=1', '#token='],
    ['#access_token=SECRET/route?x=1', '#access_token='],
    ['#/r?x=1?token=SECRET', '#/r?x=1?token='],
    ['#/a/b?c=d;e=f#g?token=SECRET', '#/a/b?c=d;e=f#g?token='],
    ['#/r%3Ftoken=SECRET', '#/r%3Ftoken='],
    ['#x=1%26token=SECRET', '#x=1%26token='],
    ['#x%23token=SECRET', '#x%23token='],
  ])('masks a secret in the hash form %s', (frag, keep) => {
    const [r] = readNdjson([row({ url: base + frag, error: `bad ${base}${frag}` })])
    expect(r.url).toContain(keep)
    expect(r.url).not.toContain('SECRET')
    expect(r.url).toContain('redacted')
    expect(r.error).not.toContain('SECRET')
  })

  it('leaves a fragment with no sensitive key unchanged', () => {
    for (const frag of [
      '#section=2&x=y',
      '#top',
      '#/route?page=2',
      '#!page=2',
      '#a#b=c',
      '#',
      '#a==b',
      '#?',
      '#/r%3Fpage=1',
    ]) {
      const [a] = readNdjson([row({ url: base + frag })])
      expect(a.url).toBe(base + frag)
    }
  })

  it('masks a url inside error text and leaves other error text alone', () => {
    const [a] = readNdjson([row({ url: base, error: `failed GET ${base}/x?token=abc#sig=q.` })])
    expect(a.error).not.toMatch(/abc|=q/)
    expect(a.error).toMatch(
      /^failed GET https:\/\/demo-app\.example\.test\/cb\/x\?token=.*redacted.*#sig=.*redacted.*\.$/,
    )
    const [b] = readNdjson([row({ url: base, error: 'connection reset' })])
    expect(b.error).toBe('connection reset')
  })

  it('keeps a sentence-ending question mark out of the masked url', () => {
    const [a] = readNdjson([row({ url: base, error: `failed for ${base}#access_token=SECRET?` })])
    expect(a.error).not.toContain('SECRET')
    expect(a.error).toMatch(/redacted[^?]*\?$/)
  })

  it('keeps a closing backtick out of the masked url', () => {
    const [a] = readNdjson([row({ url: base, error: `see \`${base}#token=abc\`` })])
    expect(a.error).toMatch(/redacted[^`]*`$/)
    expect(a.error).not.toContain('abc')
  })

  it('stays fast on long error text', () => {
    const t0 = Date.now()
    const [a] = readNdjson([row({ url: base, error: 'a.'.repeat(100000) })])
    expect(Date.now() - t0).toBeLessThan(500)
    expect(a.error.length).toBe(200000)
  })

  it('prints the masked fragment and error url in list and show output', () => {
    const f = ndjsonFile([row({ url: `${base}#token=SECRET`, error: `x ${base}?sig=SECRET#token=SECRET` })])
    for (const r of [list({ file: f }), show({ file: f, row: 'f1' })]) {
      expect(r.code).toBe(0)
      expect(r.out).toContain('redacted')
      expect(r.out).not.toContain('SECRET')
    }
  })
})
