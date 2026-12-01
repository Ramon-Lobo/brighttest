'use strict'
const fs = require('fs')
const path = require('path')
const { stripAnsi, parseEngineOutput } = require('./rooibos-output')

// Shared test reporter used by every run lane (headless default, --coverage, --device). Rooibos emits the
// same console markers in all of them, so one parser drives a consistent, grouped, Jest-style view:
//   > SUITE: <name>            → a suite (≈ one spec file) starts
//   >>>> Describe: <group>     → a group (we don't print these, but they carry a Location)
//   >>>>>> It: <name>          → a test starts; the following `Location:` is its file:line
//   <<<< END It: <name> (PASS|FAIL|CRASH)
// and a final [START TEST REPORT] tree whose `Error Message:` lines give each failure's reason.

// ANSI palette — no-ops when `on` is false so CI logs stay plain.
function palette(on) {
  const w = (a, b) => (s) => (on ? `\x1b[${a}m${s}\x1b[${b}m` : String(s))
  return { dim: w(2, 22), bold: w(1, 22), green: w(32, 39), red: w(31, 39), grey: w(90, 39), yellow: w(33, 39) }
}

// `file:///abs/path.spec.bs:NN` → project-relative `path:NN` (falls back to the absolute path).
function relLoc(cfg, raw) {
  let p = String(raw)
    .replace(/^file:\/\//, '')
    .replace(/^\/([A-Za-z]:)/, '$1')
  const m = p.match(/^(.*):(\d+)$/)
  let line = ''
  if (m) {
    p = m[1]
    line = m[2]
  }
  let r = path.relative(cfg.rootDir, p)
  if (r.startsWith('..') || path.isAbsolute(r)) r = p
  return line ? `${r}:${line}` : r
}

// Streaming reporter: prints a header per suite (with its file) and a ✓/✗ per test as each completes,
// and collects the cases for the end-of-run summary. Feed it one (ANSI-stripped) line at a time.
function makeReporter(cfg, color) {
  const c = palette(color)
  const state = { suite: null, fileShown: false, curLoc: null, cases: [], passed: 0, failed: 0 }
  function onLine(line) {
    let m
    if ((m = line.match(/^\s*>\s*SUITE:\s*(.+?)>{2,}\s*$/))) {
      state.suite = m[1].trim()
      state.fileShown = false
      process.stdout.write('\n' + c.bold(state.suite) + '\n')
      return
    }
    if ((m = line.match(/^\s*Location:\s*(file:\/\/\S+)/))) {
      state.curLoc = relLoc(cfg, m[1])
      if (state.suite && !state.fileShown) {
        process.stdout.write('  ' + c.grey(state.curLoc.replace(/:\d+$/, '')) + '\n')
        state.fileShown = true
      }
      return
    }
    if ((m = line.match(/<<<<\s*END It:\s+(.+?)\s+\((PASS|FAIL|CRASH)\)/))) {
      const name = m[1].trim()
      const ok = m[2] === 'PASS'
      // A crashed test ends `(CRASH)`, not `(FAIL)`: it is a failure too, so it gets its own ✗ line and case.
      state.cases.push({ suite: state.suite, name, ok, crashed: m[2] === 'CRASH', loc: state.curLoc })
      if (ok) {
        state.passed++
        process.stdout.write('  ' + c.green('✓') + ' ' + c.dim(name) + '\n')
      } else {
        state.failed++
        process.stdout.write('  ' + c.red('✗ ' + name) + '\n')
      }
      state.curLoc = null
    }
  }
  return { onLine, state }
}

// Feed a growing stream of bytes; splits into complete lines (handling \r, \n, \r\n) and ANSI-strips each.
function lineSplitter(onLine) {
  let buf = ''
  return {
    push(chunk) {
      buf += chunk
      const parts = buf.split(/\r\n|\r|\n/)
      buf = parts.pop()
      for (const raw of parts) onLine(stripAnsi(raw))
    },
    flush() {
      if (buf) {
        onLine(stripAnsi(buf))
        buf = ''
      }
    },
  }
}

// Each parser takes the raw engine output (parsed once here) or the object from parseEngineOutput.
const parsed = (out) => parseEngineOutput(out)

// The end-of-run summary block (see rooibos-output.js), or null.
function parseSummary(out) {
  return parsed(out).summary
}

// Names of report-tree entries marked FAIL or CRASH, in order, de-duplicated.
function treeFailures(out) {
  return parsed(out).treeFailed.slice()
}

// Every test line in the final report tree with its status, in order.
function treeCases(out) {
  return parsed(out).tree.slice()
}

// Tree cases that never ran (each with the reason to print); the caller counts them as failures.
function droppedCases(out) {
  return parsed(out).cases
}

// { reason, cases } when the engine died abnormally, else null.
function engineCrash(out) {
  return parsed(out).crash
}

// Lane verdict from the console output: failures = failed + crashed from the summary (never fewer than the
// streamed ✗ count); a `RESULT: Fail` line with no counted failure still counts as one. A crashed test prints
// no `(FAIL)` END marker, so the streamed tally alone misses it.
// The report tree is a third source: a beforeEach crash in an async (@SGNode) group can print a `|--name : CRASH`
// line yet leave the summary at Total 0 / Success. max (not sum) so nothing is counted twice.
function laneFailures(out, streamedFailed) {
  const p = parsed(out)
  const summary = p.summary
  let failed = Math.max(streamedFailed || 0, summary ? summary.failed + summary.crashed : 0, p.treeFailed.length)
  failed = Math.max(failed, (streamedFailed || 0) + p.cases.length)
  const crash = p.crash
  if (crash) failed = Math.max(failed, (streamedFailed || 0) + crash.cases.length)
  if (failed === 0 && p.resultFail) failed = 1
  return { failed, summary, crash }
}

// Each failed test's error message from the report tree, keyed by test name.
function failureMessages(out) {
  return parsed(out).messages
}

// A small code frame: Rooibos reports the test's declaration line, so show the test body (decl → the next
// `end function/sub`, capped) — the failing assertion lives inside it.
function codeFrame(cfg, loc, c) {
  const m = /^(.*):(\d+)$/.exec(loc || '')
  if (!m) return ''
  const file = path.resolve(cfg.rootDir, m[1])
  const ln = +m[2]
  let lines
  try {
    lines = fs.readFileSync(file, 'utf8').split(/\r\n|\r|\n/)
  } catch (e) {
    return ''
  }
  if (ln < 1 || ln > lines.length) return ''
  const maxEnd = Math.min(lines.length, ln + 9)
  let end = Math.min(lines.length, ln)
  for (let i = ln; i <= maxEnd; i++) {
    end = i
    if (/^\s*end\s+(function|sub)\b/i.test(lines[i - 1] || '')) break
  }
  const width = String(end).length
  const rows = []
  for (let i = ln; i <= end; i++) {
    rows.push('    ' + c.dim(`${String(i).padStart(width)} │ `) + c.grey(lines[i - 1] || ''))
  }
  return rows.join('\n')
}

// Print the end-of-run failure summary: each failure as `Suite › test`, its file:line, a code frame, and
// the assertion reason.
function printFailures(cfg, out, cases, color) {
  out = parsed(out)
  const c = palette(color)
  const failures = cases.filter((t) => !t.ok)
  // Failures that only appear in the report tree (e.g. a beforeEach crash that never streamed an END marker).
  const known = new Set(failures.map((t) => t.name))
  for (const name of treeFailures(out)) if (!known.has(name)) failures.push({ name, ok: false })
  const dropped = droppedCases(out)
  const known2 = new Set(failures.map((t) => t.name))
  for (const d of dropped) if (!known2.has(d.name)) failures.push({ name: d.name, ok: false, dropped: d.reason })
  const crash = engineCrash(out)
  if (crash)
    for (const d of crash.cases)
      if (!failures.some((t) => t.name === d.name)) failures.push({ name: d.name, ok: false, dropped: d.reason })
  if (!failures.length) return
  const msgs = failureMessages(out)
  process.stdout.write('\n' + c.red(c.bold(`  Failures (${failures.length})`)) + '\n')
  for (const f of failures) {
    const where = f.suite ? `${f.suite} › ${f.name}` : f.name
    process.stdout.write('\n  ' + c.red('✗ ') + c.bold(where) + '\n')
    if (f.loc) process.stdout.write('    ' + c.grey(f.loc) + '\n')
    const frame = f.loc ? codeFrame(cfg, f.loc, c) : ''
    if (frame) process.stdout.write(frame + '\n')
    const reason = f.dropped || msgs[f.name]
    if (reason) process.stdout.write('    ' + c.yellow(reason) + '\n')
  }
}

// One-line device label for reports: model plus firmware (and build) when known. Never includes the serial.
function deviceLabel(info) {
  const i = info || {}
  const fw = i.softwareVersion || i.firmware
  const build = i.build || i.softwareBuild
  return [i.host, i.model, fw ? `firmware ${fw}${build ? ` (build ${build})` : ''}` : null].filter(Boolean).join(' · ')
}

// Writes the JUnit report of a Rooibos run (headless, coverage and device lanes share it). Failure messages come from
// the report tree and the suite is the classname. Cases that never streamed an END marker (dropped after an @async
// stall, or only seen as FAIL/CRASH in the report tree) get their own failing <testcase> so `tests`, `failures` and
// the elements agree with the exit code. A killed, idle-stopped or result-less run never leaves a green empty file.
// The suite carries a `brighttest.lane` property (device or headless) and each case a project-relative `file`
// (the spec path from the reporter's Location, line stripped; left out when it does not resolve inside the project).
//   junit       output path          out         raw Rooibos output     cases   the reporter's streamed cases
//   failed      the lane's failure count (laneFailures)                  crash   engineCrash() result or null
//   killReason  'timeout' | other reason | undefined                     sawResult  a result was printed
function buildRooibosJunit({ junit, cases, out, failed, crash, killReason, sawResult, timeout, lane }) {
  const esc = (s) =>
    String(s).replace(
      /[<>&"']/g,
      (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[ch],
    )
  out = parsed(out)
  const msgs = failureMessages(out)
  const extra = []
  const known = new Set(cases.map((t) => t.name))
  for (const name of treeFailures(out))
    if (!known.has(name)) {
      known.add(name)
      extra.push({ name, reason: msgs[name] || 'failed' })
    }
  for (const d of droppedCases(out))
    if (!known.has(d.name)) {
      known.add(d.name)
      extra.push(d)
    }
  if (crash)
    for (const d of crash.cases)
      if (!known.has(d.name)) {
        known.add(d.name)
        extra.push(d)
      }
  // Failures the summary counted that have no name anywhere (keeps the file consistent with the exit code).
  const named = cases.filter((t) => !t.ok).length + extra.length
  for (let i = named; i < failed; i++)
    extra.push({ name: `(unnamed failure ${i - named + 1})`, reason: 'failed (no test name reported)' })
  // (a crash already added its own failing entry, so a crashed run is not also reported as "did not complete")
  if (!crash && (killReason || !sawResult))
    extra.push({
      name: 'run did not complete',
      reason:
        killReason === 'timeout'
          ? `timed out after ${timeout || 900}s`
          : killReason
            ? `run was stopped (${killReason})`
            : 'no test result was printed',
    })
  const nFail = cases.filter((t) => !t.ok).length + extra.length
  const fileOf = (t) => {
    const f = t.loc ? String(t.loc).replace(/:\d+$/, '').replace(/\\/g, '/') : ''
    return f && !path.isAbsolute(f) && !/^[A-Za-z]:/.test(f) && !f.startsWith('..') ? f : ''
  }
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n  <testsuite name="brighttest" tests="${cases.length + extra.length}" failures="${nFail}">\n` +
    `    <properties><property name="brighttest.lane" value="${lane === 'device' ? 'device' : 'headless'}"/></properties>\n` +
    cases
      .map((t) => {
        const file = fileOf(t)
        const attrs = `name="${esc(t.name)}"${t.suite ? ` classname="${esc(t.suite)}"` : ''}${file ? ` file="${esc(file)}"` : ''}`
        return t.ok
          ? `    <testcase ${attrs}/>\n`
          : `    <testcase ${attrs}><failure>${esc(msgs[t.name] || 'failed')}</failure></testcase>\n`
      })
      .join('') +
    extra.map((d) => `    <testcase name="${esc(d.name)}"><failure>${esc(d.reason)}</failure></testcase>\n`).join('') +
    `  </testsuite>\n</testsuites>\n`
  fs.mkdirSync(path.dirname(path.resolve(junit)), { recursive: true })
  fs.writeFileSync(path.resolve(junit), xml)
}

module.exports = {
  deviceLabel,
  palette,
  relLoc,
  makeReporter,
  lineSplitter,
  parseSummary,
  laneFailures,
  treeFailures,
  treeCases,
  droppedCases,
  engineCrash,
  failureMessages,
  codeFrame,
  printFailures,
  buildRooibosJunit,
}
