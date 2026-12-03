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

// The END marker is padded to a fixed width, so a long name pushes its `(PASS|FAIL|CRASH)` status out of the line
// (`... (P...<<`, `... (...<<` or no status at all). The START marker keeps the name up to about 64 characters and
// cuts longer ones to `...`; the report tree keeps about 49. So a case is built from the START marker (its full name,
// in order), takes its status from the END marker when it is printed, and otherwise from the report tree at the end
// (`settleCases`). A name still cut after that is read back from the spec source through the case's Location.
const END_MARKER = /<<<<\s*END It:\s+(.+?)\s*<*\s*$/
const START_MARKER = /^\s*>{6}\s*It:\s*(.+?)\s*>{2,}\s*$/
const cutName = (n) => /\.{3}$/.test(String(n).trim())
// The END marker's name without a cut status (`name (P...`, `name (...`) or trailing `...`.
const endName = (raw) =>
  String(raw)
    .replace(/\s*\((?:PASS|FAIL|CRASH|[PFC][A-Z]*)?\.{0,3}\)?\s*$/, '')
    .trim()

// Streaming reporter: prints a header per suite (with its file) and a ✓/✗ per test as each completes,
// and collects the cases for the end-of-run summary. Feed it one (ANSI-stripped) line at a time.
// A case whose END marker lost its status is not printed yet: `settleCases` prints it once the report tree is in.
function makeReporter(cfg, color) {
  const c = palette(color)
  const state = {
    suite: null,
    fileShown: false,
    curLoc: null,
    curRaw: null,
    startName: null,
    cases: [],
    passed: 0,
    failed: 0,
  }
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
      state.curRaw = m[1]
      if (state.suite && !state.fileShown) {
        process.stdout.write('  ' + c.grey(state.curLoc.replace(/:\d+$/, '')) + '\n')
        state.fileShown = true
      }
      return
    }
    if ((m = line.match(START_MARKER))) {
      state.startName = m[1].trim()
      return
    }
    if ((m = line.match(END_MARKER))) {
      const st = line.match(/\((PASS|FAIL|CRASH)\)\s*<*\s*$/)
      const status = st ? st[1] : null
      const kase = {
        suite: state.suite,
        name: state.startName || endName(m[1]),
        ok: status === 'PASS',
        crashed: status === 'CRASH',
        status,
        loc: state.curLoc,
        rawLoc: state.curRaw,
      }
      state.cases.push(kase)
      state.startName = null
      state.curLoc = null
      state.curRaw = null
      if (status) emit(kase)
    }
  }
  // Prints a settled case (status known, full name resolved) and counts it.
  function emit(kase) {
    if (cutName(kase.name)) kase.name = fullNameFromSource(kase.rawLoc, kase.name)
    if (kase.ok) {
      state.passed++
      process.stdout.write('  ' + c.green('✓') + ' ' + c.dim(kase.name) + '\n')
    } else {
      state.failed++
      process.stdout.write('  ' + c.red('✗ ' + kase.name) + '\n')
    }
  }
  // Cases settled after the run are listed under their own suite header (the stream has moved on to later suites).
  let lateSuite
  function emitLate(kase) {
    if (kase.suite !== lateSuite) {
      lateSuite = kase.suite
      process.stdout.write('\n' + c.bold(kase.suite || '(no suite)') + c.dim('  (results read from the report)') + '\n')
      if (kase.loc) process.stdout.write('  ' + c.grey(kase.loc.replace(/:\d+$/, '')) + '\n')
    }
    emit(kase)
  }
  return { onLine, state, emit, emitLate }
}

// A name Rooibos cut to `<prefix>...`, read back from the spec source: the `@it("...")` at or just above the case's
// Location line whose text starts with the prefix. Without one unambiguous match the cut name is kept as it is.
function fullNameFromSource(rawLoc, name) {
  const m = /^file:\/\/(.*):(\d+)$/.exec(String(rawLoc || ''))
  if (!m) return name
  const prefix = name.replace(/\s*\.{3}$/, '')
  let lines
  try {
    lines = fs.readFileSync(m[1].replace(/^\/([A-Za-z]:)/, '$1'), 'utf8').split(/\r\n|\r|\n/)
  } catch {
    return name
  }
  const found = []
  lines.forEach((l, i) => {
    const it = /@it\(\s*"((?:[^"\\]|\\.)*)"/.exec(l)
    if (it && it[1].startsWith(prefix)) found.push({ line: i + 1, text: it[1] })
  })
  const above = found.filter((f) => f.line <= +m[2]).pop()
  const hit = above || (found.length === 1 ? found[0] : null)
  return hit ? hit.text : name
}

// Settles the cases whose END marker lost its status, now that the whole output is in: a case failed when the report
// tree lists a failure for it, passed otherwise (the tree prints only failures by default). The tree entry is matched
// by its `Test :` location first (exact, so two long names with one shared prefix are told apart), then by name. Each
// settled case is printed and counted; each matched failure is remembered as `treeName` so the tree's own cut name is
// not reported a second time. Call once, before laneFailures, printFailures and buildRooibosJunit.
function settleCases(reporter, out) {
  const { sameName } = require('./rooibos-output')
  const left = parsed(out).failures.slice()
  const take = (pred) => {
    const i = left.findIndex(pred)
    return i < 0 ? null : left.splice(i, 1)[0]
  }
  const { cases } = reporter.state
  // Cases that printed their own FAIL/CRASH status claim their tree entry first.
  for (const k of cases)
    if (k.status && k.status !== 'PASS') {
      const hit = take((f) => sameName(f.name, k.name))
      if (hit) k.treeName = hit.name
    }
  for (const k of cases) {
    if (k.status) continue
    const hit =
      (k.rawLoc && take((f) => f.loc && f.loc === k.rawLoc)) || take((f) => !f.loc && sameName(f.name, k.name)) || null
    k.status = hit ? hit.status : 'PASS'
    k.ok = k.status === 'PASS'
    k.crashed = k.status === 'CRASH'
    if (hit) k.treeName = hit.name
    reporter.emitLate(k)
  }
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

// Names of report-tree failures no streamed case accounts for (a beforeEach crash that never streamed an END marker,
// for example). A case settled from the tree owns its entry (`treeName`), so a cut name is not reported twice; with
// `anyCase`, an entry whose name equals any streamed case's name (passed or failed) is accounted for too.
function treeOnlyFailures(out, cases, anyCase) {
  const left = parsed(out).failures.slice()
  const drop = (name) => {
    const i = left.findIndex((f) => f.name === name)
    if (i >= 0) left.splice(i, 1)
  }
  for (const t of cases) if (!t.ok) drop(t.treeName || t.name)
  const names = []
  for (const f of left) {
    if (names.includes(f.name)) continue
    if (anyCase && cases.some((t) => t.name === f.name)) continue
    names.push(f.name)
  }
  return names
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
function laneFailures(out, streamedFailed, cases) {
  const p = parsed(out)
  const summary = p.summary
  let failed = Math.max(streamedFailed || 0, summary ? summary.failed + summary.crashed : 0, p.treeFailed.length)
  failed = Math.max(failed, (streamedFailed || 0) + p.cases.length)
  const crash = p.crash
  if (crash) failed = Math.max(failed, (streamedFailed || 0) + crash.cases.length)
  // Tests Rooibos counted that no streamed case, tree failure or dropped case accounts for are failures too.
  if (cases) {
    const gap = unreportedCount(
      p,
      cases,
      treeOnlyFailures(p, cases, true).length + p.cases.length + (crash ? crash.cases.length : 0),
    )
    if (gap > 0) failed = Math.max(failed, (streamedFailed || 0) + gap)
  }
  if (failed === 0 && p.resultFail) failed = 1
  return { failed, summary, crash }
}

// How many tests Rooibos's own summary counted (minus @ignore'd ones, which never stream) that the parser cannot
// account for: `named` is what is already listed besides the streamed cases. Never negative.
function unreportedCount(p, cases, named) {
  if (!p.summary) return 0
  return Math.max(0, p.summary.total - p.summary.ignored - cases.length - named)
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
  for (const name of treeOnlyFailures(out, cases)) failures.push({ name, ok: false })
  const dropped = droppedCases(out)
  const known2 = new Set(failures.map((t) => t.name))
  for (const d of dropped) if (!known2.has(d.name)) failures.push({ name: d.name, ok: false, dropped: d.reason })
  const crash = engineCrash(out)
  if (crash)
    for (const d of crash.cases)
      if (!failures.some((t) => t.name === d.name)) failures.push({ name: d.name, ok: false, dropped: d.reason })
  const gap = unreportedCount(
    out,
    cases,
    treeOnlyFailures(out, cases, true).length + dropped.length + (crash ? crash.cases.length : 0),
  )
  for (let i = 1; i <= gap; i++)
    failures.push({
      name: `(unreported test ${i})`,
      ok: false,
      dropped: `Rooibos counted ${out.summary.total} test(s) but only ${cases.length} were listed by name; this one could not be matched to a name`,
    })
  if (!failures.length) return
  const msgs = failureMessages(out)
  process.stdout.write('\n' + c.red(c.bold(`  Failures (${failures.length})`)) + '\n')
  for (const f of failures) {
    const where = f.suite ? `${f.suite} › ${f.name}` : f.name
    process.stdout.write('\n  ' + c.red('✗ ') + c.bold(where) + '\n')
    if (f.loc) process.stdout.write('    ' + c.grey(f.loc) + '\n')
    const frame = f.loc ? codeFrame(cfg, f.loc, c) : ''
    if (frame) process.stdout.write(frame + '\n')
    const reason = f.dropped || msgs[f.treeName] || msgs[f.name]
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
  for (const name of treeOnlyFailures(out, cases, true)) {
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
  // Tests the summary counted that no case is listed for: a failing entry each, so `tests` matches the summary total.
  const gap = unreportedCount(out, cases, extra.length)
  const listed = cases.length + extra.length
  for (let i = 1; i <= gap; i++)
    extra.push({
      name: `(unreported test ${i})`,
      reason: `Rooibos counted ${out.summary.total} test(s) but only ${listed} could be listed by name; this one could not be matched to a name`,
    })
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
          : `    <testcase ${attrs}><failure>${esc(msgs[t.treeName] || msgs[t.name] || 'failed')}</failure></testcase>\n`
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
  settleCases,
  treeFailures,
  treeCases,
  droppedCases,
  engineCrash,
  failureMessages,
  codeFrame,
  printFailures,
  buildRooibosJunit,
}
