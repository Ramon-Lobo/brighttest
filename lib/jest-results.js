'use strict'
// Pure helpers for the TypeScript lane (`brighttest ts`): read the results file of the project's own Jest
// (`jest --json --outputFile`), decide pass or fail, write a JUnit suite and normalize Jest's LCOV paths. No process
// or file access here; lib/ts-lane.js does the spawning and reading.
//
// Fail closed: the summary is `ok` only when every rule of the design holds (see summarize). Anything unexpected in the
// file is a failure with a one-line reason, never a green default.

const { esc } = require('./e2e/junit')

// Jest case status -> our status. Anything not listed (a status this code does not know) counts as a failure.
const CASE_STATUS = {
  passed: 'passed',
  failed: 'failed',
  pending: 'skipped',
  skipped: 'skipped',
  disabled: 'skipped',
  todo: 'todo',
}
// A suite status that is not a failure. Observed with Jest 30.5: `passed`, `failed`, `skipped` (all tests skipped) and
// `focused` (a file that mixes executed and skipped/todo tests).
const SUITE_OK = new Set(['passed', 'skipped', 'pending', 'focused'])
const MESSAGE_LINES = 20
// Jest counts a skipped/disabled/pending case in numPendingTests.
const COUNT_FIELDS = [
  ['numTotalTests', 'total'],
  ['numPassedTests', 'passed'],
  ['numFailedTests', 'failedCases'],
  ['numPendingTests', 'skipped'],
  ['numTodoTests', 'todo'],
]

const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '')
const firstLines = (text, n = MESSAGE_LINES) =>
  stripAnsi(text)
    .split(/\r\n|\r|\n/)
    .slice(0, n)
    .join('\n')
    .trimEnd()
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

function emptySummary() {
  return { passed: 0, failed: 0, skipped: 0, todo: 0, total: 0, cases: [], failures: [], ok: false, reason: null }
}

function addCase(sum, c) {
  sum.cases.push(c)
  sum[{ passed: 'passed', failed: 'failed', skipped: 'skipped', todo: 'todo' }[c.status]]++
  sum.total++
  if (c.status === 'failed') sum.failures.push({ file: c.file, name: c.name, message: c.message })
}

const syntheticCase = (file, name, message) => ({
  file,
  name,
  status: 'failed',
  message: firstLines(message),
  synthetic: true,
})

/** A summary for a run that produced no usable results: one failing case carrying the reason. */
function failedRun(reason) {
  const sum = emptySummary()
  addCase(sum, syntheticCase('', 'Jest run', reason))
  sum.reason = reason
  return sum
}

/** A copy of `summary` that is not ok, with one more failing case carrying `reason`. */
function withFailure(summary, reason) {
  const sum = { ...summary, cases: [...summary.cases], failures: [...summary.failures] }
  addCase(sum, syntheticCase('', 'Jest run', reason))
  sum.ok = false
  sum.reason = summary.ok || !summary.reason ? reason : summary.reason
  return sum
}

function readSuite(sum, tally, suite) {
  const file = String(suite.name || '')
  const results = Array.isArray(suite.assertionResults) ? suite.assertionResults : []
  let failedCases = 0
  for (const a of results) {
    const status = CASE_STATUS[a && a.status] || 'failed'
    const name = String((a && (a.fullName || a.title)) || '(unnamed test)')
    const message = CASE_STATUS[a && a.status]
      ? [].concat((a && a.failureMessages) || []).join('\n')
      : `unknown test status ${JSON.stringify(a && a.status)}`
    addCase(sum, { file, name, status, message: status === 'failed' ? firstLines(message) : '' })
    if (status === 'failed') failedCases++
  }
  tally.failedCases += failedCases
  tally.realCases += results.length
  const bad = !SUITE_OK.has(suite.status)
  if (bad && failedCases === 0) {
    tally.runtimeSuites++
    const why =
      suite.status === 'failed'
        ? suite.message || 'test suite failed to run'
        : `unknown suite status ${JSON.stringify(suite.status)}`
    addCase(sum, syntheticCase(file, '(test suite failed to run)', String(why)))
  }
}

// The first rule that fails, as one line; null when all hold.
function firstReason(sum, tally, json, passWithNoTests) {
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`
  if (tally.failedCases) return `${plural(tally.failedCases, 'test')} failed`
  if (tally.runtimeSuites) return `${plural(tally.runtimeSuites, 'test suite')} failed to run`
  if (json.success !== true) return 'Jest reported success: false'
  if (json.numFailedTests !== 0 || json.numRuntimeErrorTestSuites !== 0)
    return `Jest counted failures its results do not list (numFailedTests ${json.numFailedTests}, numRuntimeErrorTestSuites ${json.numRuntimeErrorTestSuites})`
  const real = { ...sum, total: tally.realCases, failedCases: tally.failedCases }
  for (const [field, own] of COUNT_FIELDS) {
    if (!Number.isInteger(json[field])) return `results are missing ${field}`
    if (json[field] !== real[own])
      return `Jest's ${field} (${json[field]}) disagrees with its test results (${real[own]})`
  }
  if (tally.realCases === 0 && !passWithNoTests) return 'no tests ran (pass --passWithNoTests to allow this)'
  return null
}

/**
 * @param {*} json parsed Jest results (`--json`)
 * @param {{ passWithNoTests?: boolean }} [opts]
 * @returns {{ passed: number, failed: number, skipped: number, todo: number, total: number,
 *   cases: Array<{ file: string, name: string, status: string, message: string }>,
 *   failures: Array<{ file: string, name: string, message: string }>, ok: boolean, reason: string | null }}
 *   ok only when: success is true, no failed case, no suite failed to run, Jest's own counts agree with the cases, and
 *   at least one test ran unless passWithNoTests. `failed` counts failed cases and suites that failed to run.
 */
function summarize(json, opts = {}) {
  if (!isObject(json) || !Array.isArray(json.testResults)) return failedRun('results are not a Jest results object')
  const sum = emptySummary()
  const tally = { failedCases: 0, realCases: 0, runtimeSuites: 0 }
  for (const suite of json.testResults) {
    if (isObject(suite)) readSuite(sum, tally, suite)
    else addCase(sum, syntheticCase('', '(unreadable suite entry)', 'a testResults entry is not an object'))
  }
  const reason = firstReason(sum, tally, json, Boolean(opts.passWithNoTests))
  const out = { ...sum }
  if (reason === null) return { ...out, ok: true, reason: null }
  if (out.failed === 0) addCase(out, syntheticCase('', 'Jest run', reason))
  return { ...out, ok: false, reason }
}

/** The `<testsuite name="brighttest.ts">` element (no XML prolog) for a summary. */
function toJunitSuite(summary, opts = {}) {
  let body = ''
  for (const c of summary.cases) {
    const attrs = `classname="${esc(c.file)}" name="${esc(c.name)}"`
    if (c.status === 'failed')
      body += `    <testcase ${attrs}><failure message="${esc(c.message.split('\n')[0] || 'failed')}">${esc(c.message)}</failure></testcase>\n`
    else if (c.status === 'passed') body += `    <testcase ${attrs}/>\n`
    else body += `    <testcase ${attrs}><skipped/></testcase>\n`
  }
  const version = opts.jestVersion ? `<property name="jest.version" value="${esc(opts.jestVersion)}"/>` : ''
  return (
    `  <testsuite name="brighttest.ts" tests="${summary.total}" failures="${summary.failed}" skipped="${summary.skipped + summary.todo}">\n` +
    `    <properties><property name="brighttest.lane" value="ts"/>${version}</properties>\n` +
    body +
    `  </testsuite>\n`
  )
}

const DRIVE = /^[A-Za-z]:\//

/**
 * LCOV text with every `SF:` path made relative to `projectDir` (forward slashes); a path outside it stays absolute.
 * Relative paths are resolved against `projectDir` first, so the output never has a `..` segment. Other lines are kept
 * as they are. Applying it twice gives the same text.
 */
function normalizeLcov(text, projectDir) {
  const base = lexical(String(projectDir).replace(/\\/g, '/'))
  return String(text)
    .split(/(\r\n|\r|\n)/)
    .map((line) => (line.startsWith('SF:') ? `SF:${relativize(line.slice(3).trim(), base)}` : line))
    .join('')
}

// Collapses `.` and `..` segments without touching the file system. A `..` above the root is dropped.
function lexical(p) {
  const drive = DRIVE.test(p) ? p.slice(0, 2) : ''
  const abs = drive || p.startsWith('/')
  const out = []
  for (const seg of p.slice(drive.length).split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  return (drive || '') + (abs ? '/' : '') + out.join('/')
}

function relativize(sf, base) {
  const p = sf.replace(/\\/g, '/')
  const abs = p.startsWith('/') || DRIVE.test(p)
  const full = lexical(abs ? p : `${base}/${p}`)
  const prefix = base.endsWith('/') ? base : `${base}/`
  return full.startsWith(prefix) ? full.slice(prefix.length) : full
}

module.exports = { summarize, toJunitSuite, normalizeLcov, withFailure, failedRun, firstLines }
