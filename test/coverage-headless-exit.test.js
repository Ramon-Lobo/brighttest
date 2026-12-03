import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { report, interruptedLine, COVERAGE_STEP_EXIT } = require('../lib/coverage-headless.js')

const SHUTDOWN = '[Rooibos Shutdown]\n'
const summary = (total, passed, failed = 0) =>
  `Total:   ${total}\nPassed:  ${passed}\nCrashed: 0\nFailed:  ${failed}\nIgnored: 0\nRESULT: ${failed ? 'Fail' : 'Success'}\n`

// Streamed cases for a run whose summary declares `n` passed tests (the parser must account for each one).
const streamed = (n) => ({
  cases: Array.from({ length: n }, (_, i) => ({ suite: 'S', name: `t${i}`, ok: true })),
  passed: n,
  failed: 0,
})

function run(out, exit, state = { cases: [], passed: 0, failed: 0 }) {
  const write = process.stdout.write.bind(process.stdout)
  const werr = process.stderr.write.bind(process.stderr)
  let err = ''
  process.stdout.write = () => true
  process.stderr.write = (s) => {
    err += s
    return true
  }
  try {
    return {
      code: report({ out, cfg: {}, opts: {}, killReason: null, coverage: false, state, color: false, exit }),
      err,
    }
  } finally {
    process.stdout.write = write
    process.stderr.write = werr
  }
}

describe('exit status and declared-vs-run count', () => {
  it('counts a non-zero exit before the Shutdown marker as a crash', () => {
    const r = run(summary(1, 1), { code: 3, signal: null })
    expect(r.code).toBe(1)
    expect(r.err).toMatch(/RUN CRASHED \(process exited with code 3\)/)
  })

  it('counts a signal exit before the Shutdown marker as a crash', () => {
    const r = run(summary(1, 1), { code: null, signal: 'SIGSEGV' })
    expect(r.code).toBe(1)
    expect(r.err).toMatch(/RUN CRASHED \(process killed by SIGSEGV\)/)
  })

  it('counts fewer results than declared as a crash and names both numbers', () => {
    const r = run('Total:   5\nPassed:  3\nCrashed: 0\nFailed:  0\nIgnored: 0\n' + SHUTDOWN, { code: 0, signal: null })
    expect(r.code).toBe(1)
    expect(r.err).toMatch(/RUN CRASHED \(3 of 5 declared tests ran\)/)
  })

  it('leaves a normal run unchanged', () => {
    expect(run(summary(2, 2) + SHUTDOWN, { code: null, signal: 'SIGKILL' }, streamed(2)).code).toBe(0)
    expect(run(summary(2, 2) + SHUTDOWN, undefined, streamed(2)).code).toBe(0)
  })

  it('does not treat a non-zero exit after the Shutdown marker as a crash', () => {
    expect(run(summary(1, 1) + SHUTDOWN, { code: 1, signal: null }, streamed(1)).code).toBe(0)
  })

  it('still fails a normal run that has a failing test', () => {
    expect(run(summary(2, 1, 1) + SHUTDOWN, { code: 0, signal: null }).code).toBe(1)
  })
})

describe('coverage handover crash', () => {
  const ok = summary(3, 3)
  const saving = 'Saving unprocessed code cov events...\nFound 0 unprocessed events...\n'
  const crash =
    "[task:1] Rendezvous timeout: render thread blocked while serving set task.coverageresults (thread 1)\npkg:/components/rooibos/CodeCoverage.brs(114,18-33): Rendezvous timeout: render thread blocked while serving set task.coverageresults (thread 1)\n------ Finished 'pkg.zip' execution [EXIT_BRIGHTSCRIPT_CRASH] ------\n"
  const cov = { cases: [], passed: 3, failed: 0 }
  function runCov(out, exit, logPath, st = cov) {
    const werr = process.stderr.write.bind(process.stderr)
    const wout = process.stdout.write.bind(process.stdout)
    let err = ''
    process.stdout.write = () => true
    process.stderr.write = (s) => {
      err += s
      return true
    }
    try {
      return {
        code: report({
          out,
          cfg: {},
          opts: {},
          killReason: null,
          coverage: true,
          state: st,
          color: false,
          exit,
          logPath,
        }),
        err,
      }
    } finally {
      process.stdout.write = wout
      process.stderr.write = werr
    }
  }

  it('names the coverage step, keeps the passed count and shows the crash line and log path', () => {
    const r = runCov(
      ok + saving + crash,
      { code: 1, signal: null },
      '/work/.brighttest/headless-coverage/run-output.log',
    )
    expect(r.code).toBe(3)
    expect(r.err).toMatch(/COVERAGE STEP FAILED: all 3 test\(s\) passed/)
    expect(r.err).toMatch(/Rendezvous timeout: render thread blocked while serving set task\.coverageresults/)
    expect(r.err).toMatch(/engine log: .*run-output\.log/)
    expect(r.err).not.toMatch(/RUN CRASHED/)
    expect(r.err).not.toMatch(/no LCOV in output/)
  })

  it('still reports a crash before the coverage handover as a run crash', () => {
    const r = runCov(ok + crash, { code: 1, signal: null })
    expect(r.err).toMatch(/RUN CRASHED/)
    expect(r.err).not.toMatch(/COVERAGE STEP FAILED/)
  })

  it('still reports failed tests as failures when the handover also crashed', () => {
    const r = runCov(summary(3, 2, 1) + saving + crash, { code: 1, signal: null })
    expect(r.err).not.toMatch(/COVERAGE STEP FAILED/)
  })

  const oom =
    '<--- Last few GCs --->\nFATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n'
  const workerOom = 'Worker terminated due to reaching memory limit: JS heap out of memory\n'

  it('exits with the coverage-step code, not 1, and says no test failed', () => {
    const r = runCov(ok + saving + crash, { code: 1, signal: null })
    expect(COVERAGE_STEP_EXIT).toBe(3)
    expect(r.code).toBe(COVERAGE_STEP_EXIT)
  })

  it('treats a kill after the saving marker with no crash line as a coverage step failure', () => {
    const r = runCov(ok + saving, { code: null, signal: 'SIGKILL' })
    expect(r.code).toBe(3)
    expect(r.err).toMatch(/COVERAGE STEP FAILED: all 3 test\(s\) passed/)
    expect(r.err).toMatch(/process killed by SIGKILL/)
    expect(r.err).not.toMatch(/RUN CRASHED/)
  })

  it('treats a non-zero exit after the saving marker with no crash line as a coverage step failure', () => {
    const r = runCov(ok + saving, { code: 137, signal: null })
    expect(r.code).toBe(3)
    expect(r.err).toMatch(/process exited with code 137/)
  })

  it('does not call a kill before the saving marker a coverage step failure', () => {
    const r = runCov(ok, { code: null, signal: 'SIGKILL' })
    expect(r.code).toBe(1)
    expect(r.err).toMatch(/RUN CRASHED \(process killed by SIGKILL\)/)
    expect(r.err).not.toMatch(/COVERAGE STEP FAILED/)
  })

  it('a clean exit after the saving marker without LCOV stays a plain failure', () => {
    const r = runCov(ok + saving, { code: 0, signal: null })
    expect(r.code).toBe(1)
    expect(r.err).not.toMatch(/COVERAGE STEP FAILED/)
  })

  it.each([
    ['a main isolate heap overflow', oom],
    ['a worker isolate heap overflow', workerOom],
  ])('surfaces %s after the saving marker as a coverage step failure with the engineHeapMb hint', (_n, line) => {
    const r = runCov(ok + saving + line, { code: 134, signal: null })
    expect(r.code).toBe(3)
    expect(r.err).toMatch(/COVERAGE STEP FAILED/)
    expect(r.err).toMatch(/out of memory|memory limit/)
    expect(r.err).toMatch(/raise engineHeapMb/)
  })

  it('gives no heap hint for a crash that is not a heap overflow', () => {
    const r = runCov(ok + saving + crash, { code: 1, signal: null })
    expect(r.err).not.toMatch(/engineHeapMb/)
  })

  it('an OOM line before the summary is not a heap hint when the engine is killed after the marker', () => {
    const r = runCov(oom + ok + saving, { code: 134, signal: null })
    expect(r.code).toBe(3)
    expect(r.err).toMatch(/COVERAGE STEP FAILED/)
    expect(r.err).not.toMatch(/engineHeapMb/)
  })

  it('a complete LCOV record on disk keeps the crash path: exit 1, never "no LCOV was written"', () => {
    const lcov = 'SF:source/a.brs\nDA:1,1\nLF:1\nLH:1\nend_of_record\n'
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brighttest-lcov-'))
    const cwd = process.cwd()
    try {
      process.chdir(dir)
      const r = runCov(ok + saving + lcov, { code: null, signal: 'SIGKILL' })
      expect(r.code).toBe(1)
      expect(r.err).toMatch(/RUN CRASHED/)
      expect(r.err).not.toMatch(/COVERAGE STEP FAILED/)
      expect(r.err).not.toMatch(/no LCOV was written/)
      expect(fs.existsSync(path.join(dir, 'coverage', 'lcov.info'))).toBe(true)
    } finally {
      process.chdir(cwd)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a streamed failure while the summary says all passed stays exit 1', () => {
    const r = runCov(ok + saving, { code: null, signal: 'SIGKILL' }, undefined, { cases: [], passed: 2, failed: 1 })
    expect(r.code).toBe(1)
    expect(r.err).not.toMatch(/COVERAGE STEP FAILED/)
  })

  it('failed tests keep exit 1 even when the engine was also killed after the saving marker', () => {
    const r = runCov(summary(3, 2, 1) + saving, { code: null, signal: 'SIGKILL' })
    expect(r.code).toBe(1)
  })
})

describe('interrupted run line', () => {
  it('omits the LCOV clause when coverage was not requested', () => {
    const line = interruptedLine('SIGINT', 'headless', { passed: 1, failed: 0 }, false)
    expect(line).toContain('1 passed, 0 failed so far; the run did not finish')
    expect(line).not.toContain('LCOV')
  })

  it('names the signal, the tally and that no LCOV was written', () => {
    const line = interruptedLine('SIGTERM', 'headless coverage', { passed: 41, failed: 2 })
    expect(line).toContain('brighttest (headless coverage): INTERRUPTED by SIGTERM')
    expect(line).toContain('41 passed, 2 failed so far')
    expect(line).toContain('no LCOV was written')
    expect(line.endsWith('\n')).toBe(true)
  })
})
