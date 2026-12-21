// @ts-check
'use strict'
const { spawnTracked, killTree, onSignal } = require('./proc')
const fs = require('fs')
const path = require('path')
const { writeBsConfig, toEngineDeviceInfo, EngineHeapConfigError } = require('./config')
const { resolveHeapPlan, heapArgs, childEnv, describePlan } = require('./engine-heap')
const { resolveBin } = require('./tools')
const { engineBin, engineFor, enginePackageMain, supportsFlag, printBanner } = require('./engines')
const { extractLcov } = require('./device')
const {
  palette,
  makeReporter,
  settleCases,
  lineSplitter,
  printFailures,
  printLeftovers,
  parseSummary,
  laneFailures,
  treeCases,
  treeFailures,
} = require('./reporter')

// Headless scene runner: run the STOCK Rooibos scene runner on the brs-node simulator (SceneGraph
// enabled). This is how @SGNode node suites run headless, and — with coverage on — how real LCOV is
// produced with NO device.
//   lane 'headless-coverage' → coverage + LCOV (the --coverage lane)
//   lane 'headless-scene'    → coverage off (the default lane uses this when @SGNode specs are present)
// Streams lines to `onLine` as they arrive and captures the full output. brs-node doesn't self-exit, so
// we kill on the shutdown marker.
// Stream the bytes of `raw` past `readPos` (a byte offset) to the splitter, then flush its partial last line.
function flushUnread(raw, readPos, splitter) {
  if (!splitter) return
  if (raw.length > readPos) splitter.push(raw.subarray(readPos).toString('utf8'))
  splitter.flush()
}

// The scene lane runs through the engine CLI, which only takes the device identity when it has `--device-data`.
// Returns the extra argv for the engine, or [] (with a one-time warning) when the engine lacks the flag.
let warnedDeviceData = false
function deviceDataArgs(cfg, deps = {}) {
  if (!cfg.deviceInfo) return []
  let supported = false
  try {
    supported = supportsFlag((deps.engineFor || engineFor)('brsNode', cfg), 'device-data')
  } catch {
    /* unresolved: no flag */
  }
  if (supported) return ['--device-data', JSON.stringify(toEngineDeviceInfo(cfg.deviceInfo))]
  if (!warnedDeviceData) {
    warnedDeviceData = true
    process.stderr.write(
      '[brighttest] deviceInfo is set but this engine has no --device-data flag (a stock engine, or a patched one before 2.7.1-bt.1); the scene lane keeps the engine device identity (use @ramonlobo/brs-node 2.7.1-bt.1 or later)\n',
    )
  }
  return []
}

// The node argv that starts the engine on the staged package: heap flag (single-cap plan only), engine CLI, device data
// (when supported), package.
/** @param {{ cfg: object, brsCli: string, plan?: object, heapMb?: number, pkgPath: string, deps?: object, preload?: string }} o */
function engineArgv({ cfg, brsCli, plan = { mode: 'process', heapMb: 0 }, heapMb, pkgPath, deps, preload }) {
  if (heapMb) plan = { mode: 'process', heapMb }
  return [...heapArgs(plan), ...(preload ? ['--require', preload] : []), brsCli, ...deviceDataArgs(cfg, deps), pkgPath]
}

// Maps the staged location of a leftover back to the project's .bs file and line, from the source maps next to the staged
// files (written only when the engine reports locations). Null without a log path, so printing falls back to the staged one.
function leftoverLocate(cfg, logPath) {
  if (!logPath) return null
  return require('./source-locate').locator(path.join(path.dirname(logPath), 'build'), cfg.rootDir)
}

function buildAndRun(cfg, opts, lane = 'headless-coverage', onLine) {
  require('./rsg2').noteHeadless(cfg.rootDir, console.error, { tsHost: !!opts.tsHost })
  printBanner(cfg)
  const { bsconfigPath, pkgPath } = writeBsConfig(cfg, lane, {
    excludeNodeSpecs: !!opts.noSgnode,
    ...(opts._instrument ? { instrument: opts._instrument } : opts._net ? { net: opts._net } : {}),
  })

  if (onLine) process.stdout.write(palette(!!process.stdout.isTTY).dim('  building the test bundle…') + '\n')
  const bsc = resolveBin('brighterscript', 'bsc')
  const build = require('./bsc-build').runBsc(bsc, bsconfigPath)
  if (!build.ok || !fs.existsSync(pkgPath)) {
    return Promise.resolve({ output: build.stdout + build.stderr, built: false })
  }

  const brsCli = engineBin('brsNode', cfg)
  // --ts-host: a generated module next to the staged package loads the TypeScript host extension into the engine threads.
  const preload = opts._tsHost
    ? require('./rsg2-host/ts-host').writePreload({
        dir: path.dirname(pkgPath),
        engineMain: enginePackageMain('brsNode', cfg),
        bundlePath: opts._tsHost.bundlePath,
      })
    : undefined
  const timeoutMs = (opts.timeout || 900) * 1000
  // A large SceneGraph suite holds a lot of live data; the single brs-node process can exhaust V8's
  // default heap right at finalization. Give the child a roomy heap so the run completes.
  const plan = resolveHeapPlan(cfg, { maxHeapMb: opts.maxHeapMb, coverage: opts.coverage === true })
  return new Promise((resolve) => {
    // Redirect the child's stdout/stderr to a file (a pipe throttles the fast, high-volume child on
    // backpressure). Poll the file for newly-appended bytes both to stream progress and to detect the
    // completion marker.
    const logPath = path.join(path.dirname(pkgPath), 'run-output.log')
    const fd = fs.openSync(logPath, 'w')
    const { child, done: exited } = spawnTracked(
      process.execPath,
      engineArgv({ cfg, brsCli, plan, pkgPath, preload }),
      {
        stdio: ['ignore', fd, fd],
        guard: true,
        ...(plan.mode === 'isolates' ? { env: childEnv(plan) } : {}),
      },
    )
    const splitter = onLine ? lineSplitter(onLine) : null
    let done = false
    let readPos = 0
    let tail = ''
    const finish = (killReason, exit) => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearInterval(poll)
      killTree(child)
      try {
        fs.closeSync(fd)
      } catch (e) {
        /* already closed */
      }
      let raw = Buffer.alloc(0)
      try {
        raw = fs.readFileSync(logPath)
      } catch (e) {
        /* nothing written */
      }
      const output = raw.toString('utf8')
      // An engine that dies right away (a crash) can exit before the next poll: stream what was never read.
      flushUnread(raw, readPos, splitter)
      resolve({ output, killReason, built: true, exit: exit || null, logPath })
    }
    const poll = setInterval(() => {
      try {
        const size = fs.statSync(logPath).size
        if (size > readPos) {
          const rfd = fs.openSync(logPath, 'r')
          const buf = Buffer.alloc(size - readPos)
          fs.readSync(rfd, buf, 0, buf.length, readPos)
          fs.closeSync(rfd)
          readPos = size
          const s = buf.toString()
          if (splitter) splitter.push(s)
          if ((tail + s).includes('[Rooibos Shutdown]')) finish(null)
          tail = s.slice(-32)
        }
      } catch (e) {
        /* file not ready yet */
      }
    }, 200)
    const timer = setTimeout(() => finish('timeout'), timeoutMs)
    // The exit status only matters when the child ended on its own: a run we stopped at the Shutdown marker was killed by us.
    exited.then((r) => (r.error ? finish('spawn-error') : finish(null, { code: r.status, signal: r.signal })))
  })
}

// The line printed when the run is cut short by a signal. Written synchronously: the process is about to die.
/** @param {string} sig @param {string} label @param {{passed: number, failed: number}} state @param {boolean} [coverage] */
function interruptedLine(sig, label, state, coverage = true) {
  return `\nbrighttest (${label}): INTERRUPTED by ${sig}: ${state.passed} passed, ${state.failed} failed so far; the run did not finish${coverage ? ' and no LCOV was written' : ''}\n`
}
function writeInterrupted(sig, label, state, coverage) {
  try {
    fs.writeSync(2, interruptedLine(sig, label, state, coverage))
  } catch {
    /* stderr closed */
  }
}

async function run(cfg, opts) {
  // Net fixtures / --net-* flags / BTNet_ specs: run under the hub + proxy (headless.js), then come back with the context.
  if (!opts._net && !opts._instrument && require('./headless').instrumentWanted(cfg, opts)) {
    return require('./headless').runWithNet(cfg, opts, undefined, (ctx) => run(cfg, { ...opts, _instrument: ctx }))
  }
  try {
    resolveHeapPlan(cfg, { maxHeapMb: opts.maxHeapMb, coverage: opts.coverage === true, warn: () => {} })
  } catch (e) {
    if (e instanceof EngineHeapConfigError) {
      console.error(`[brighttest] ${e.message}`)
      return 2
    }
    throw e
  }
  if (opts.tsHost && !opts._tsHost) {
    try {
      opts = { ...opts, _tsHost: { bundlePath: require('./rsg2-host/ts-host').resolveBundlePath(cfg.rootDir) } }
    } catch (e) {
      if (!(e instanceof require('./rsg2-host/ts-host').TsHostConfigError)) throw e
      console.error(`[brighttest] ${e.message}`)
      return 2
    }
  }
  const coverage = opts.coverage === true
  const lane = coverage ? 'headless-coverage' : 'headless-scene'
  const color = !!process.stdout.isTTY
  const reporter = makeReporter(cfg, color)
  // A SIGTERM/SIGINT/SIGHUP to this process ends the run through lib/proc.js (which reaps the engine and re-raises the
  // signal): say how far it got first, so the log keeps the tally.
  const removeHook = onSignal((sig) =>
    writeInterrupted(sig, coverage ? 'headless coverage' : 'headless', reporter.state, coverage),
  )
  let result
  try {
    result = await buildAndRun(cfg, opts, lane, reporter.onLine)
  } finally {
    removeHook()
  }
  const { output, killReason, built, exit, logPath } = result
  if (!built) {
    process.stderr.write(output)
    console.error(`\n[brighttest] ${coverage ? 'coverage' : 'scene'} build failed`)
    return 1
  }
  settleCases(reporter, output)
  const code = report({ out: output, cfg, opts, killReason, coverage, state: reporter.state, color, exit, logPath })
  // The host disables itself after an error and the app goes on: show what it said (the engine log is not printed), and
  // never let a green run hide it.
  const hostErrors = opts._tsHost ? output.split(/\r\n|\r|\n/).filter((l) => TS_HOST_ERROR.test(l)) : []
  if (hostErrors.length) {
    console.error(hostErrors.join('\n'))
    if (code === 0) {
      console.error('[brighttest] --ts-host: the TypeScript host reported an error (see above); the run is failed.')
      return 1
    }
  }
  return code
}
const TS_HOST_ERROR = /\[brighttest\] ts-host error \(/

// The engine log line that names the failure of the coverage handover, or ''.
// Rooibos prints "Saving unprocessed code cov events..." when the tests are done and it hands the coverage model to the
// scene. A crash after that line (for example a render-thread rendezvous timeout on a very large model, or a worker
// heap overflow) is not a test failure.
const HEAP_OOM = /heap out of memory|reaching memory limit/i
// A worker (or the engine process) that ran out of heap at any point of the run.
const ENGINE_OOM = /ERR_WORKER_OUT_OF_MEMORY|JS heap out of memory|heap out of memory|reaching memory limit/i
function coverageHandoverCrash(out) {
  const lines = out.split(/\r\n|\r|\n/)
  const at = lines.findIndex((l) => /Saving unprocessed code cov events/.test(l))
  if (at < 0) return ''
  const rest = lines.slice(at + 1)
  const hit =
    rest.find((l) => /Rendezvous timeout|CodeCoverage\.brs\(\d+/.test(l)) ||
    rest.find((l) => HEAP_OOM.test(l)) ||
    rest.find((l) => /\[EXIT_[A-Z_]+\]/.test(l))
  return hit ? hit.trim() : ''
}

// Drops the LCOV records of the injected instrument runtime (source/bt/**, components/bt/**).
function dropToolRecords(text) {
  const records = text.split(/(?<=end_of_record\n)/).filter((r) => r.trim())
  const kept = records.filter((r) => {
    const m = /^SF:(.*)$/m.exec(r)
    return !(m && /(^|\/)(source|components)\/bt\//.test(m[1].replace(/\\/g, '/')))
  })
  return { text: kept.join(''), count: kept.length }
}

// Exit code of a headless coverage run whose tests all passed but whose coverage step failed (no LCOV). Not 1, so a
// CI job can tell "tests failed" from "coverage could not be produced".
const COVERAGE_STEP_EXIT = 3

// Print the failure summary + totals, write LCOV (+ optional JUnit), return an exit code. Per-test ✓/✗
// were already streamed live by the reporter; this only adds the summary at the end.
/**
 * @typedef {object} ReportArgs
 * @property {string} out collected engine output
 * @property {Record<string, any>} cfg
 * @property {Record<string, any>} opts
 * @property {string} [killReason] why the run was killed, if it was
 * @property {boolean} coverage coverage lane
 * @property {{cases: Array, passed: number, failed: number, startName?: string|null, startedAt?: string|null}} state streamed reporter state
 * @property {boolean} color
 * @property {{code: number|null, signal: string|null}} [exit] child exit status
 * @property {string} [logPath] engine output log file
 */
/** @param {ReportArgs} args */
function report({ out, cfg, opts, killReason, coverage, state, color, exit, logPath }) {
  const c = palette(color)
  const label = coverage ? 'headless coverage' : 'headless'
  const cases = state.cases
  // Prefer Rooibos's authoritative summary for the tally/exit code — the streamed per-test markers
  // undercount long-named tests (see parseSummary). Fall back to the streamed counts if it's absent.
  const summary = parseSummary(out)
  const passed = summary ? summary.passed : state.passed
  const lane = laneFailures(out, state.failed, cases)
  // A child that exits non-zero, or on a signal, before the Shutdown marker died mid-run: that is a crash, not a pass.
  const abnormalExit =
    exit && !/\[Rooibos Shutdown\]/.test(out) && (exit.signal || (exit.code != null && exit.code !== 0))
  const exitReason = abnormalExit
    ? exit.signal
      ? `process killed by ${exit.signal}`
      : `process exited with code ${exit.code}`
    : ''
  const exitCrash = abnormalExit
    ? {
        reason: exitReason,
        cases: [
          { name: 'run crashed', reason: `${exitReason} before the Shutdown marker; the results are incomplete` },
        ],
      }
    : null
  // Declared-vs-run: the summary declares `Total: N`; fewer results than that means tests never ran.
  const accounted = summary ? summary.passed + summary.failed + summary.crashed + summary.ignored : 0
  const ran = Math.max(cases.length, accounted, treeCases(out).length)
  const shortfall =
    summary && ran < summary.total
      ? {
          reason: `${ran} of ${summary.total} declared tests ran`,
          cases: [
            {
              name: 'run crashed',
              reason: `only ${ran} of ${summary.total} declared tests ran; the results are incomplete`,
            },
          ],
        }
      : null
  // Every test passed and the crash came after, while Rooibos handed the coverage model over: the coverage step failed, the tests did not.
  // A kill or abnormal exit after that marker counts too, even when the engine printed no crash line (a memory kill).
  const allPassed =
    coverage &&
    summary &&
    !shortfall &&
    summary.failed + summary.crashed === 0 &&
    state.failed === 0 &&
    !treeFailures(out).length
  const savedMarker = /Saving unprocessed code cov events/.test(out)
  const handoverLine = allPassed ? coverageHandoverCrash(out) || (savedMarker && abnormalExit ? exitReason : '') : ''
  const handoverCandidate =
    handoverLine && (lane.crash || abnormalExit || (exit && exit.code != null && exit.code !== 0)) ? handoverLine : ''
  // LCOV (coverage lane only). It is read first: a coverage step that left a complete LCOV record behind did not fail
  // for lack of one, so it keeps the crash path (and the exit 1) instead of the coverage-step code.
  let { text, count } = coverage ? extractLcov(out) : { text: '', count: 0 }
  const handover = handoverCandidate && !text ? handoverCandidate : ''
  const afterSaving = out.slice(Math.max(0, out.search(/Saving unprocessed code cov events/)))
  const heapOom = !!handover && HEAP_OOM.test(afterSaving)
  // The engine ran out of heap before the run finished (not in the coverage handover, which has its own report): the
  // test that was running is interrupted, not failed, and the tests that completed keep their own verdict.
  const heapLine = out.split(/\r\n|\r|\n/).find((l) => ENGINE_OOM.test(l))
  const midRunOom =
    !handover && !!heapLine && !/\[Rooibos Shutdown\]/.test(out) && (!!abnormalExit || !summary || !!lane.crash)
  const inFlight = midRunOom ? state.startName || '' : ''
  if (midRunOom && opts._runInfo) opts._runInfo.interrupted = { name: inFlight, startedAt: state.startedAt || null }
  const oomFailed = midRunOom
    ? Math.max(state.failed, treeFailures(out).length, summary ? summary.failed + summary.crashed : 0)
    : 0
  const crash = handover ? null : midRunOom ? null : lane.crash || exitCrash || shortfall
  if (crash && !lane.crash && lane.failed === 0) lane.failed = 1
  const failed = handover ? 0 : midRunOom ? oomFailed : lane.failed // max(streamed, summary, report tree), plus a crashed engine or an incomplete run
  // A pass needs the summary, the result line or the shutdown marker. Streamed passing cases alone prove nothing:
  // an engine that stops early leaves them behind with no verdict.
  const sawResult = !!summary || /\[Rooibos Result\]/.test(out) || /\[Rooibos Shutdown\]/.test(out)

  // The instrument plugin bakes its own runtime into source/bt and components/bt: that is tool code, not the app's.
  if (text && opts._instrument) ({ text, count } = dropToolRecords(text))
  const lcovPath = opts.lcov || 'coverage/lcov.info'
  const noLcov = coverage && !text
  let lcovWriteFailed = false
  if (text) {
    try {
      const dest = path.resolve(lcovPath)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.writeFileSync(dest, text)
    } catch (e) {
      lcovWriteFailed = true
      process.stderr.write(`[brighttest ${label}] could not write --lcov ${lcovPath}: ${e.message}\n`)
    }
  }

  printFailures(cfg, out, cases, color)
  const locate = leftoverLocate(cfg, logPath)
  printLeftovers(out, color, locate)

  // Jest-style coverage table (overall + per-file line coverage). Also gives us the overall % for the
  // totals line, since brs-node doesn't print a "Total Coverage" summary of its own.
  // (a shard of a sharded run leaves the table to the parent, which prints it for the merged LCOV)
  let overallPct = null
  if (text && !cfg.shard) {
    const { printCoverageTable } = require('./coverage-report')
    overallPct = printCoverageTable(text, cfg, color, opts.ts ? { title: 'Coverage: BrightScript' } : {})
  }

  // Optional JUnit (with failure messages + suite as classname). Cases that never streamed an END marker (dropped
  // after an @async stall, or only seen as FAIL/CRASH in the report tree) get their own failing <testcase> so
  // `tests`, `failures` and the elements agree with the exit code.
  let junitWriteFailed = false
  if (opts.junit) {
    junitWriteFailed = !require('./reporter').buildRooibosJunit({
      junit: opts.junit,
      cases,
      out,
      failed,
      crash: midRunOom
        ? {
            reason: 'engine out of memory',
            cases: [
              { name: inFlight || 'run interrupted', reason: 'the engine ran out of memory; the test did not finish' },
            ],
          }
        : crash,
      killReason,
      sawResult,
      timeout: opts.timeout,
      lane: 'headless',
      label,
      locate,
    })
  }

  process.stdout.write('\n' + '─'.repeat(56) + '\n')
  if (killReason === 'timeout') {
    process.stderr.write('  ' + c.red(`brighttest (${label}): TIMED OUT after ${opts.timeout || 900}s`) + '\n')
    process.stdout.write('─'.repeat(56) + '\n')
    return 1
  }
  if (midRunOom) {
    const plan = resolveHeapPlan(cfg, { maxHeapMb: opts.maxHeapMb, coverage, warn: () => {} })
    const where = logPath
      ? path.relative(process.cwd(), logPath) || logPath
      : '.brighttest/headless-coverage/run-output.log'
    process.stderr.write(
      '  ' +
        c.red(`brighttest (${label}): ENGINE OUT OF MEMORY after ${cases.length} test(s) (${describePlan(plan)})`) +
        '\n',
    )
    process.stderr.write('  ' + c.red(`  ${heapLine.trim()}`) + '\n')
    if (inFlight) process.stderr.write('  ' + c.red(`  interrupted (not counted as failed): ${inFlight}`) + '\n')
    process.stderr.write(
      '  ' +
        c.dim(
          `  the results are incomplete; engine log: ${where}. Raise engineHeapMb in brighttest.json (4096 or more; with a per-isolate budget, the matching engineHeapBudgetMb key), use a runner with more memory, or run the default lane for pass/fail.`,
        ) +
        '\n',
    )
  } else if (crash) {
    process.stderr.write(
      '  ' + c.red(`brighttest (${label}): RUN CRASHED (${crash.reason}): results are incomplete`) + '\n',
    )
  } else if (!sawResult && !midRunOom) {
    process.stderr.write(
      '  ' +
        c.red(
          `brighttest (${label}): no result — the run did not complete (${cases.length} streamed case(s), but no summary or shutdown marker)`,
        ) +
        '\n',
    )
    process.stdout.write('─'.repeat(56) + '\n')
    return 1
  }
  if (handover) {
    const where = logPath
      ? path.relative(process.cwd(), logPath) || logPath
      : '.brighttest/headless-coverage/run-output.log'
    process.stderr.write(
      '  ' +
        c.red(
          `brighttest (${label}): COVERAGE STEP FAILED: all ${passed} test(s) passed, but the engine crashed while saving the coverage results`,
        ) +
        '\n',
    )
    process.stderr.write('  ' + c.red(`  ${handover}`) + '\n')
    process.stderr.write(
      '  ' +
        c.dim(
          `  no LCOV was written; engine log: ${where}. Run the default lane for pass/fail and retry the coverage step (see the troubleshooting guide).`,
        ) +
        '\n',
    )
    if (heapOom)
      process.stderr.write(
        '  ' +
          c.dim(
            '  the engine ran out of heap: raise engineHeapMb in brighttest.json (4096 or more; with a per-isolate budget, the matching engineHeapBudgetMb key) or use a runner with more memory.',
          ) +
          '\n',
      )
  }
  const suitesRun = new Set(cases.map((t) => t.suite).filter(Boolean)).size
  const suitesNote = suitesRun ? c.dim(` · ${suitesRun} suites`) : ''
  const covNote = overallPct != null ? c.dim(` · lines ${overallPct.toFixed(2)}%`) : ''
  const tally = `${c.green(passed + ' passed')}, ${failed ? c.red(failed + ' failed') : failed + ' failed'}`
  process.stdout.write(`  brighttest (${label}): ${tally}${suitesNote}${covNote}\n`)
  if (text && !lcovWriteFailed && !cfg.shard)
    process.stdout.write('  ' + c.dim(`LCOV: ${lcovPath}  (${count} file record(s))`) + '\n')
  if (noLcov && !handover)
    process.stderr.write('  ' + c.red(`brighttest (${label}): coverage requested but no LCOV in output`) + '\n')
  process.stdout.write('─'.repeat(56) + '\n')
  if (handover) return COVERAGE_STEP_EXIT
  // Memory ran out mid-run: the completed tests all passed, so the coverage step failed (3); a failed test or the
  // coverage-less lane keeps exit 1, as the results are incomplete.
  if (midRunOom) return coverage && failed === 0 && !junitWriteFailed ? COVERAGE_STEP_EXIT : 1
  return failed > 0 || noLcov || lcovWriteFailed || junitWriteFailed ? 1 : 0
}

module.exports = {
  run,
  interruptedLine,
  coverageHandoverCrash,
  COVERAGE_STEP_EXIT,
  buildAndRun,
  deviceDataArgs,
  engineArgv,
  report,
  flushUnread,
  dropToolRecords,
}
