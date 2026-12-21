'use strict'
// The TypeScript lane (`brighttest ts`): spawn the project's own Jest as a child process on the project's own Node,
// read its `--json --outputFile` results, and report them next to the BrightScript lanes (ADR 0075). brighttest does
// not install, import or configure Jest. Exit codes: 0 pass, 1 any failure (fail closed, see lib/jest-results.js),
// 2 usage or setup error (no project, Jest not found, Node not runnable), 3 coverage asked for and the LCOV missing.
const fs = require('fs')
const path = require('path')
const { spawnTracked } = require('./proc')
const { palette } = require('./reporter')
const { resolveTsConfig } = require('./config')
const { summarize, toJunitSuite, normalizeLcov, withFailure, failedRun, firstLines } = require('./jest-results')
const { mergeExit } = require('./shards')

const DEFAULT_TS_LCOV = 'coverage/ts/lcov.info'
const SDK_NODE_MAJOR = 24 // @roku-sdk/* packages declare engines.node >= 24
const NODE_PROBE_MS = 15000
const PREFIX = '[ts] '

/** A setup problem: the lane ends with exit code 2 and this one-line message. */
class TsLaneError extends Error {
  constructor(message) {
    super(message)
    this.name = 'TsLaneError'
  }
}

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null // missing or not JSON: the caller treats it as "no signal"
  }
}

const listsJest = (pkg) => Boolean(pkg && Object.assign({}, pkg.dependencies, pkg.devDependencies).jest)
const CONFIG_FILE = /^roku-config\.(ts|js|mjs|cjs)$/

function looksLikeProject(dir) {
  if (listsJest(readJson(path.join(dir, 'package.json')))) return true
  try {
    return fs.readdirSync(dir).some((n) => CONFIG_FILE.test(n))
  } catch {
    return false // unreadable folder: not a candidate
  }
}

/** The folder Jest runs in: `ts.projectDir`, else the first of rootDir and its parent that looks like a TS project. */
function resolveProjectDir(cfg, ts, cwd) {
  if (ts.projectDir) {
    const dir = path.resolve(cwd, ts.projectDir)
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory())
      throw new TsLaneError(`ts.projectDir ${ts.projectDir} is not a folder`)
    return dir
  }
  const found = [cfg.rootDir, path.dirname(cfg.rootDir)].find(looksLikeProject)
  if (!found) throw new TsLaneError(`no TypeScript project found next to ${cfg.rootDir}; set ts.projectDir`)
  return found
}

/** Jest's bin script and version, looked up from the project folder (never from brighttest's own node_modules). */
function findJest(projectDir) {
  try {
    const bin = require.resolve('jest/bin/jest', { paths: [projectDir] })
    const pkg = readJson(require.resolve('jest/package.json', { paths: [projectDir] }))
    return { bin, version: pkg && pkg.version ? String(pkg.version) : null }
  } catch {
    throw new TsLaneError(`Jest not found from ${projectDir}; install jest there or set ts.command`)
  }
}

let warnedNode = false
/** The project's Node version ("v24.1.0"), asked once per run. Throws TsLaneError when the command cannot run. */
async function nodeVersion(node, cwd, deps) {
  const r = await deps.spawn(node, ['--version'], { cwd, timeoutMs: NODE_PROBE_MS }).done
  const v = String(r.stdout).trim()
  if (r.error || r.status !== 0 || !/^v\d+\./.test(v))
    throw new TsLaneError(
      `cannot run ts.node "${node}" (${r.error ? r.error.code || r.error.message : `exit ${r.status}`})`,
    )
  return v
}

/** Where the Jest command comes from: `ts.command`, or the project's `jest` run by the project's Node. */
async function resolveCommand({ ts, projectDir, cwd }, deps) {
  if (ts.command) return { cmd: ts.command[0], lead: ts.command.slice(1), jestVersion: null, nodeVersion: null }
  const jest = findJest(projectDir)
  const version = await nodeVersion(ts.node, cwd, deps)
  const major = Number(/^v(\d+)/.exec(version)[1])
  if (major < SDK_NODE_MAJOR && !warnedNode) {
    warnedNode = true
    deps.err(
      `${PREFIX}note: ${ts.node} is ${version}; the @roku-sdk packages need Node ${SDK_NODE_MAJOR} or newer. Running Jest anyway.\n`,
    )
  }
  return { cmd: ts.node, lead: [jest.bin], jestVersion: jest.version, nodeVersion: version }
}

const hasFlag = (args, name) => args.some((a) => a === name || a.startsWith(`${name}=`))

/** The Jest arguments: the project's own first, then the ones the lane needs to read the results back. */
function jestArgs({ ts, extra, resultsFile, coverageDir }) {
  const args = [
    ...(ts.jestConfig ? ['--config', ts.jestConfig] : []),
    ...ts.args,
    '--json',
    '--outputFile',
    resultsFile,
  ]
  if (coverageDir) args.push('--coverage', '--coverageDirectory', coverageDir)
  return [...args, ...extra]
}

// Streams a child's output to stderr, one prefixed line at a time.
function lineStreamer(write) {
  let rest = ''
  const emit = (line) => write(`${PREFIX}${line}\n`)
  return {
    push(chunk) {
      const lines = (rest + chunk).split(/\r\n|\r|\n/)
      rest = lines.pop()
      lines.forEach(emit)
    },
    flush() {
      if (rest) emit(rest)
      rest = ''
    },
  }
}

// The summary of one finished Jest process, fail closed.
function readOutcome(r, { resultsFile, timeoutSec, passWithNoTests }) {
  if (r.timedOut) return failedRun(`Jest did not finish within ${timeoutSec}s and was killed`)
  if (r.error) throw new TsLaneError(`cannot run the Jest command (${r.error.code || r.error.message})`)
  let json
  if (!fs.existsSync(resultsFile)) {
    const hint = r.status === 1 ? ' (no tests found, or a Jest configuration error: see the [ts] output above)' : ''
    return failedRun(`Jest exited ${r.status === null ? `by ${r.signal}` : r.status} and wrote no results file${hint}`)
  }
  try {
    json = JSON.parse(fs.readFileSync(resultsFile, 'utf8'))
  } catch {
    return failedRun('the Jest results file is not valid JSON')
  }
  const summary = summarize(json, { passWithNoTests })
  if (r.status !== 0 && summary.ok)
    return withFailure(
      summary,
      `Jest exited ${r.status === null ? `by ${r.signal}` : r.status} after all tests passed (coverage threshold or reporter error)`,
    )
  return summary
}

/** The LCOV Jest wrote, normalized, or null when it wrote none. */
function readCoverage(coverageDir, projectDir) {
  const file = path.join(coverageDir, 'lcov.info')
  return fs.existsSync(file) ? normalizeLcov(fs.readFileSync(file, 'utf8'), projectDir) : null
}

/**
 * Runs the project's Jest once.
 * @param {*} cfg loaded brighttest config
 * @param {{ coverage?: boolean, timeout?: number | string | null, jestArgs?: string[], cwd?: string }} opts
 * @param {{ spawn?: Function, err?: (s: string) => void }} [deps]
 * @returns {Promise<{ summary: *, lcovText: string | null, junitSuite: string, jestVersion: string | null,
 *   nodeVersion: string | null, projectDir: string, code: number }>} code is 0, 1 or 3; setup problems throw TsLaneError
 */
async function runJest(cfg, opts = {}, deps = {}) {
  const d = { spawn: spawnTracked, err: (s) => process.stderr.write(s), ...deps }
  const cwd = opts.cwd || process.cwd()
  const ts = resolveTsConfig(cfg)
  const projectDir = resolveProjectDir(cfg, ts, cwd)
  const command = await resolveCommand({ ts, projectDir, cwd }, d)
  const extra = opts.jestArgs || []
  const timeoutSec = opts.timeout ? Number(opts.timeout) : ts.timeoutSec
  fs.mkdirSync(cfg.stagingDir, { recursive: true })
  const staging = fs.mkdtempSync(path.join(cfg.stagingDir, 'ts-'))
  try {
    const resultsFile = path.join(staging, 'results.json')
    const coverageDir = opts.coverage ? path.join(staging, 'coverage') : null
    const args = [...command.lead, ...jestArgs({ ts, extra, resultsFile, coverageDir })]
    const stream = lineStreamer(d.err)
    const { done } = d.spawn(command.cmd, args, {
      cwd: projectDir,
      timeoutMs: timeoutSec * 1000,
      onData: (s) => stream.push(s),
    })
    const r = await done
    stream.flush()
    const passWithNoTests = hasFlag([...ts.args, ...extra], '--passWithNoTests')
    const summary = readOutcome(r, { resultsFile, timeoutSec, passWithNoTests })
    const lcovText = coverageDir ? readCoverage(coverageDir, projectDir) : null
    const testCode = summary.ok ? 0 : 1
    const code = mergeExit([testCode, coverageDir && lcovText === null ? 3 : 0])
    return {
      summary,
      lcovText,
      junitSuite: toJunitSuite(summary, { jestVersion: command.jestVersion }),
      jestVersion: command.jestVersion,
      nodeVersion: command.nodeVersion,
      projectDir,
      code,
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
}

const MARK = { passed: '✓', failed: '✗', skipped: '-', todo: '○' }

/** Prints the TypeScript summary block: one line per case, failures with their message, then the count line. */
function printSummary(result, { color, write = (s) => process.stdout.write(s) } = {}) {
  const c = palette(color)
  const { summary, projectDir, jestVersion, nodeVersion } = result
  const where = [
    jestVersion ? `Jest ${jestVersion}` : 'Jest',
    nodeVersion ? `node ${nodeVersion.replace(/^v/, '')}` : null,
    projectDir,
  ]
  write(`brighttest: TypeScript (${where.filter(Boolean).join(', ')})\n`)
  let file = null
  for (const t of summary.cases) {
    if (t.file !== file) write(`  ${c.bold(path.relative(projectDir, t.file) || t.file || 'Jest')}\n`)
    file = t.file
    const tint = { passed: c.green, failed: c.red, skipped: c.grey, todo: c.grey }[t.status]
    write(`    ${tint(MARK[t.status])} ${t.name}\n`)
  }
  for (const f of summary.failures) {
    write(`\n  ${c.red('FAIL')} ${f.file ? path.relative(projectDir, f.file) : 'Jest run'}: ${f.name}\n`)
    if (f.message) write(firstLines(f.message).replace(/^/gm, '    ') + '\n')
  }
  const parts = [`${summary.passed} passed`, `${summary.failed} failed`]
  if (summary.skipped) parts.push(`${summary.skipped} skipped`)
  if (summary.todo) parts.push(`${summary.todo} todo`)
  write(`\n  TypeScript: ${parts.join(', ')}\n`)
  if (!summary.ok && summary.reason) write(`  ${c.red('TypeScript failed')}: ${summary.reason}\n`)
}

/**
 * Adds `suite` to the JUnit file the BrightScript lane wrote, after its suites. A missing file gets a document with
 * only this suite. Returns an error message or null.
 */
function appendJunitSuite(file, suite) {
  const target = path.resolve(file)
  if (!fs.existsSync(target)) return writeFileSafe(file, xmlDoc(suite))
  let text
  try {
    text = fs.readFileSync(target, 'utf8')
  } catch (e) {
    return e.message
  }
  const end = text.lastIndexOf('</testsuites>')
  if (end < 0) return 'the existing file has no </testsuites> to add the brighttest.ts suite to'
  return writeFileSafe(file, text.slice(0, end) + suite + text.slice(end))
}

const xmlDoc = (suite) => `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n${suite}</testsuites>\n`

/** Writes `text` to `file`, making its folder. Returns an error message or null. */
function writeFileSafe(file, text) {
  try {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true })
    fs.writeFileSync(path.resolve(file), text)
    return null
  } catch (e) {
    return e.message
  }
}

/**
 * `brighttest ts`: run Jest, print the summary and the TypeScript coverage table, write --junit and --ts-lcov.
 * @param {*} cfg @param {{ coverage?: boolean, junit?: string | null, appendJunit?: boolean, tsLcov?: string | null, timeout?: *, jestArgs?: string[] }} opts
 * @returns {Promise<number>} the exit code
 */
async function run(cfg, opts = {}, deps = {}) {
  const log = deps.err || ((s) => process.stderr.write(s))
  let result
  try {
    result = await runJest(cfg, opts, deps)
  } catch (e) {
    if (!(e instanceof TsLaneError) && !(e && e.name === 'ConfigError')) throw e
    log(`[brighttest ts] ${e.message}\n`)
    return 2
  }
  const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR
  printSummary(result, { color })
  let code = result.code
  if (opts.coverage) {
    if (result.lcovText === null)
      log(`[brighttest ts] Jest wrote no lcov.info; add "lcov" to coverageReporters in the Jest config\n`)
    else code = mergeExit([code, writeCoverage(result.lcovText, cfg, opts, color, log)])
  }
  if (opts.junit) {
    const bad = opts.appendJunit
      ? appendJunitSuite(opts.junit, result.junitSuite)
      : writeFileSafe(opts.junit, xmlDoc(result.junitSuite))
    if (bad) {
      log(`[brighttest ts] could not write --junit ${opts.junit}: ${bad}\n`)
      code = mergeExit([code, 1])
    } else process.stdout.write(`\nJUnit report: ${opts.junit}\n`)
  }
  return code
}

// Writes the TypeScript LCOV and prints its table. Returns 0, or 1 when the file cannot be written.
function writeCoverage(lcovText, cfg, opts, color, log) {
  const dest = opts.tsLcov || DEFAULT_TS_LCOV
  const bad = writeFileSafe(dest, lcovText)
  if (bad) {
    log(`[brighttest ts] could not write --ts-lcov ${dest}: ${bad}\n`)
    return 1
  }
  require('./coverage-report').printCoverageTable(lcovText, cfg, color, { title: 'Coverage: TypeScript' })
  process.stdout.write(`\n  LCOV: ${dest}\n`)
  return 0
}

module.exports = {
  run,
  runJest,
  printSummary,
  appendJunitSuite,
  resolveProjectDir,
  jestArgs,
  TsLaneError,
  DEFAULT_TS_LCOV,
  _resetNodeWarning: () => (warnedNode = false),
}
