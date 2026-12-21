import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import jr from '../lib/jest-results.js'

const { summarize, toJunitSuite, normalizeLcov, withFailure, failedRun } = jr
const dir = path.join(import.meta.dirname, 'fixtures', 'jest-results')
const sample = (n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'))

// A small Jest results object: suites = [{ name, status, cases: ['passed'|'failed'|...], message }].
function results(suites, over = {}) {
  const c = { passed: 0, failed: 0, pending: 0, todo: 0 }
  let runtime = 0
  const testResults = suites.map((s) => {
    for (const st of s.cases) c[st === 'skipped' || st === 'disabled' ? 'pending' : st]++
    if (s.status === 'failed' && !s.cases.includes('failed')) runtime++
    return {
      name: s.name,
      status: s.status,
      message: s.message || '',
      assertionResults: s.cases.map((st, i) => ({
        fullName: `${s.name} case ${i}`,
        title: `case ${i}`,
        status: st,
        failureMessages: st === 'failed' ? ['Error: boom\n    at x'] : [],
      })),
    }
  })
  return {
    success: c.failed === 0 && runtime === 0,
    numTotalTests: c.passed + c.failed + c.pending + c.todo,
    numPassedTests: c.passed,
    numFailedTests: c.failed,
    numPendingTests: c.pending,
    numTodoTests: c.todo,
    numRuntimeErrorTestSuites: runtime,
    testResults,
    ...over,
  }
}

describe('summarize (D6: fail closed)', () => {
  it('a results file with one failed test is not ok', () => {
    const s = summarize(results([{ name: '/p/a.test.ts', status: 'failed', cases: ['passed', 'failed'] }]))
    expect(s.ok).toBe(false)
    expect(s.failed).toBe(1)
    expect(s.passed).toBe(1)
    expect(s.reason).toMatch(/1 test failed/)
    expect(s.failures[0].message).toContain('boom')
  })

  it('an all-passing results file is ok, with skipped and todo counted apart', () => {
    const s = summarize(
      results([
        { name: 'a', status: 'passed', cases: ['passed', 'passed', 'skipped', 'todo'] },
        { name: 'b', status: 'skipped', cases: ['pending'] },
      ]),
    )
    expect(s).toMatchObject({ ok: true, passed: 2, failed: 0, skipped: 2, todo: 1, total: 5, reason: null })
  })

  it('a suite that failed to run is a failure even with zero failed tests', () => {
    const r = results([{ name: 'a', status: 'failed', cases: [], message: 'Cannot find module x' }])
    const s = summarize(r)
    expect(s.ok).toBe(false)
    expect(s.failed).toBe(1)
    expect(s.reason).toMatch(/failed to run/)
    expect(s.failures[0].message).toContain('Cannot find module')
  })

  it.each([
    ['success is false', { success: false }],
    ['success is missing', { success: undefined }],
    ['numFailedTests disagrees', { numFailedTests: 1 }],
    ['numPassedTests disagrees', { numPassedTests: 5 }],
    ['numTotalTests disagrees', { numTotalTests: 9 }],
    ['numRuntimeErrorTestSuites is set', { numRuntimeErrorTestSuites: 1 }],
    ['a count field is missing', { numPendingTests: undefined }],
  ])('not ok when %s', (_n, over) => {
    const s = summarize(results([{ name: 'a', status: 'passed', cases: ['passed'] }], over))
    expect(s.ok).toBe(false)
    expect(s.reason).toBeTruthy()
  })

  it('an unknown case status or suite status is a failure', () => {
    const r = results([{ name: 'a', status: 'passed', cases: ['passed'] }])
    r.testResults[0].assertionResults[0].status = 'weird'
    expect(summarize(r).ok).toBe(false)
    const r2 = results([{ name: 'a', status: 'mystery', cases: ['passed'] }])
    expect(summarize(r2).ok).toBe(false)
  })

  it('zero tests fail unless passWithNoTests is set', () => {
    const empty = results([])
    expect(summarize(empty).ok).toBe(false)
    expect(summarize(empty).reason).toMatch(/no tests/)
    expect(summarize(empty, { passWithNoTests: true })).toMatchObject({ ok: true, total: 0 })
  })

  it.each([[null], [undefined], [[]], ['x'], [{}], [{ testResults: 'no' }]])(
    'not ok for a malformed file (%j)',
    (j) => {
      const s = summarize(j)
      expect(s.ok).toBe(false)
      expect(s.failed).toBe(1)
      expect(s.reason).toMatch(/results/)
    },
  )

  it('reads the recorded real Jest 30 samples', () => {
    const mixed = summarize(sample('mixed-with-runtime-error.json'))
    expect(mixed).toMatchObject({ ok: false, passed: 1, skipped: 1, todo: 1 })
    expect(mixed.failed).toBe(2) // the failing test and the suite that failed to run
    const pass = summarize(sample('passing.json'))
    expect(pass).toMatchObject({ ok: true, failed: 0 })
    expect(pass.passed).toBeGreaterThan(0)
    expect(summarize(sample('no-tests.json')).ok).toBe(false)
    expect(summarize(sample('no-tests.json'), { passWithNoTests: true }).ok).toBe(true)
  })

  it('withFailure turns an ok summary into a failed one with the reason', () => {
    const ok = summarize(results([{ name: 'a', status: 'passed', cases: ['passed'] }]))
    const bad = withFailure(ok, 'Jest exited 1 after all tests passed')
    expect(bad).toMatchObject({ ok: false, failed: 1, total: 2, reason: 'Jest exited 1 after all tests passed' })
    expect(ok.ok).toBe(true) // pure
    expect(failedRun('no results file').ok).toBe(false)
  })
})

describe('toJunitSuite', () => {
  it('counts match the summary and failures carry the message, escaped', () => {
    const s = summarize(
      results([{ name: 'a<b>.ts', status: 'failed', cases: ['passed', 'failed', 'skipped', 'todo'] }]),
    )
    const x = toJunitSuite(s, { jestVersion: '30.5.2' })
    expect(x).toContain('<testsuite name="brighttest.ts" tests="4" failures="1" skipped="2">')
    expect(x).toContain('name="brighttest.lane" value="ts"')
    expect(x).toContain('name="jest.version" value="30.5.2"')
    expect(x).toContain('classname="a&lt;b&gt;.ts"')
    expect(x).toContain('boom')
    expect((x.match(/<testcase /g) || []).length).toBe(4)
    expect((x.match(/<failure/g) || []).length).toBe(1)
    expect((x.match(/<skipped\/>/g) || []).length).toBe(2)
  })
})

describe('normalizeLcov', () => {
  const proj = '/work/app'
  it('makes SF relative to the project dir and leaves outside paths absolute', () => {
    const t =
      'TN:\nSF:/work/app/src/a.ts\nDA:1,1\nLF:1\nLH:1\nend_of_record\nSF:/other/b.ts\nend_of_record\nSF:src/c.ts\nend_of_record\n'
    const o = normalizeLcov(t, proj)
    expect(o).toContain('SF:src/a.ts\n')
    expect(o).toContain('SF:/other/b.ts\n')
    expect(o).toContain('SF:src/c.ts\n')
    expect(o).toContain('DA:1,1\nLF:1\nLH:1')
  })
  it('resolves .. against the project dir and never emits a .. segment', () => {
    const o = normalizeLcov('SF:src/../lib/x.ts\nend_of_record\nSF:../up/y.ts\nend_of_record\n', proj)
    expect(o).toContain('SF:lib/x.ts\n')
    expect(o).toContain('SF:/work/up/y.ts\n')
  })
  it('turns backslashes into forward slashes', () => {
    expect(normalizeLcov('SF:C:\\w\\app\\src\\a.ts\nend_of_record\n', 'C:\\w\\app')).toContain('SF:src/a.ts\n')
  })
})

// ---- seeded property test ----------------------------------------------------------------------------------------
const SEED = 20261221
function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const pick = (r, xs) => xs[Math.floor(r() * xs.length)]
const int = (r, n) => Math.floor(r() * n)

function genResults(r) {
  const nSuites = int(r, 5)
  const suites = []
  for (let i = 0; i < nSuites; i++) {
    const nCases = int(r, 6)
    const cases = Array.from({ length: nCases }, () =>
      pick(r, ['passed', 'passed', 'passed', 'failed', 'pending', 'todo']),
    )
    const broken = r() < 0.15
    const status = broken
      ? 'failed'
      : cases.includes('failed')
        ? 'failed'
        : pick(r, ['passed', 'passed', 'skipped', 'focused'])
    suites.push({
      name: `/p/s${i}.test.ts`,
      status,
      cases: broken ? [] : cases,
      message: broken ? 'Test suite failed to run' : '',
    })
  }
  const res = results(suites)
  if (r() < 0.3) {
    const key = pick(r, [
      'success',
      'numTotalTests',
      'numPassedTests',
      'numFailedTests',
      'numPendingTests',
      'numTodoTests',
      'numRuntimeErrorTestSuites',
    ])
    res[key] = key === 'success' ? !res.success : res[key] + 1 + int(r, 3)
  }
  return res
}

const xmlCount = (x, re) => (x.match(re) || []).length

describe(`property: summarize and toJunitSuite (seed ${SEED}, 500 cases)`, () => {
  it('I1-I4 hold', () => {
    const r = rng(SEED)
    for (let n = 0; n < 500; n++) {
      const res = genResults(r)
      const passWith = r() < 0.5
      const where = `seed ${SEED}, case ${n}, input ${JSON.stringify(res)}`
      const s = summarize(res, { passWithNoTests: passWith })
      const cases = s.cases
      const bad = cases.some((c) => c.status === 'failed')
      // I1
      if (s.ok) {
        expect(bad, where).toBe(false)
        expect(res.success, where).toBe(true)
        expect(res.numPassedTests, where).toBe(s.passed)
        expect(res.numFailedTests, where).toBe(0)
        expect(res.numRuntimeErrorTestSuites, where).toBe(0)
        expect(res.numTotalTests, where).toBe(s.total)
        expect(s.total > 0 || passWith, where).toBe(true)
      }
      // I2
      const failedCase = res.testResults.some((t) => t.assertionResults.some((a) => a.status === 'failed'))
      const runtimeSuite = res.testResults.some((t) => t.status === 'failed')
      const mismatch =
        res.success !== true ||
        res.numFailedTests !== 0 ||
        res.numRuntimeErrorTestSuites !== 0 ||
        res.numPassedTests !== s.passed
      if (failedCase || runtimeSuite || mismatch) expect(s.ok, where).toBe(false)
      if (!s.ok) expect(typeof s.reason, where).toBe('string')
      // I3
      expect(s.passed + s.failed + s.skipped + s.todo, where).toBe(s.total)
      expect(s.total, where).toBe(cases.length)
      // I4
      const x = toJunitSuite(s, { jestVersion: '30' })
      expect(x, where).toContain(`tests="${s.total}" failures="${s.failed}"`)
      expect(xmlCount(x, /<testcase /g), where).toBe(s.total)
      expect(xmlCount(x, /<failure[ >]/g), where).toBe(s.failed)
    }
  })

  it('I5: normalizeLcov is idempotent, has no .. segment and keeps LH <= LF', () => {
    const r = rng(SEED + 1)
    const proj = '/work/app'
    const segs = ['src', 'lib', '..', '.', 'a', 'b.ts', 'c.tsx']
    for (let n = 0; n < 500; n++) {
      let text = ''
      const files = 1 + int(r, 4)
      for (let f = 0; f < files; f++) {
        const parts = Array.from({ length: 1 + int(r, 5) }, () => pick(r, segs))
        parts.push('f.ts')
        const form = pick(r, ['abs-in', 'abs-out', 'rel'])
        const sf =
          form === 'rel'
            ? parts.join('/')
            : form === 'abs-in'
              ? `${proj}/${parts.join('/')}`
              : `/elsewhere/${parts.join('/')}`
        const lf = int(r, 20)
        const lh = int(r, lf + 1)
        text += `TN:\nSF:${sf}\nDA:1,1\nLF:${lf}\nLH:${lh}\nend_of_record\n`
      }
      const where = `seed ${SEED + 1}, case ${n}, input ${JSON.stringify(text)}`
      const once = normalizeLcov(text, proj)
      expect(normalizeLcov(once, proj), where).toBe(once)
      for (const m of once.matchAll(/^SF:(.*)$/gm)) {
        expect(m[1].split('/'), where).not.toContain('..')
        expect(m[1], where).not.toContain('\\')
      }
      const lfs = [...once.matchAll(/^LF:(\d+)$/gm)].map((m) => +m[1])
      const lhs = [...once.matchAll(/^LH:(\d+)$/gm)].map((m) => +m[1])
      lhs.forEach((v, i) => expect(v <= lfs[i], where).toBe(true))
    }
  })
})
