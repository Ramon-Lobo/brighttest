import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { report } = require('../lib/coverage-headless.js')
const { makeReporter } = require('../lib/reporter.js')
const nh = require('../lib/instrument/net-headless.js')

const LOG = fs.readFileSync(path.join(__dirname, 'fixtures/engine-oom/run-output.log'), 'utf8')
const SUMMARY = 'Total:   3\nPassed:  3\nCrashed: 0\nFailed:  0\nIgnored: 0\nRESULT: Success\n[Rooibos Shutdown]\n'

function run(out, { coverage = true, exit = { code: 1, signal: null }, cfg = { rootDir: '/work' }, opts = {} } = {}) {
  const wout = process.stdout.write.bind(process.stdout)
  const werr = process.stderr.write.bind(process.stderr)
  let err = ''
  let so = ''
  process.stdout.write = (s) => ((so += s), true)
  process.stderr.write = (s) => ((err += s), true)
  try {
    const reporter = makeReporter(cfg, false)
    for (const l of out.split('\n')) reporter.onLine(l)
    const code = report({ out, cfg, opts, killReason: null, coverage, state: reporter.state, color: false, exit })
    return { code, err, so, state: reporter.state }
  } finally {
    process.stdout.write = wout
    process.stderr.write = werr
  }
}

describe('engine out of memory in the middle of a run', () => {
  it('names the memory failure, the tests done and the heap, and does not call it a crash', () => {
    const r = run(LOG)
    expect(r.err).toMatch(
      /ENGINE OUT OF MEMORY after 2 test\(s\) \((engineHeapMb \d+ per isolate|heap budget: app \d+ MB, coverage task \d+ MB, Task hosts \d+ MB each)\)/,
    )
    expect(r.err).toMatch(/ERR_WORKER_OUT_OF_MEMORY/)
    expect(r.err).toMatch(/engineHeapMb/)
    expect(r.err).toMatch(/default lane/)
    expect(r.err).not.toMatch(/RUN CRASHED/)
  })

  it('reports the running test as interrupted, not failed', () => {
    const r = run(LOG)
    expect(r.err).toMatch(/interrupted \(not counted as failed\): loads the third page/)
    expect(r.so).toMatch(/2 passed, 0 failed/)
  })

  it('exits 3 (coverage step failed) when every completed test passed', () => {
    expect(run(LOG).code).toBe(3)
  })

  it('exits 1 on the lane without coverage, whose results are incomplete', () => {
    expect(run(LOG, { coverage: false }).code).toBe(1)
  })

  it('keeps exit 1 when a completed test failed', () => {
    const failed = LOG.replace('loads the second page (PASS)', 'loads the second page (FAIL)')
    const r = run(failed)
    expect(r.code).toBe(1)
    expect(r.so).toMatch(/1 passed, 1 failed/)
    expect(r.err).toMatch(/ENGINE OUT OF MEMORY after 2 test\(s\)/)
  })

  it('detects the heap message without the ERR_ code (engine process FATAL ERROR)', () => {
    const out = LOG.replace(
      /Error \[ERR_WORKER[^\n]*\n/,
      'FATAL ERROR: Reached heap limit - JavaScript heap out of memory\n',
    )
    expect(run(out).err).toMatch(/ENGINE OUT OF MEMORY after 2 test\(s\)/)
  })

  it('leaves a finished run that mentions the words in a test name alone', () => {
    const r = run(SUMMARY + 'it prints heap out of memory\n', { exit: { code: 0, signal: null } })
    expect(r.err).not.toMatch(/ENGINE OUT OF MEMORY/)
  })
})

describe('network failures of the interrupted test', () => {
  let tmp
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-oom-'))
  })
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

  const session = (lines) => {
    const cfg = {
      rootDir: tmp,
      sourceGlobs: ['manifest'],
      testsFilePattern: '**/*.spec.bs',
      stagingDir: path.join(tmp, '.brighttest'),
      instrument: { net: { upstreamHosts: ['h.example'] } },
    }
    return nh.prepare(cfg, { netUnmatched: 'fail' }, { log: (m) => lines.push(m), warn: () => {} })
  }
  const err = (ts, kind, detail) => ({ v: 1, ts, kind: 'net.error', data: { kind, detail } })

  it('lists the cut-off request apart and keeps earlier failures', () => {
    const lines = []
    const s = session(lines)
    const t0 = Date.parse('2026-01-01T00:00:10Z')
    s.events.push(err(new Date(t0 - 60000).toISOString(), 'upstream', 'earlier real failure'))
    s.events.push(err(new Date(t0 + 500).toISOString(), 'fault:reset', 'socket destroyed before any response byte'))
    const r = s.finish({ interrupted: { name: 'loads the third page', startedAt: new Date(t0).toISOString() } })
    const text = lines.join('\n')
    expect(r.failing.length).toBe(1)
    expect(text).toContain('Network failures (1)')
    expect(text).toContain('earlier real failure')
    expect(text).toMatch(
      /1 network error\(s\) belong to the test the engine's out-of-memory interrupted \(loads the third page\)/,
    )
    expect(text).not.toContain('fault:reset:')
    expect(fs.readFileSync(path.join(tmp, '.brighttest/net/last-run.ndjson'), 'utf8')).toContain('"interrupted":true')
  })

  it('is unchanged when no test was interrupted', () => {
    const lines = []
    const s = session(lines)
    s.events.push(err('2026-01-01T00:00:10Z', 'fault:reset', 'x'))
    expect(s.finish({}).failing.length).toBe(1)
    expect(lines.join('\n')).toContain('Network failures (1)')
  })

  it('report publishes the interrupted test for the network summary', () => {
    const opts = { _runInfo: {} }
    run(LOG, { opts })
    expect(opts._runInfo.interrupted.name).toBe('loads the third page')
    expect(typeof opts._runInfo.interrupted.startedAt).toBe('string')
  })
})
