import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { makeReporter, settleCases, laneFailures, printFailures, buildRooibosJunit } = require('../lib/reporter.js')
const { report } = require('../lib/coverage-headless.js')
const device = require('../lib/device.js')
const { loadConfig } = require('../lib/config.js')

// Real-shaped Rooibos console output for settleCases / the lanes: the START marker cuts a name at about 64 characters,
// the END marker loses its status from 59 characters on, and the report tree keeps about 49.
const startMark = (n) => `>>>>>> It: ${n.length > 64 ? n.slice(0, 61) + '...' : n}>>>>>>>>>`
const endMark = (n, st) => {
  if (n.length <= 58) return st ? `<<<< END It: ${n} (${st}) <<<` : `<<<< END It: ${n} <<<`
  if (n.length === 59) return `<<<< END It: ${n} (${st ? st[0] : ''}...<<`
  if (n.length <= 62) return `<<<< END It: ${n} (...<<`
  return `<<<< END It: ${n.slice(0, 56)}...<<`
}
const x = (tag, n) => `${tag} `.padEnd(n, 'x')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-settle-'))
const file = path.join(dir, 'Spec.spec.bs')
const cfg = { rootDir: dir }
beforeEach(() => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})
afterEach(() => vi.restoreAllMocks())
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))
const at = (n) => `${pathToFileURL(file).href}:${n}`
const printed = () => process.stdout.write.mock.calls.map((c) => c[0]).join('')
const summaryOf = (total, passed, failed) =>
  ` Total: ${total}\n   Passed: ${passed}\n   Crashed: 0\n   Failed: ${failed}\n   Ignored: 0\n RESULT: ${failed ? 'Fail' : 'Success'}\n [END TEST REPORT]\n[Rooibos Result]: ${failed ? 'FAIL' : 'PASS'}\n[Rooibos Shutdown]\n`

// entries: [{ shown, status, line }] streamed in order; tree: raw report-tree lines; returns the output text.
function output(suite, entries, tree, summary) {
  const out = [`> SUITE: ${suite}>>>>>>>>>>>>>>>>>>>>>>>>>>>`, '>>>> Describe: d>>>>>>>>>>>>>>>>>>>>>>>>>>>']
  for (const e of entries) out.push(startMark(e.shown), `  Location: ${at(e.line)}`, '', endMark(e.shown, e.status), '')
  if (tree) out.push(' [START TEST REPORT]', '', `  ${suite} ${at(3)}`, '  |-d', ...tree, '  |', '')
  if (summary) out.push(summary)
  return out.join('\n')
}
// A failed named entry of the report tree, as Rooibos prints it.
const failEntry = (name, line, message) => [
  `  - |--${name.slice(0, 49)}.....FAIL (7ms)`,
  `  |   |--Test : ${at(line)}`,
  `  |   |--Failed at: ${at(line + 2)}`,
  `  |   |--Error Message: ${message}`,
  '  | ',
]
// A failed @params row as Rooibos prints it: the label is the params the row ran with, not a row number, and the
// block carries the source line of the row's `@params(...)` annotation. `failedAt` is the assertion (-1 inside a helper).
const rowEntry = (label, paramLine, message, failedAt = 7) => [
  `  -   |--${label} : ..............................................FAIL (1ms)`,
  `  |     |--Failed at: ${at(failedAt)}`,
  `  |     |--Param Line: ${paramLine}`,
  `  |     |--Error Message: ${message}`,
  '  | ',
]
// The group header Rooibos prints before the failed rows of a later @params test.
const groupHeader = (name, line) => [`  - |--${name.slice(0, 49)}  : `, `  |   |--Test : ${at(line)}`]
// Source of @params tests: returns { src, fn } where fn[i] is the function line of test i (its Location).
function paramsSrc(tests) {
  const src = []
  const fn = []
  for (const t of tests) {
    for (const i of t.ignored || []) src.push(`    @ignoreParams(${i})`)
    for (const v of t.values) src.push(`    @params(${v})`)
    src.push(`    @it("${t.name}")`, '    function _(v)')
    fn.push(src.length)
    src.push('      m.assertTrue(v < 20)', '    end function', '')
  }
  return { src, fn }
}
function run(out, src) {
  fs.writeFileSync(file, src.join('\n'))
  const rep = makeReporter(cfg, false)
  for (const l of out.split('\n')) rep.onLine(l)
  settleCases(rep, out)
  return rep
}
const itLine = (name, ...rest) => [`    @it("${name}")`, ...rest]

describe('failing @params rows of long names (real report shapes)', () => {
  const rowsOf = (rep) => rep.state.cases.map((c) => [c.name, c.ok, c.message])
  const stream = (fn, n) => Array.from({ length: n }, () => ({ shown: x('x', 80), status: null, line: fn }))
  const check = (rep, out) => {
    const { cases } = rep.state
    const lane = laneFailures(out, rep.state.failed, cases)
    const junit = path.join(dir, 'r.xml')
    buildRooibosJunit({ junit, cases, out, failed: lane.failed, crash: null, sawResult: true, lane: 'headless' })
    return { lane, xml: fs.readFileSync(junit, 'utf8') }
  }

  it('maps rows by their @params line, not by the label: values 10, 20, 30 fail rows 1 and 2', () => {
    const name = x('pv', 70)
    const { src, fn } = paramsSrc([{ name, values: [10, 20, 30] }])
    const entries = [0, 1, 2].map(() => ({ shown: name, status: null, line: fn[0] }))
    const out = output('S', entries, [...rowEntry('[20]', 2, 'm20'), ...rowEntry('[30]', 3, 'm30')], summaryOf(3, 1, 2))
    const rep = run(out, src)
    expect(rowsOf(rep)).toEqual([
      [`${name} 0`, true, undefined],
      [`${name} 1`, false, 'm20'],
      [`${name} 2`, false, 'm30'],
    ])
    const { lane, xml } = check(rep, out)
    expect(lane.failed).toBe(2)
    expect(xml).toContain('tests="3" failures="2"')
    expect(xml).toContain(`<testcase name="${name} 1" classname="S" file="Spec.spec.bs"><failure>m20`)
    printFailures(cfg, out, rep.state.cases, false)
    expect(printed()).toContain('Failures (2)')
    expect(printed()).not.toContain('✗ [')
  })

  it('handles string params: the label is the printed value, row 1 fails and there is no extra entry', () => {
    const name = x('ps', 70)
    const { src, fn } = paramsSrc([{ name, values: ['"a"', '"b"'] }])
    const out = output(
      'S',
      stream(fn[0], 2).map((e) => ({ ...e, shown: name })),
      rowEntry('["b"]', 2, 'mb'),
      summaryOf(2, 1, 1),
    )
    const rep = run(out, src)
    expect(rowsOf(rep)).toEqual([
      [`${name} 0`, true, undefined],
      [`${name} 1`, false, 'mb'],
    ])
    expect(check(rep, out).xml).toContain('tests="2" failures="1"')
  })

  it('skips @ignoreParams lines when counting rows', () => {
    const name = x('ip', 70)
    // lines: 1 @ignoreParams(1), 2 @params(2), 3 @params(3): only two rows run
    const { src, fn } = paramsSrc([{ name, values: [2, 3], ignored: [1] }])
    const out = output(
      'S',
      stream(fn[0], 2).map((e) => ({ ...e, shown: name })),
      rowEntry('[3]', 3, 'm3'),
      summaryOf(3, 1, 1),
    )
    const rep = run(out, src)
    expect(rowsOf(rep)).toEqual([
      [`${name} 0`, true, undefined],
      [`${name} 1`, false, 'm3'],
    ])
  })

  it('takes the group from the Param Line when the assertion sits in a helper (Failed at ...:-1)', () => {
    const a = x('lpa', 70)
    const b = x('lpb', 70)
    const { src, fn } = paramsSrc([
      { name: a, values: [1, 2, 3] },
      { name: b, values: [1, 2, 3] },
    ])
    // group b's @params are on lines 9..11; its row 2 (line 11) fails inside a helper
    const entries = [...stream(fn[0], 3), ...stream(fn[1], 3)].map((e, i) => ({ ...e, shown: i < 3 ? a : b }))
    const out = output(
      'S',
      entries,
      [...groupHeader(b, fn[1]), ...rowEntry('[3]', 11, 'helper', -1)],
      summaryOf(6, 5, 1),
    )
    const rep = run(out, src)
    expect(rep.state.cases.filter((c) => !c.ok).map((c) => c.name)).toEqual([`${b} 2`])
    expect(check(rep, out).lane.failed).toBe(1)
  })

  it('keeps two adjacent groups apart: the row of one is not read as the Test location of the next', () => {
    const a = x('ga', 70)
    const b = x('gb', 70)
    const { src, fn } = paramsSrc([
      { name: a, values: [1, 2, 3] },
      { name: b, values: [1, 2] },
    ])
    const entries = [
      ...stream(fn[0], 3).map((e) => ({ ...e, shown: a })),
      ...stream(fn[1], 2).map((e) => ({ ...e, shown: b })),
    ]
    const out = output(
      'S',
      entries,
      [...rowEntry('[3]', 3, 'ma'), ...groupHeader(b, fn[1]), ...rowEntry('[1]', 9, 'mb')],
      summaryOf(5, 3, 2),
    )
    const rep = run(out, src)
    expect(rowsOf(rep)).toEqual([
      [`${a} 0`, true, undefined],
      [`${a} 1`, true, undefined],
      [`${a} 2`, false, 'ma'],
      [`${b} 0`, false, 'mb'],
      [`${b} 1`, true, undefined],
    ])
    expect(check(rep, out).xml).toContain('tests="5" failures="2"')
  })

  it('claims the row of a failing streamed case (known FAIL status) from its own group', () => {
    const { src, fn } = paramsSrc([{ name: 'short p', values: [1, 2] }])
    const entries = [
      { shown: 'short p 0', status: 'PASS', line: fn[0] },
      { shown: 'short p 1', status: 'FAIL', line: fn[0] },
    ]
    const out = output('S', entries, rowEntry('[2]', 2, 'm2'), summaryOf(2, 1, 1))
    const rep = run(out, src)
    printFailures(cfg, out, rep.state.cases, false)
    expect(printed()).toContain('Failures (1)')
    expect(check(rep, out).xml).toContain('tests="2" failures="1"')
  })

  it('never pins a failure of another suite on a pending case: it stays one named failure', () => {
    const name = x('ok', 70)
    const { src, fn } = paramsSrc([{ name, values: [1, 2] }])
    const stray = [...rowEntry('[9]', 2, 'elsewhere')]
    const out = output(
      'A',
      stream(fn[0], 2).map((e) => ({ ...e, shown: name })),
      stray,
      summaryOf(3, 2, 1),
    ).replace(/(\[START TEST REPORT\]\n\n) {2}A [^\n]*/, '$1  Other file:///elsewhere/Other.spec.bs:3')
    const rep = run(out, src)
    expect(rep.state.cases.every((c) => c.ok)).toBe(true)
    const { xml } = check(rep, out)
    expect(xml).toContain('tests="3" failures="1"')
    expect(xml).toMatch(/<testcase name="[^"]*\[9\] \(@params row, line 2\)"><failure>elsewhere/)
    printFailures(cfg, out, rep.state.cases, false)
    expect(printed()).toContain('Failures (1)')
  })
})

describe('@params shapes that need more than a plain annotation list', () => {
  const name = x('sh', 70)
  const rowsOf = (rep) => rep.state.cases.map((c) => [c.status, c.ok])
  // source: annotation lines (written as given), then @it and the function; fn is the function's line
  const build = (annotations) => {
    const src = [
      ...annotations,
      `    @it("${name}")`,
      '    function _(v, w)',
      '      m.assertTrue(true)',
      '    end function',
    ]
    return { src, fn: annotations.length + 2 }
  }
  const stream = (fn, n) => Array.from({ length: n }, () => ({ shown: name, status: null, line: fn }))
  const junitOf = (rep, out) => {
    const junit = path.join(dir, 'sh.xml')
    const failed = laneFailures(out, rep.state.failed, rep.state.cases).failed
    buildRooibosJunit({ junit, cases: rep.state.cases, out, failed, crash: null, sawResult: true, lane: 'headless' })
    return fs.readFileSync(junit, 'utf8')
  }

  it('places a crashed row (no Param Line) by Crashed at and its label: row 1 of three', () => {
    const { src, fn } = paramsSrc([{ name, values: [1, 2, 3] }])
    const crash = [
      `  |   |--[2] : ..............................................CRASH (-1ms)`,
      `  |     |--Crashed at: ${at(fn[0])}`,
      '  |     |',
      "  |     |--Message: 'Dot' Operator attempted with invalid component",
      '  |     |--Stack trace: ',
      '  |       pkg:/source/tests/S.spec.brs(7)',
      '  | ',
    ]
    const out = output('S', stream(fn[0], 3), crash, summaryOf(3, 2, 0).replace('Crashed: 0', 'Crashed: 1'))
    const rep = run(out, src)
    expect(rowsOf(rep)).toEqual([
      ['PASS', true],
      ['CRASH', false],
      ['PASS', true],
    ])
    expect(junitOf(rep, out)).toContain('tests="3" failures="1"')
  })

  it('places a crashed row in the right group when two tests precede it', () => {
    const { src, fn } = paramsSrc([
      { name: 'first test', values: [1, 2] },
      { name, values: [1, 2, 3] },
    ])
    const crash = [
      '  |   |--[3] : ......CRASH (-1ms)',
      `  |     |--Crashed at: ${at(fn[1])}`,
      '  |     |--Message: boom',
      '  | ',
    ]
    const entries = [
      ...Array.from({ length: 2 }, () => ({ shown: x('first test', 70), status: null, line: fn[0] })),
      ...stream(fn[1], 3),
    ]
    const out = output('S', entries, crash, summaryOf(5, 4, 0).replace('Crashed: 0', 'Crashed: 1'))
    expect(rowsOf(run(out, src))).toEqual([
      ['PASS', true],
      ['PASS', true],
      ['PASS', true],
      ['PASS', true],
      ['CRASH', false],
    ])
  })

  it('does not guess between two rows with the same params: both fail as result unknown', () => {
    const { src, fn } = paramsSrc([{ name, values: [1, 1] }])
    const crash = [
      '  |   |--[1] : ......CRASH (-1ms)',
      `  |     |--Crashed at: ${at(fn[0])}`,
      '  |     |--Message: boom',
      '  | ',
    ]
    const out = output('S', stream(fn[0], 2), crash, summaryOf(2, 1, 0).replace('Crashed: 0', 'Crashed: 1'))
    const rep = run(out, src)
    expect(rep.state.cases.map((c) => c.reason && c.reason.slice(0, 15))).toEqual([
      'result unknown:',
      'result unknown:',
    ])
  })

  it('reads an annotation that continues on the next line (first row, then last row)', () => {
    const first = build(['    @params(1,', '      3)', '    @params(2, 3)'])
    const out1 = output('S', stream(first.fn, 2), rowEntry('[1,3]', 1, 'm'), summaryOf(2, 1, 1))
    expect(rowsOf(run(out1, first.src))).toEqual([
      ['FAIL', false],
      ['PASS', true],
    ])
    const last = build(['    @params(1, 0)', '    @params(2,', '      3)'])
    const out2 = output('S', stream(last.fn, 2), rowEntry('[2,3]', 2, 'm'), summaryOf(2, 1, 1))
    expect(rowsOf(run(out2, last.src))).toEqual([
      ['PASS', true],
      ['FAIL', false],
    ])
  })

  it('counts only the @onlyParams rows when there are any', () => {
    const one = build(['    @params(1)', '    @params(2)', '    @onlyParams(3)'])
    expect(rowsOf(run(output('S', stream(one.fn, 1), rowEntry('[3]', 3, 'm'), summaryOf(1, 0, 1)), one.src))).toEqual([
      ['FAIL', false],
    ])
    const two = build(['    @params(1)', '    @onlyParams(2)', '    @onlyParams(3)'])
    expect(rowsOf(run(output('S', stream(two.fn, 2), rowEntry('[3]', 3, 'm'), summaryOf(2, 1, 1)), two.src))).toEqual([
      ['PASS', true],
      ['FAIL', false],
    ])
  })

  it('never shows a row as passed when the spec is unreadable: its rows fail as result unknown, in the file count', () => {
    const { src, fn } = paramsSrc([{ name, values: [10, 20, 30] }])
    const gone = output(
      'S',
      stream(fn[0], 3),
      [...rowEntry('[20]', 2, 'm20'), ...rowEntry('[30]', 3, 'm30')],
      summaryOf(3, 1, 2),
    )
      .split(pathToFileURL(file).href)
      .join('file:///C:/proj/Spec.spec.bs')
    const rep = run(gone, src)
    expect(rep.state.cases.every((c) => !c.ok)).toBe(true)
    expect(rep.state.cases[0].reason).toMatch(/^result unknown: .*@params row/)
    const xml = junitOf(rep, gone)
    expect(xml).toContain('tests="3"')
    expect(xml).not.toContain('(@params row, line')
  })

  it('fails a row whose label matches no annotation (floats, objects): result unknown, not passed', () => {
    const { src, fn } = paramsSrc([{ name, values: [1, 2] }])
    const crash = [
      '  |   |--[2.5] : ......CRASH (-1ms)',
      `  |     |--Crashed at: ${at(fn[0])}`,
      '  |     |--Message: boom',
      '  | ',
    ]
    const out = output('S', stream(fn[0], 2), crash, summaryOf(2, 1, 0).replace('Crashed: 0', 'Crashed: 1'))
    const rep = run(out, src)
    expect(rep.state.cases.every((c) => !c.ok)).toBe(true)
    expect(junitOf(rep, out)).toContain('tests="2"')
  })

  // Two @params tests in one suite: a healthy one (rows pass) and a second whose row Rooibos reports.
  const two = (second) => {
    const g1 = ['    @params(1)', '    @params(2)']
    const src = []
    const fns = []
    for (const [ann, nm] of [
      [g1, 'healthy'],
      [second, name],
    ]) {
      src.push(...ann, `    @it("${nm}")`, '    function _(v, w)')
      fns.push(src.length)
      src.push('      m.assertTrue(true)', '    end function', '')
    }
    return { src, fns }
  }
  const twoOut = (fns, entries, tree, summary) =>
    output(
      'S',
      [...Array.from({ length: 2 }, () => ({ shown: x('healthy', 70), status: null, line: fns[0] })), ...entries],
      tree,
      summary,
    )
  const crashEntry = (label, line) => [
    `  |   |--${label} : ......CRASH (-1ms)`,
    `  |     |--Crashed at: ${at(line)}`,
    '  |     |--Message: boom',
    '  | ',
  ]
  const crashSummary = (total, passed) => summaryOf(total, passed, 0).replace('Crashed: 0', 'Crashed: 1')
  const second = (fns, n) => Array.from({ length: n }, () => ({ shown: name, status: null, line: fns[1] }))
  const statuses = (rep) => rep.state.cases.map((c) => c.status)

  it('compares crash labels as JSON: an object with a bare key and a float', () => {
    const o = two(['    @params({a: 1})', '    @params({a: 2})'])
    const out = twoOut(o.fns, second(o.fns, 2), crashEntry('[{"a":2}]', o.fns[1]), crashSummary(4, 3))
    expect(statuses(run(out, o.src))).toEqual(['PASS', 'PASS', 'PASS', 'CRASH'])
    const f = two(['    @params(1.50)', '    @params(2)'])
    const out2 = twoOut(f.fns, second(f.fns, 2), crashEntry('[1.5]', f.fns[1]), crashSummary(4, 3))
    expect(statuses(run(out2, f.src))).toEqual(['PASS', 'PASS', 'CRASH', 'PASS'])
  })

  it('keeps an unmatched crash inside its own test: the healthy test passes, the crashed test fails as result unknown', () => {
    const o = two(['    @params({a: 1})', '    @params({a: 2})'])
    const out = twoOut(o.fns, second(o.fns, 2), crashEntry('[{"a":3}]', o.fns[1]), crashSummary(4, 3))
    const rep = run(out, o.src)
    expect(statuses(rep)).toEqual(['PASS', 'PASS', 'FAIL', 'FAIL'])
    expect(rep.state.cases[2].reason).toMatch(/^result unknown:/)
    expect(junitOf(rep, out)).toContain('tests="4" failures="2"')
  })

  it('lets a row that already streamed CRASH absorb the entry when its test has no status-less row left', () => {
    const o = two(['    @params({a: 1})', '    @params({a: 2})'])
    const entries = [
      { shown: 'second 0', status: 'PASS', line: o.fns[1] },
      { shown: 'second 1', status: 'CRASH', line: o.fns[1] },
    ]
    const out = twoOut(o.fns, entries, crashEntry('[{"a":3}]', o.fns[1]), crashSummary(4, 3))
    const rep = run(out, o.src)
    expect(statuses(rep)).toEqual(['PASS', 'PASS', 'PASS', 'CRASH'])
    expect(junitOf(rep, out)).toContain('tests="4" failures="1"')
  })

  it('limits an unreadable spec to the test its Param Line falls under', () => {
    const o = two(['    @params({a: 1})', '    @params({a: 2})'])
    const out = twoOut(o.fns, second(o.fns, 2), rowEntry('[{"a":2}]', 9, 'm'), summaryOf(4, 3, 1))
      .split(pathToFileURL(file).href)
      .join('file:///C:/proj/Spec.spec.bs')
    const rep = run(out, o.src)
    expect(statuses(rep)).toEqual(['PASS', 'PASS', 'FAIL', 'FAIL'])
    expect(junitOf(rep, out)).toContain('tests="4"')
  })

  it('does not take a named crash (not a [params] label) for a row', () => {
    const o = two(['    @params(1)', '    @params(2)'])
    const out = twoOut(o.fns, second(o.fns, 2), crashEntry('plain crash test', o.fns[1]), crashSummary(4, 3))
    const rep = run(out, o.src)
    expect(statuses(rep)).toEqual(['PASS', 'PASS', 'PASS', 'PASS'])
    expect(junitOf(rep, out)).toContain('plain crash test')
  })

  it('matches a crash label that holds spaces', () => {
    const b = build(['    @params("a b")', '    @params("c")'])
    const crash = crashEntry('["a b"]', b.fn)
    const out = output('S', stream(b.fn, 2), crash, crashSummary(2, 1))
    expect(statuses(run(out, b.src))).toEqual(['CRASH', 'PASS'])
  })

  it('counts parentheses outside strings only: a "(" inside an argument does not swallow the next annotation', () => {
    const b = build(['    @params("(", 1)', '    @params("b", 2)'])
    const out = output('S', stream(b.fn, 2), rowEntry('["b",2]', 2, 'm'), summaryOf(2, 1, 1))
    expect(statuses(run(out, b.src))).toEqual(['PASS', 'FAIL'])
  })

  it('reads an annotation that continues over four lines', () => {
    const b = build(['    @params(1,', '      2,', '      3,', '      4)', '    @params(5, 6, 7, 8)'])
    const out = output('S', stream(b.fn, 2), rowEntry('[1,2,3,4]', 1, 'm'), summaryOf(2, 1, 1))
    expect(statuses(run(out, b.src))).toEqual(['FAIL', 'PASS'])
  })

  it('reads a name back through the quote form Rooibos prints in its markers', () => {
    const quoted = 'say "hi" ' + 'q'.repeat(70)
    const src = [`    @it("${quoted.replace(/"/g, '""')}")`, '    function _()', '    end function']
    const out = output('Q', [{ shown: quoted.replace(/"/g, "''"), status: null, line: 2 }], [], summaryOf(1, 1, 0))
    expect(run(out, src).state.cases[0].name).toBe(quoted)
  })

  it('keeps a failed @params row whose label equals the name of a streamed case', () => {
    const o = output('Other', [], rowEntry('[2]', 2, 'x'), summaryOf(2, 1, 1))
    const junit = path.join(dir, 'ac.xml')
    buildRooibosJunit({
      junit,
      cases: [{ suite: 'S', name: '[2]', ok: true }],
      out: o,
      failed: 1,
      crash: null,
      sawResult: true,
      lane: 'headless',
    })
    expect(fs.readFileSync(junit, 'utf8')).toMatch(/\(@params row, line 2\)"><failure>x/)
  })
})

describe('placing report entries', () => {
  const name = x('inh', 70)
  const { src, fn } = paramsSrc([{ name, values: [1, 2] }])
  const rows = (suite) => [0, 1].map(() => ({ suite, shown: name, status: null, line: fn[0] }))
  const parts = (suite) => output(suite, rows(suite), [], '').split('\n')

  it('tells inherited tests apart by the suite of the report header (one Location, two suites)', () => {
    const a = parts('A').join('\n')
    const b = parts('B').join('\n')
    const out =
      a +
      '\n' +
      b +
      `\n [START TEST REPORT]\n\n  A ${at(3)}\n  B ${at(3)}\n  |-d\n` +
      rowEntry('[2]', 2, 'mb').join('\n') +
      '\n' +
      summaryOf(4, 3, 1)
    const rep = run(out, src)
    expect(rep.state.cases.map((c) => [c.suite, c.ok])).toEqual([
      ['A', true],
      ['A', true],
      ['B', true],
      ['B', false],
    ])
  })

  it('does not fail a case whose own END marker says PASS: the entry stays a failure of its own', () => {
    const short = paramsSrc([{ name: 'short p', values: [1, 2] }])
    const entries = [0, 1].map((i) => ({ shown: `short p ${i}`, status: 'PASS', line: short.fn[0] }))
    const out = output('S', entries, rowEntry('[2]', 2, 'm2'), summaryOf(2, 1, 1))
    const rep = run(out, short.src)
    expect(rep.state.cases.every((c) => c.ok)).toBe(true)
    expect(laneFailures(out, rep.state.failed, rep.state.cases).failed).toBe(1)
    printFailures(cfg, out, rep.state.cases, false)
    expect(printed()).toContain('Failures (1)')
  })

  it('passes a case when the run was cut after the report but before the summary', () => {
    const out = output('S', rows('S'), rowEntry('[2]', 2, 'm2'), '')
    const rep = run(out, src)
    expect(rep.state.cases.map((c) => c.ok)).toEqual([true, false])
  })

  it('prefers the exact entry of a case over a same-named entry without a location', () => {
    const long = x('same', 80)
    const text = [
      '> SUITE: S>>>>>>>>>>',
      startMark(long),
      `  Location: ${at(2)}`,
      endMark(long, null),
      startMark(long),
      endMark(long, null),
      ' [START TEST REPORT]',
      '',
      `  S ${at(3)}`,
      `  - |--${long.slice(0, 49)}.....FAIL (7ms)`,
      '  |   |--Error Message: no location',
      '  | ',
      ...failEntry(long, 2, 'with location'),
      summaryOf(2, 0, 2),
    ].join('\n')
    const rep = run(text, itLine(long, '    function _()', '    end function'))
    expect(rep.state.cases.map((c) => c.message)).toEqual(['with location', 'no location'])
  })
})

describe('the report tree parser stops each entry at its own block', () => {
  const { parseEngineOutput } = require('../lib/rooibos-output.js')
  const real = (lines) => parseEngineOutput(lines.join('\n')).failures
  it('does not read the next group header Test location into a row (separator between)', () => {
    const [row] = real([...rowEntry('[3]', 3, 'ma'), ...groupHeader('gb', 16), ...rowEntry('[1]', 9, 'mb')])
    expect(row).toMatchObject({ loc: '', paramLine: 3, message: 'ma' })
  })
  it('stops at a group header even without a separator', () => {
    const [first] = real(['  - |--first one : ....FAIL (1ms)', '  |   |--Error Message: m1', ...groupHeader('gb', 16)])
    expect(first.loc).toBe('')
  })
  it('reads the Test location, Param Line, message and suite of an entry', () => {
    const out = [`  Suite ${at(3)}`, ...failEntry('named test', 10, 'mm'), ...rowEntry('[1]', 4, 'rr')]
    const [named, row] = real(out)
    expect(named).toMatchObject({ suite: 'Suite', loc: at(10), message: 'mm', paramLine: null })
    expect(row).toMatchObject({ paramLine: 4, message: 'rr', loc: '' })
  })
})

describe('a short failing name that prefixes a longer failing name', () => {
  const long = x('when the user does something unusual with the screen', 88)
  const short = long.slice(0, 43)
  it.each(['PlainSuite', 'NodeSuite'])('keeps each failure on its own tree entry (%s)', (suite) => {
    const src = [
      ...itLine(long, '    function _()', '      m.assertTrue(false)', '    end function'),
      ...itLine(short, '    function _()', '      m.assertTrue(false)', '    end function'),
    ]
    const out = output(
      suite,
      [
        { shown: long, status: null, line: 2 },
        { shown: short, status: 'FAIL', line: 6 },
      ],
      [...failEntry(long, 2, 'long failed'), ...failEntry(short, 6, 'short failed')],
      summaryOf(2, 0, 2),
    )
    const rep = run(out, src)
    const [a, b] = rep.state.cases
    expect([a.name, a.ok, a.message, a.treeName]).toEqual([long, false, 'long failed', long.slice(0, 49)])
    expect([b.name, b.ok, b.message, b.treeName]).toEqual([short, false, 'short failed', short])
    expect(laneFailures(out, rep.state.failed, rep.state.cases).failed).toBe(2)
  })
})

describe('a tree failure at another location', () => {
  it('is never taken by a passing case that shares its cut name', () => {
    const name = x('shared', 80)
    const src = [
      ...itLine(name, '    function _()', '    end function'),
      ...itLine(name, '    function _()', '    end function'),
    ]
    // the report lists a failure of a test at line 20 (not in this run's cases); the case at line 2 passed
    const out = output(
      'Loc',
      [{ shown: name, status: null, line: 2 }],
      failEntry(name, 20, 'elsewhere'),
      summaryOf(2, 1, 1),
    )
    const rep = run(out, src)
    expect(rep.state.cases[0].ok).toBe(true)
    expect(rep.state.cases[0].treeName).toBeUndefined()
  })
})

describe('no report was printed', () => {
  const name = x('fail', 80)
  const src = itLine(name, '    function _()', '      m.assertTrue(false)', '    end function')
  const stream = output('Cut', [{ shown: name, status: null, line: 2 }], null, '')
  const crashed = stream + "\n------ Finished 'pkg' execution [EXIT_BRIGHTSCRIPT_CRASH] ------\n"

  it.each([
    ['a run killed before the report', stream],
    ['an engine crash after the case', crashed],
  ])('%s: a case with a cut status is failed, never passed', (_, out) => {
    const rep = run(out, src)
    const [k] = rep.state.cases
    expect([k.name, k.ok]).toEqual([name, false])
    expect(k.reason).toBe('result unknown: the run ended before the report')
    expect(rep.state.passed).toBe(0)
    expect(rep.state.failed).toBe(1)
    const junit = path.join(dir, 'r.xml')
    buildRooibosJunit({
      junit,
      cases: rep.state.cases,
      out,
      failed: laneFailures(out, rep.state.failed, rep.state.cases).failed,
      crash: null,
      killReason: 'timeout',
      sawResult: false,
      lane: 'headless',
    })
    const xml = fs.readFileSync(junit, 'utf8')
    expect(xml).toContain('result unknown: the run ended before the report')
    expect(xml).not.toMatch(new RegExp(`<testcase name="${name}"[^>]*/>`))
  })
})

describe('a failing 55-character name whose END marker keeps its status', () => {
  it('is one failure with its tree message, not the case plus a second tree-only entry', () => {
    const name = x('fail', 55)
    const src = itLine(name, '    function _()', '      m.assertTrue(false)', '    end function')
    const out = output(
      'One',
      [{ shown: name, status: 'FAIL', line: 2 }],
      failEntry(name, 2, 'only once'),
      summaryOf(1, 0, 1),
    )
    const rep = run(out, src)
    const junit = path.join(dir, 'r.xml')
    buildRooibosJunit({ junit, cases: rep.state.cases, out, failed: 1, crash: null, sawResult: true, lane: 'headless' })
    const xml = fs.readFileSync(junit, 'utf8')
    expect((xml.match(/<failure>/g) || []).length).toBe(1)
    expect(xml).toContain('tests="1" failures="1"')
    printFailures(cfg, out, rep.state.cases, false)
    expect(printed()).toContain('Failures (1)')
  })
})

describe('names and messages that the cut makes ambiguous', () => {
  it('reads back a name written with doubled quotes', () => {
    const name = 'say "hi" ' + 'q'.repeat(70)
    const src = [`    @it("${name.replace(/"/g, '""')}")`, '    function _()', '    end function']
    const rep = run(output('Q', [{ shown: name, status: null, line: 2 }], [], summaryOf(1, 1, 0)), src)
    expect(rep.state.cases[0].name).toBe(name)
  })

  it('gives two failing names cut to the same 49 characters their own messages', () => {
    const a = x('shared prefix of the two long names a', 80).replace(/x+$/, 'A'.repeat(40))
    const b = a.slice(0, 60) + 'B'.repeat(20)
    const src = [
      ...itLine(a, '    function _()', '    end function'),
      ...itLine(b, '    function _()', '    end function'),
    ]
    const out = output(
      'Same',
      [
        { shown: a, status: null, line: 2 },
        { shown: b, status: null, line: 5 },
      ],
      [...failEntry(a, 2, 'message A'), ...failEntry(b, 5, 'message B')],
      summaryOf(2, 0, 2),
    )
    const rep = run(out, src)
    expect(rep.state.cases.map((c) => [c.name, c.message])).toEqual([
      [a, 'message A'],
      [b, 'message B'],
    ])
    const junit = path.join(dir, 'r.xml')
    buildRooibosJunit({ junit, cases: rep.state.cases, out, failed: 2, crash: null, sawResult: true, lane: 'headless' })
    const xml = fs.readFileSync(junit, 'utf8')
    expect(xml).toContain('message A')
    expect(xml).toContain('message B')
  })
})

describe('tests the summary counts that nothing names', () => {
  const out = summaryOf(3, 3, 0)
  const cases = [
    { suite: 'S', name: 'one', ok: true },
    { suite: 'S', name: 'two', ok: true },
  ]

  it('printFailures lists the unreported entry, as the JUnit file does', () => {
    printFailures(cfg, out, cases, false)
    expect(printed()).toContain('Failures (1)')
    expect(printed()).toContain('(unreported test 1)')
    const junit = path.join(dir, 'r.xml')
    buildRooibosJunit({ junit, cases, out, failed: 1, crash: null, sawResult: true, lane: 'headless' })
    expect(fs.readFileSync(junit, 'utf8')).toContain('(unreported test 1)')
  })

  it('fails the coverage lane run (exit 1) when the summary total exceeds the streamed cases', () => {
    const state = { cases, passed: 2, failed: 0 }
    expect(report({ out, cfg, opts: {}, killReason: null, coverage: false, state, color: false })).toBe(1)
  })

  it('does not treat a tree failure whose name equals a streamed case as a second entry', () => {
    const o = output('S', [], [`  - |--known name : .....FAIL (1ms)`, '  | '], summaryOf(1, 0, 1))
    const junit = path.join(dir, 'r.xml')
    buildRooibosJunit({
      junit,
      cases: [{ suite: 'S', name: 'known name', ok: true }],
      out: o,
      failed: 0,
      crash: null,
      sawResult: true,
      lane: 'headless',
    })
    expect(fs.readFileSync(junit, 'utf8')).toContain('tests="1"')
  })
})

describe('the device lane settles cut END markers the same way', () => {
  function fakeChild(out) {
    const c = new EventEmitter()
    c.stdout = new EventEmitter()
    c.stderr = new EventEmitter()
    c.kill = () => setTimeout(() => c.emit('close', null, 'SIGKILL'), 1)
    setTimeout(() => {
      c.stdout.emit('data', Buffer.from(out))
      c.emit('close', 0)
    }, 5)
    return c
  }
  const deps = (out) => ({
    engineFor: () => ({ kind: 'rooibos', version: '5.16.4', stamp: null }),
    acquireForLane: async () => ({ lease: { addChild() {}, release() {} } }),
    homeBeforeDeploy: async () => null,
    spawn: () => fakeChild(out),
  })
  const runDevice = async (out, src) => {
    fs.writeFileSync(file, src.join('\n'))
    const dcfg = loadConfig(dir, null)
    const junit = path.join(dir, 'dev.xml')
    const code = await device.run(dcfg, { host: '127.0.0.1', password: 'pw', junit }, deps(out))
    return { code, xml: fs.readFileSync(junit, 'utf8') }
  }
  const pass = x('pass', 70)
  const fail = x('fail', 80)
  const src = [
    ...itLine(pass, '    function _()', '    end function'),
    ...itLine(fail, '    function _()', '    end function'),
  ]

  it('lists a passing long name and keeps the failing one with its message', async () => {
    const out =
      output(
        'Dev',
        [
          { shown: pass, status: null, line: 2 },
          { shown: fail, status: null, line: 5 },
        ],
        failEntry(fail, 5, 'device boom'),
        summaryOf(2, 1, 1),
      ) + '\n[Rooibos Result]\n'
    const { code, xml } = await runDevice(out, src)
    expect(code).toBe(1)
    expect(xml).toContain('tests="2" failures="1"')
    expect(xml).toMatch(new RegExp(`<testcase name="${pass}" classname="Dev" file="[^"]+"/>`))
    expect(xml).toContain(`<testcase name="${fail}" classname="Dev"`)
    expect(xml).toContain('device boom')
    expect(printed()).toContain('1 passed, 1 failed')
  })

  it('fails the run and names the missing test when a stream line is lost', async () => {
    const out = output('Dev', [{ shown: pass, status: null, line: 2 }], [], summaryOf(2, 2, 0)) + '\n[Rooibos Result]\n'
    const { code, xml } = await runDevice(out, src)
    expect(code).toBe(1)
    expect(xml).toContain('tests="2" failures="1"')
    expect(xml).toContain('(unreported test 1)')
  })

  it('prints no more passed than Rooibos counted', async () => {
    const out =
      output(
        'Dev',
        [0, 1, 2].map((i) => ({ shown: `short ${i}`, status: 'PASS', line: 2 + i })),
        failEntry('stray', 40, 'stray failed'),
        summaryOf(3, 2, 1),
      ) + '\n[Rooibos Result]\n'
    const { code } = await runDevice(out, src)
    expect(code).toBe(1)
    expect(printed()).toContain('2 passed, 1 failed')
  })
})
