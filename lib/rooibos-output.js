'use strict'

// Engine (Rooibos) console output, parsed once. `parseEngineOutput(raw)` strips ANSI codes and splits into lines a
// single time, then fills every field from those same lines:
//   lines     ANSI-free output lines
//   summary   the end-of-run `Total/Passed/Crashed/Failed/Ignored` block (last one wins) or null
//   failures  every FAIL/CRASH tree entry, not de-duplicated: [{ idx, name, status, loc, paramLine, crashedAt, message, suite, file }]
//   tree      every test line of the final report tree: [{ name, status: PASS|FAIL|CRASH }]
//   cases     tree cases that never ran (dropped after an @async stall or a count mismatch): [{ name, reason }]
//   crash     { reason, cases } when the engine died abnormally, else null
//   leftovers what a suite left running (patched engines only), one entry per suite that left something:
//             [{ suite, timers, animations, tasks, stopped, items: [{ kind, type, id, label }] }]
// Also: treeFailed (names of FAIL/CRASH tree entries), messages (failure text keyed by test name), resultFail
// (a `RESULT: Fail` line was printed). Also hosts the LCOV extractor (parseLcov).

// The one ANSI (SGR) escape matcher for this module's callers.
const ANSI = /\x1b\[[0-9;]*m/g
const stripAnsi = (s) => String(s).replace(ANSI, '')
const splitLines = (s) => String(s).split(/\r\n|\r|\n/)

// A failed/crashed report-tree line. Rooibos pads with fillText(..., 60), so a long name loses the ` : ` and prints
// `|--name.....CRASH`; anchored to end of line so a passing test whose name contains "CRASH" never matches.
const TREE_FAIL = /\|--(.*?)(?:\s*:\s*\.*|\.{3,})\s*(FAIL|CRASH)(?:\s*\(-?\d+ms\))?\s*$/
// Every test line in the final report tree (`| |--name : ....PASS (3ms)`). Group lines (`|-name`) and
// `|   |--Test : file://...` detail lines never match.
const TREE_CASE = /^\s*\|\s+\|--(.*?)(?:\s*:\s*\.*|\.{3,})\s*(PASS|FAIL|CRASH)(?:\s*\(-?\d+ms\))?\s*$/
// Ends the detail block of a tree entry: the next test or group line (`- |--name : `), or the ` | ` separator.
const TREE_BLOCK_END = /^\s*\|\s*$|^\s*-?\s*\|--.*\s:\s*\.*\s*(?:(?:PASS|FAIL|CRASH)\b.*)?$/
// `------ Finished '<pkg>' execution [EXIT_BRIGHTSCRIPT_CRASH] ------`; any exit reason but EXIT_USER_NAV is abnormal.
const CRASH_LINE = /^\s*-{2,}\s*Finished\b.*\bexecution\s+\[(EXIT_(?!USER_NAV\])[A-Z_]+)\]/

// Rooibos prints an authoritative end-of-run summary inside its [START/END TEST REPORT] block. The per-test
// `<<<< END It:` markers are padded to a fixed width, so a long name truncates the `(PASS|FAIL)` and the marker stops
// matching; the summary is the source of truth for the tally. Returns null if no summary block was found.
function summaryOf(lines) {
  let s = null
  for (const line of lines) {
    let m = line.match(/^\s*Total:\s*(\d+)\s*$/) // "Total:" only, not "Total Coverage:"
    if (m) {
      s = { total: +m[1], passed: 0, crashed: 0, failed: 0, ignored: 0 }
      continue
    }
    if (!s) continue // ignore Passed:/Failed: that appear before any Total: (defensive)
    if ((m = line.match(/^\s*Passed:\s*(\d+)/))) {
      s.passed = +m[1]
      continue
    }
    if ((m = line.match(/^\s*Crashed:\s*(\d+)/))) {
      s.crashed = +m[1]
      continue
    }
    if ((m = line.match(/^\s*Failed:\s*(\d+)/))) {
      s.failed = +m[1]
      continue
    }
    if ((m = line.match(/^\s*Ignored:\s*(\d+)/))) {
      s.ignored = +m[1]
      continue
    }
  }
  return s // last "Total:" block wins → the grand total
}

// Names in the markers and the tree are cut to a fixed width by Rooibos: the START marker keeps the full name, the
// END marker keeps ~56 characters plus `...` (and loses its `(PASS)` status), and the tree keeps ~49. So a name is
// normalised (trailing `...` removed) and two names match when they are equal or, for long names (>= 40 chars), when
// one is a prefix of the other. Short names must match exactly so `sync 1` never matches `sync 10`.
const normName = (n) =>
  String(n)
    .trim()
    .replace(/\s*\.{3}$/, '')
    .trim()
function sameName(a, b) {
  a = normName(a)
  b = normName(b)
  if (a === b) return true
  const [short, long] = a.length <= b.length ? [a, b] : [b, a]
  return short.length >= 40 && long.startsWith(short)
}
// An @params case prints `[1,2]` in the tree but `<name> 0`, `<name> 1`... in the streamed markers, so it can only
// be matched by position.
const isParamsName = (n) => /^\[.*\]$/.test(n)

// Names of the `It:` start markers and the `END It:` markers, in order.
function markers(lines) {
  const ended = []
  const started = []
  for (const line of lines) {
    let m = line.match(/<<<<\s*END It:\s+(.+?)\s*(?:\((?:PASS|FAIL|CRASH)\)\s*)?<*\s*$/)
    if (m) {
      ended.push(m[1])
      continue
    } // a truncated END (long name) has no status but the case did finish
    if ((m = line.match(/^\s*>{6}\s*It:\s*(.+?)\s*>{2,}\s*$/))) started.push(m[1])
  }
  return { ended, started }
}

// Cases Rooibos lists in its report tree as PASS that never streamed an `END It` marker, when its own summary
// counted fewer tests than the tree lists, or when a streamed `It:` start marker never got its END. This is what
// an @async case in an @SGNode suite does when it never calls m.done() before its timeout: the node stops running
// the suite, the remaining cases are never executed (even a failing assertion in one still shows PASS), and the
// summary prints `Total: 0 ... RESULT: Success`. The summary gate alone is not enough: Rooibos counts @ignore'd tests
// in `Total` while the tree omits them, so an unfinished `It:` marker also opens the gate.
// Not detected: a case the node suite skipped with @ignore before the stall is listed as PASS with no END marker and
// `Ignored: 0`, so it cannot be told apart from a dropped case and is counted as one.
function droppedOf(summary, tree, mk) {
  if (!summary) return []
  const { ended, started } = mk
  const pool = ended.slice()
  const take = (name) => {
    const i = pool.findIndex((e) => sameName(e, name))
    if (i < 0) return false
    pool.splice(i, 1)
    return true
  }
  const open = started.find((n) => !take(n))
  if (summary.total >= tree.length && open === undefined) return []

  const left = ended.slice()
  const takeLeft = (name) => {
    const i = left.findIndex((e) => sameName(e, name))
    if (i < 0) return false
    left.splice(i, 1)
    return true
  }
  const ran = tree.map((t) => (isParamsName(t.name) ? null : takeLeft(t.name)))
  // @params cases: whatever streamed END markers are left over belong to them, in order.
  let spare = left.length
  tree.forEach((t, i) => {
    if (ran[i] === null) {
      ran[i] = spare > 0
      if (spare > 0) spare--
    }
  })

  const missing = tree.filter((t, i) => !ran[i] && t.status === 'PASS') // a FAIL/CRASH entry is counted as a tree failure
  const stalled =
    open === undefined
      ? null
      : missing.find((t) => sameName(t.name, open)) ||
        (tree.some((t) => sameName(t.name, open)) ? undefined : missing.find((t) => isParamsName(t.name))) // else: do not guess
  return missing.map((t) => {
    const reason =
      t === stalled
        ? 'started but never finished: an @async case must call m.done() before its timeout; the suite stopped here'
        : open !== undefined
          ? `never ran: the suite stopped at "${normName(open)}" (an @async case that never called m.done() before its timeout); the PASS shown for it is not real (or it is an @ignore'd case)`
          : `never ran: Rooibos counted ${summary.total} test(s) but its report lists ${tree.length}; the PASS shown for it is not real (or it is an @ignore'd case)`
    return { name: t.name, reason }
  })
}

// The engine prints the `Finished ... [EXIT_*]` line when the BrightScript run dies on a runtime error it cannot
// catch. A clean run is stopped by brighttest at the Rooibos shutdown marker before this line. Anything streamed
// before the crash looks green, so the crash is its own failure: the case that was running (an `It:` marker with no
// END) is reported failed, or one `run crashed` entry when no case was open.
// The engine prints the failing line just before `Finished ... [EXIT_*]`: `pkg:/<file>(<line>,<cols>): <message>`. It
// names no function. Returns that text, or null when the line before Finished is something else.
function crashLocation(lines) {
  const fin = lines.findIndex((l) => CRASH_LINE.test(l))
  for (let i = fin - 1; i >= 0 && fin - i <= 3; i--) {
    const m = lines[i].match(/^\s*(pkg:\/\S+?\(\d+[^)]*\)):\s*(.+?)\s*$/)
    if (m) return `${m[1]}: ${m[2]}`
  }
  return null
}

function crashOf(lines, mk) {
  // A native engine abort (for example a canvas addon throwing off the JS thread) kills the process without the
  // `Finished ... [EXIT_*]` line, so the FATAL line itself is the crash marker.
  const reason =
    (lines.map((l) => l.match(CRASH_LINE)).find(Boolean) || [])[1] ||
    (lines.some((l) => /^FATAL ERROR:/.test(l) || l.includes('napi_throw')) ? 'native FATAL ERROR' : null)
  if (!reason) return null
  const pool = mk.ended.slice()
  const open = mk.started.filter((n) => {
    const i = pool.findIndex((e) => sameName(e, n))
    if (i < 0) return true
    pool.splice(i, 1)
    return false
  })
  const at = crashLocation(lines)
  const where = at ? `; the engine reported ${at} (that code can belong to a node an earlier case left running)` : ''
  const why = `the run crashed (${reason}) before this case finished; the engine stopped, so later cases never ran${where}`
  const cases = open.length
    ? open.map((name) => ({ name, reason: why }))
    : [
        {
          name: 'run crashed',
          reason: `the run crashed (${reason}) and the results are incomplete: cases that had not started are not listed${where}`,
        },
      ]
  return { reason, cases }
}

// Each failed test's error message from the report tree, keyed by test name.
function messagesOf(lines) {
  const msgs = {}
  let pending = null
  for (const line of lines) {
    let m = line.match(TREE_FAIL)
    if (m) {
      pending = m[1].trim()
      continue
    }
    if (pending) {
      // A failed test reports `Error Message:`; a crashed one reports `Message:` (the runtime error text).
      m = line.match(/(?:Error )?Message:\s*(.+)$/)
      if (m) {
        msgs[pending] = m[1].replace(/\s*\(runtime error &h[0-9a-f]+\)/i, '').trim()
        pending = null
      }
    }
  }
  return msgs
}

// The leftover report the patched Rooibos prints after a suite (docs/writing-tests/timers-and-leftovers.md):
//   LEFTOVERS timers=2 animations=0 tasks=1 stopped=false suite=<name>
//   LEFTOVER timer Timer#<id> started in: <group > test> created in: <group > test> at <file>:<line>
// `#<id>` only when the node has an id; ` at <file>:<line>` (the staged .brs location of the statement that started it)
// only when the engine reports it (brs-node BRS-31 with rooibos ROO-LEFTOVERS-LOC), so both forms parse. ` created in:
// <group > test>` (the label current when the node was constructed, brs-node BRS-98) only when the runner prints it.
// The suite name is last on the summary line because it may hold spaces and `=`.
const LEFTOVERS_LINE = /^\s*LEFTOVERS timers=(\d+) animations=(\d+) tasks=(\d+) stopped=(true|false) suite=(.*?)\s*$/
const LEFTOVER_ITEM =
  /^\s*LEFTOVER (timer|animation|task) (\S+) started in: (.*?)(?: created in: (.*?))?(?: at (\S+):(\d+))?\s*$/

// Task-thread output can land between a LEFTOVERS line and its LEFTOVER lines: skip up to this many other lines.
const LEFTOVER_GAP = 5

function leftoversOf(lines) {
  const found = []
  let current = null
  let gap = 0
  for (const line of lines) {
    let m = line.match(LEFTOVERS_LINE)
    if (m) {
      current = { suite: m[5], timers: +m[1], animations: +m[2], tasks: +m[3], stopped: m[4] === 'true', items: [] }
      found.push(current)
      gap = 0
      continue
    }
    if (current && (m = line.match(LEFTOVER_ITEM))) {
      const [type, ...id] = m[2].split('#')
      current.items.push({
        kind: m[1],
        type,
        id: id.join('#'),
        label: m[3],
        ...(m[4] === undefined ? {} : { createdLabel: m[4] }),
        ...(m[5] ? { file: m[5], line: +m[6] } : {}),
      })
      gap = 0
    } else if (current && ++gap > LEFTOVER_GAP) current = null
  }
  return found
}

function parseEngineOutput(raw) {
  if (raw && typeof raw === 'object' && Array.isArray(raw.lines)) return raw // already parsed
  const lines = splitLines(raw == null ? '' : raw).map(stripAnsi)
  const tree = []
  const treeFailed = []
  const failures = []
  let treeSuite = ''
  let treeFile = ''
  for (const [i, line] of lines.entries()) {
    let m = line.match(TREE_FAIL)
    if (m && !treeFailed.includes(m[1].trim())) treeFailed.push(m[1].trim())
    // A suite header of the tree: `  <Suite> file://...:N`.
    const head = line.match(/^ {1,3}(?![|\s-])(.+?)\s+file:\/\/(\S+?):\d+\s*$/)
    if (head) {
      treeSuite = head[1].trim()
      treeFile = head[2]
    }
    if (m) {
      // Every failed entry, not de-duplicated: two long names cut to the same prefix stay two entries. The block
      // under it (up to the next entry, group header or ` | ` separator) carries what ties it back to its streamed
      // case: `loc` (a `|--Test : file://...:N` line), `paramLine` (a failed @params row prints the source line of its
      // `@params(...)` annotation; its label `[...]` is the printed params, not a row number), and the `message`.
      let loc = ''
      let paramLine = null
      let crashedAt = ''
      let message = ''
      for (let j = i + 1; j < lines.length && j <= i + 8 && !TREE_BLOCK_END.test(lines[j]); j++) {
        let t
        if (!loc && (t = lines[j].match(/\|--Test\s*:\s*(\S+)/))) loc = t[1]
        if (paramLine === null && (t = lines[j].match(/\|--Param Line:\s*(\d+)/))) paramLine = +t[1]
        if (!crashedAt && (t = lines[j].match(/\|--Crashed at:\s*(\S+)/))) crashedAt = t[1]
        if (!message && (t = lines[j].match(/(?:Error )?Message:\s*(.+)$/)))
          message = t[1].replace(/\s*\(runtime error &h[0-9a-f]+\)/i, '').trim()
      }
      failures.push({
        idx: failures.length,
        name: m[1].trim(),
        status: m[2],
        loc,
        paramLine,
        crashedAt,
        message,
        suite: treeSuite,
        file: treeFile,
      })
    }
    if ((m = line.match(TREE_CASE))) tree.push({ name: m[1].trim(), status: m[2] })
  }
  const summary = summaryOf(lines)
  const mk = markers(lines)
  return {
    lines,
    summary,
    tree,
    treeFailed,
    failures,
    cases: droppedOf(summary, tree, mk),
    crash: crashOf(lines, mk),
    messages: messagesOf(lines),
    leftovers: leftoversOf(lines),
    resultFail: lines.some((l) => /^\s*RESULT:\s*Fail\b/i.test(l)),
  }
}

// Parse a clean lcov.info string into [{ file, total, covered, uncovered:[lineNo,…] }].
function parseLcov(text) {
  const files = []
  let cur = null
  for (const raw of splitLines(text)) {
    const line = raw.trim()
    if (line.startsWith('SF:')) {
      cur = { file: line.slice(3), total: 0, covered: 0, uncovered: [] }
      continue
    }
    if (!cur) continue
    if (line.startsWith('DA:')) {
      const m = /^DA:(\d+),(\d+)$/.exec(line)
      if (m) {
        cur.total++
        if (+m[2] > 0) cur.covered++
        else cur.uncovered.push(+m[1])
      }
      continue
    }
    if (line === 'end_of_record') {
      files.push(cur)
      cur = null
    }
  }
  return files
}

module.exports = { normName, sameName, stripAnsi, splitLines, parseEngineOutput, parseLcov }
