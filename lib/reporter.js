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
      state.startedAt = new Date().toISOString()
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
      state.startedAt = null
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
    // BrightScript escapes a quote by doubling it (`""`).
    const it = /@it\(\s*"((?:[^"]|"")*)"/.exec(l)
    const text = it ? it[1].replace(/""/g, '"') : ''
    if (it && (text.startsWith(prefix) || text.replace(/"/g, "''").startsWith(prefix)))
      found.push({ line: i + 1, text })
  })
  const above = found.filter((f) => f.line <= +m[2]).pop()
  const hit = above || (found.length === 1 ? found[0] : null)
  return hit ? hit.text : name
}

// The annotations in the block right above a test's function line: [{ name (lower case), line, args (text between the
// parentheses, whitespace removed) }]. An annotation may continue over several lines until its parentheses close.
function annotationsAbove(src, fnLine) {
  const net = (t) => {
    const bare = t.replace(/"(?:[^"]|"")*"/g, '""')
    return (bare.match(/\(/g) || []).length - (bare.match(/\)/g) || []).length
  }
  let lo = fnLine
  let open = 0 // parentheses still to be opened, walking up from a continuation line
  for (let n = fnLine - 1; n >= 1; n--) {
    const text = src[n - 1] || ''
    if (open > 0) {
      open += net(text) * -1
      lo = n
    } else if (/^\s*(@|'|$)/.test(text)) lo = n
    else if (net(text) < 0) {
      open = -net(text)
      lo = n
    } else break
  }
  const found = []
  for (let n = lo; n < fnLine; n++) {
    const m = /^\s*@(\w+)\s*\((.*)$/.exec(src[n - 1] || '')
    if (!m) continue
    let text = m[2]
    let depth = 1 + net(text)
    let end = n
    while (depth > 0 && end + 1 < fnLine) {
      end++
      text += src[end - 1] || ''
      depth += net(src[end - 1] || '')
    }
    found.push({ name: m[1].toLowerCase(), line: n, args: text.replace(/\)\s*$/, '').replace(/\s+/g, '') })
    n = end
  }
  return found
}
// The rows of an @params test, in run order: the `@onlyParams` annotations when there are any, else the `@params` ones.
function paramRows(anns) {
  const only = anns.filter((a) => a.name === 'onlyparams')
  return only.length ? only : anns.filter((a) => a.name === 'params')
}

// Settles the cases whose END marker lost its status, now that the whole output is in: a case failed when the report
// tree lists a failure for it, passed otherwise (the tree prints only failures by default).
// A tree failure is matched to its case, in this order:
//   1. a failed @params row prints `Param Line: N`, the source line of its `@params(...)` annotation (its label is the
//      printed params, not a row number): the group is the nearest case Location below that line in the same file,
//      and the row is the position of line N among that test's `@params` lines (`@ignoreParams` rows never run);
//   2. its `Test :` location equals the case's Location (exact: two long names sharing a prefix are told apart);
//   3. by name (prefix rule for long names), only when the entry or the case has no location.
// A name still cut is read back from the spec (plus the ` <row>` suffix for @params rows). Cases that printed their own
// FAIL/CRASH status claim their entry first. A matched entry is remembered on the case (`entryIdx`, `treeName`,
// `message`), so the tree's own cut name is not reported a second time. An entry no case claims is never pinned on
// another case: it stays a named failure of its own (treeOnlyFailures). A status-less case no entry claims passed,
// unless no report was printed at all (the run ended early): then it is failed. Call once, before laneFailures,
// printFailures and buildRooibosJunit.
function settleCases(reporter, out) {
  const { sameName } = require('./rooibos-output')
  const p = parsed(out)
  const left = p.failures.slice()
  const { cases } = reporter.state
  // Row index within the cases that share one Location (the rows of an @params test).
  const groups = new Map()
  for (const k of cases) {
    if (!k.rawLoc) continue
    const key = `${k.suite}\0${k.rawLoc}`
    if (!groups.has(key)) groups.set(key, [])
    k.row = groups.get(key).length
    groups.get(key).push(k)
    k.rows = groups.get(key)
  }
  for (const k of cases)
    if (cutName(k.name)) {
      const full = fullNameFromSource(k.rawLoc, k.name)
      k.name = full !== k.name && k.rows && k.rows.length > 1 ? `${full} ${k.row}` : full
    }
  const lineOf = (loc) => {
    const m = /^file:\/\/(.*):(\d+)$/.exec(loc || '')
    return m ? { file: m[1], line: +m[2] } : null
  }
  const sources = new Map()
  const sourceOf = (file) => {
    if (!sources.has(file)) {
      let text = null
      try {
        text = fs.readFileSync(file.replace(/^\/([A-Za-z]:)/, '$1'), 'utf8').split(/\r\n|\r|\n/)
      } catch {
        /* no source: the row cannot be placed */
      }
      sources.set(file, text)
    }
    return sources.get(file)
  }
  const isRowLabel = (f) => f.paramLine == null && !f.loc && !!f.crashedAt && /^\[.*\]$/.test(f.name)
  // The test an @params row failure belongs to: a failed row prints the line of its `@params`, so the test is the
  // nearest Location below it (in its file and suite, which needs no source); a crashed row prints `Crashed at:`, which
  // is its test's Location. Inherited tests share a Location, so the suite named in the report's header narrows it.
  const groupOf = (f) => {
    let best = null
    const own = cases.some((k) => k.suite === f.suite)
    for (const k of cases) {
      const l = lineOf(k.rawLoc)
      if (!l || (own && k.suite !== f.suite) || (f.file && l.file !== f.file)) continue
      if (f.paramLine != null ? l.line <= f.paramLine : k.rawLoc !== f.crashedAt) continue
      if (!best || l.line < best.l.line) best = { k, l }
    }
    return best
  }
  // Printed params and annotation arguments compared as JSON when the text differs (`{a: 2}` prints `{"a":2}`, `1.50` prints `1.5`).
  const asJson = (t) => {
    try {
      return JSON.stringify(JSON.parse(t.replace(/([{,])([A-Za-z_]\w*):/g, '$1"$2":').replace(/\binvalid\b/g, 'null')))
    } catch {
      return null
    }
  }
  // The case an @params row failure belongs to, or null when it cannot be told (no source, no such row).
  const rowCase = (f) => {
    const best = groupOf(f)
    const src = best && sourceOf(best.l.file)
    if (!src) return null
    const rows = paramRows(annotationsAbove(src, best.l.line))
    let row = -1
    if (f.paramLine != null) row = rows.findIndex((a) => a.line === f.paramLine)
    else {
      // a crashed row has no Param Line: its label is the printed params, compared with the annotations' arguments
      const label = f.name.replace(/\s+/g, '')
      const json = asJson(label)
      let same = rows.map((a, i) => (`[${a.args}]` === label ? i : -1)).filter((i) => i >= 0)
      if (!same.length && json)
        same = rows.map((a, i) => (asJson(`[${a.args}]`) === json ? i : -1)).filter((i) => i >= 0)
      if (same.length === 1) row = same[0]
    }
    return row < 0 ? null : best.k.rows.find((c) => c.row === row) || null
  }
  const owner = new Map()
  for (const f of left) if (f.paramLine != null || isRowLabel(f)) owner.set(f.idx, rowCase(f))
  const exact = (f, k) => (owner.has(f.idx) ? owner.get(f.idx) === k : !!(f.loc && k.rawLoc && f.loc === k.rawLoc))
  const matches = (f, k) => {
    if (exact(f, k)) return true
    if (owner.has(f.idx) || (f.loc && k.rawLoc)) return false
    return sameName(f.name, k.name)
  }
  const claim = (k, f) => {
    left.splice(left.indexOf(f), 1)
    k.entryIdx = f.idx
    k.treeName = f.name
    if (f.message) k.message = f.message
    return f
  }
  const take = (pred) => (k) => {
    const f = left.find((e) => pred(e, k))
    return f ? claim(k, f) : null
  }
  // The exact matches first, so a looser name match never takes another case's entry.
  const failing = cases.filter((k) => k.status && k.status !== 'PASS')
  for (const k of failing) take(exact)(k)
  for (const k of failing) if (!k.treeName) take(matches)(k)
  const pending = cases.filter((k) => !k.status)
  const hits = new Map()
  for (const k of pending) {
    const f = take(exact)(k)
    if (f) hits.set(k, f)
  }
  for (const k of pending)
    if (!hits.has(k)) {
      const f = take(matches)(k)
      if (f) hits.set(k, f)
    }
  // An @params row failure no row could be matched to (the spec is unreadable, the label matches no annotation, ...):
  // the status-less rows of its own test cannot be told apart from it, so none of them may pass. They are failed as
  // `result unknown`, and the entry is absorbed into them (the file keeps Rooibos's test count). A group that has no
  // status-less row left lets one of its unclaimed FAIL/CRASH cases absorb the entry. Other tests are never touched;
  // an entry with no streamed test stays a failure of its own.
  const unknown = new Map()
  for (const f of left.slice()) {
    if (!(f.paramLine != null || isRowLabel(f))) continue
    const g = groupOf(f)
    if (!g) continue
    const group = cases.filter((k) => k.rawLoc === g.k.rawLoc && k.suite === g.k.suite)
    const cands = group.filter((k) => pending.includes(k) && !hits.has(k))
    if (cands.length) {
      left.splice(left.indexOf(f), 1)
      cands[0].absorbed = [...(cands[0].absorbed || []), f.idx]
      const why = f.message ? ` (${f.name}: ${f.message})` : ` (${f.name})`
      for (const k of cands)
        if (!unknown.has(k))
          unknown.set(
            k,
            `result unknown: the report lists a failed @params row${why} that could not be matched to a row`,
          )
      continue
    }
    const holder = group.find((k) => k.status && k.status !== 'PASS' && k.entryIdx == null && !k.absorbed)
    if (holder) claim(holder, f)
  }
  for (const k of pending) {
    const hit = hits.get(k)
    if (hit) k.status = hit.status
    else if (unknown.has(k)) {
      k.status = 'FAIL'
      k.reason = unknown.get(k)
    } else if (!p.summary && !p.tree.length && !p.failures.length) {
      k.status = 'FAIL'
      k.reason = 'result unknown: the run ended before the report'
    } else k.status = 'PASS'
    k.ok = k.status === 'PASS'
    k.crashed = k.status === 'CRASH'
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
  const drop = (pred) => {
    const i = left.findIndex(pred)
    if (i >= 0) left.splice(i, 1)
  }
  for (const t of cases) {
    for (const idx of t.absorbed || []) drop((f) => f.idx === idx)
    if (t.entryIdx != null) drop((f) => f.idx === t.entryIdx)
    else if (!t.ok) drop((f) => f.paramLine == null && f.name === (t.treeName || t.name))
  }
  const found = []
  for (const f of left) {
    // An @params row prints only the params it ran with as its label (`[2]`, `["b"]`): the suite and source line say which.
    const name =
      f.paramLine != null ? `${f.suite ? f.suite + ' › ' : ''}${f.name} (@params row, line ${f.paramLine})` : f.name
    if (found.some((e) => e.name === name)) continue
    if (anyCase && f.paramLine == null && cases.some((t) => t.name === f.name)) continue
    found.push({ name, message: f.message })
  }
  return found
}

// The failing entries no streamed case accounts for, in order and de-duplicated by name: tree failures, cases that never
// ran, the crash's cases, and one `(unreported test N)` per test Rooibos's summary counted that nothing names.
// printFailures and the JUnit file both build their list here, so they always agree.
function extraFailures(out, cases, crash) {
  const msgs = failureMessages(out)
  const extra = []
  const known = new Set(cases.map((t) => t.name))
  for (const { name, message } of treeOnlyFailures(out, cases, true)) {
    known.add(name)
    extra.push({ name, reason: message || msgs[name] || 'failed' })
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
  const gap = unreportedCount(out, cases, extra.length)
  const listed = cases.length + extra.length
  for (let i = 1; i <= gap; i++)
    extra.push({
      name: `(unreported test ${i})`,
      reason: `Rooibos counted ${out.summary.total} test(s) but only ${listed} could be listed by name; this one could not be matched to a name`,
    })
  return extra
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

// The one-line wording of a suite's leftover report, shared by the console and the JUnit file.
function leftoverSummary(l) {
  const parts = []
  if (l.timers) parts.push(`${l.timers} Timer${l.timers === 1 ? '' : 's'}`)
  if (l.animations) parts.push(`${l.animations} Animation${l.animations === 1 ? '' : 's'}`)
  if (l.tasks) parts.push(`${l.tasks} Task${l.tasks === 1 ? '' : 's'}`)
  return `${parts.join(', ')} ${l.stopped ? 'left running and stopped' : 'still running'} after ${l.suite}`
}

// Where a leftover item started, as `file:line`: the project's own .bs location when `locate` (lib/source-locate.js)
// can map the staged one, else the staged location as the engine printed it. '' when the engine reported none.
const RUNNER_PREFIX = 'pkg:/source/rooibos/'
const NO_TEST_LABEL = '(setup, beforeEach or outside a test)'

// Who an item belongs to: where it started, and, when the engine also says it was created under a different test,
// where it was created. Items group by this text.
function leftoverOrigin(it) {
  const started = it.label || NO_TEST_LABEL
  if (it.createdLabel === undefined || it.createdLabel === it.label) return `started in ${started}`
  return `created in ${it.createdLabel || NO_TEST_LABEL}, started while ${started} was running`
}

function leftoverAt(it, locate) {
  // The Rooibos runner is never app code: a location inside it names nothing the user can fix.
  if (!it.file || it.file.startsWith(RUNNER_PREFIX)) return ''
  const at = locate ? locate(it.file, it.line) : { file: it.file, line: it.line }
  return `${at.file}:${at.line}`
}

// Print what each suite left running (Timers, Animations, Tasks), from the patched Rooibos's `LEFTOVERS` lines. Never
// changes the verdict or the exit code. Silent when nothing was left or the engine does not report it. Items group by
// the test that started them; inside a group, identical type, id and location collapse into one `x<count>` entry.
function printLeftovers(out, color, locate) {
  const { leftovers } = parsed(out)
  if (!leftovers.length) return
  const c = palette(color)
  process.stdout.write(
    '\n' + c.yellow(c.bold(`  Leftovers (${leftovers.length} suite${leftovers.length === 1 ? '' : 's'})`)) + '\n',
  )
  for (const l of leftovers) {
    process.stdout.write('\n  ' + c.yellow('! ') + leftoverSummary(l) + '\n')
    const byLabel = new Map()
    for (const it of l.items) {
      const k = leftoverOrigin(it)
      const at = leftoverAt(it, locate)
      const entry = (it.id ? `${it.type}#${it.id}` : it.type) + (at ? ` at ${at}` : '')
      const group = byLabel.get(k) || new Map()
      group.set(entry, (group.get(entry) || 0) + 1)
      byLabel.set(k, group)
    }
    for (const [origin, entries] of byLabel) {
      const list = [...entries].map(([e, n]) => (n > 1 ? `${e} x${n}` : e))
      process.stdout.write('    ' + c.grey(`${origin}: ${list.join(', ')}`) + '\n')
    }
  }
  const kept = leftovers.filter((l) => !l.stopped).length
  if (kept)
    process.stdout.write(
      '\n  ' +
        c.grey(
          'Stop them in tearDown/afterEach, or run with --leftovers stop. See https://ramon-lobo.github.io/brighttest/writing-tests/timers-and-leftovers',
        ) +
        '\n',
    )
}

// Print the end-of-run failure summary: each failure as `Suite › test`, its file:line, a code frame, and
// the assertion reason.
function printFailures(cfg, out, cases, color) {
  out = parsed(out)
  const c = palette(color)
  const failures = cases.filter((t) => !t.ok)
  // Failures no streamed case accounts for (a beforeEach crash with no END marker, cases that never ran, a crashed
  // engine, tests the summary counted but nothing names): the same list the JUnit file gets.
  for (const d of extraFailures(out, cases, engineCrash(out)))
    failures.push({ name: d.name, ok: false, dropped: d.reason })
  if (!failures.length) return
  const msgs = failureMessages(out)
  process.stdout.write('\n' + c.red(c.bold(`  Failures (${failures.length})`)) + '\n')
  for (const f of failures) {
    const where = f.suite ? `${f.suite} › ${f.name}` : f.name
    process.stdout.write('\n  ' + c.red('✗ ') + c.bold(where) + '\n')
    if (f.loc) process.stdout.write('    ' + c.grey(f.loc) + '\n')
    const frame = f.loc ? codeFrame(cfg, f.loc, c) : ''
    if (frame) process.stdout.write(frame + '\n')
    const reason = f.dropped || f.reason || f.message || msgs[f.treeName] || msgs[f.name]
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
function buildRooibosJunit({ junit, cases, out, failed, crash, killReason, sawResult, timeout, lane, label, locate }) {
  const esc = (s) =>
    String(s).replace(
      /[<>&"']/g,
      (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[ch],
    )
  out = parsed(out)
  const msgs = failureMessages(out)
  const extra = extraFailures(out, cases, crash)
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
  const leftovers = out.leftovers || []
  const fileOf = (t) => {
    const f = t.loc ? String(t.loc).replace(/:\d+$/, '').replace(/\\/g, '/') : ''
    return f && !path.isAbsolute(f) && !/^[A-Za-z]:/.test(f) && !f.startsWith('..') ? f : ''
  }
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n  <testsuite name="brighttest" tests="${cases.length + extra.length}" failures="${nFail}">\n` +
    `    <properties><property name="brighttest.lane" value="${lane === 'device' ? 'device' : 'headless'}"/>` +
    (leftovers.length
      ? `<property name="brighttest.leftovers" value="${leftovers.reduce((n, l) => n + l.timers + l.animations + l.tasks, 0)}"/>`
      : '') +
    `</properties>\n` +
    cases
      .map((t) => {
        const file = fileOf(t)
        const attrs = `name="${esc(t.name)}"${t.suite ? ` classname="${esc(t.suite)}"` : ''}${file ? ` file="${esc(file)}"` : ''}`
        return t.ok
          ? `    <testcase ${attrs}/>\n`
          : `    <testcase ${attrs}><failure>${esc(t.reason || t.message || msgs[t.treeName] || msgs[t.name] || 'failed')}</failure></testcase>\n`
      })
      .join('') +
    extra.map((d) => `    <testcase name="${esc(d.name)}"><failure>${esc(d.reason)}</failure></testcase>\n`).join('') +
    (leftovers.length
      ? `    <system-out>${esc(leftovers.map((l) => [leftoverSummary(l), ...l.items.map((it) => `  ${it.kind} ${it.id ? `${it.type}#${it.id}` : it.type} started in: ${it.label || '(outside a test)'}${it.createdLabel !== undefined && it.createdLabel !== it.label ? ` created in: ${it.createdLabel || '(outside a test)'}` : ''}${leftoverAt(it, locate) ? ` at ${leftoverAt(it, locate)}` : ''}`)].join('\n')).join('\n'))}</system-out>\n`
      : '') +
    `  </testsuite>\n</testsuites>\n`
  // An unwritable path is reported on stderr and never thrown; false tells the caller to exit 1.
  try {
    fs.mkdirSync(path.dirname(path.resolve(junit)), { recursive: true })
    fs.writeFileSync(path.resolve(junit), xml)
    return true
  } catch (e) {
    process.stderr.write(
      `[brighttest ${label || (lane === 'device' ? 'device' : 'headless')}] could not write --junit ${junit}: ${e.message}\n`,
    )
    return false
  }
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
  printLeftovers,
  leftoverSummary,
  buildRooibosJunit,
}
