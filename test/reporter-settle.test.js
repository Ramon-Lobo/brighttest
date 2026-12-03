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
// A failed @params row: named `[k]`, with no `Test :` line.
const rowEntry = (k, line, message) => [
  `  -   |--[${k}] : ..............................................FAIL (1ms)`,
  `  |     |--Failed at: ${at(line + 1)}`,
  `  |     |--Param Line: 8`,
  `  |     |--Error Message: ${message}`,
  '  | ',
]
function run(out, src) {
  fs.writeFileSync(file, src.join('\n'))
  const rep = makeReporter(cfg, false)
  for (const l of out.split('\n')) rep.onLine(l)
  settleCases(rep, out)
  return rep
}
const itLine = (name, ...rest) => [`    @it("${name}")`, ...rest]

describe('a failing @params row of a long name', () => {
  const name = x('par', 70)
  const src = [`    @it("${name}")`, '    function _(v)', '      m.assertTrue(v < 2)', '    end function']
  const entries = [0, 1, 2].map(() => ({ shown: name, status: null, line: 2 }))
  const out = output(
    'Par',
    entries,
    [...rowEntry(2, 2, 'row one failed'), ...rowEntry(3, 2, 'row two failed')],
    summaryOf(3, 1, 2),
  )

  it('settles each row by its index: row 0 passes, rows 1 and 2 fail, under the full name', () => {
    const rep = run(out, src)
    expect(rep.state.cases.map((c) => [c.name, c.ok])).toEqual([
      [`${name} 0`, true],
      [`${name} 1`, false],
      [`${name} 2`, false],
    ])
    expect(rep.state.cases.map((c) => c.message)).toEqual([undefined, 'row one failed', 'row two failed'])
    expect(rep.state.passed).toBe(1)
    expect(rep.state.failed).toBe(2)
  })

  it('reports each failure once, with suite, file and its own message, and JUnit agrees with the summary', () => {
    const rep = run(out, src)
    const { cases } = rep.state
    const junit = path.join(dir, 'r.xml')
    const lane = laneFailures(out, rep.state.failed, cases)
    expect(lane.failed).toBe(2)
    buildRooibosJunit({ junit, cases, out, failed: lane.failed, crash: null, sawResult: true, lane: 'headless' })
    const xml = fs.readFileSync(junit, 'utf8')
    expect(xml).toContain('tests="3" failures="2"')
    expect(xml).toContain(`<testcase name="${name} 1" classname="Par" file="Spec.spec.bs"><failure>row one failed`)
    expect(xml).toContain(`<testcase name="${name} 2" classname="Par" file="Spec.spec.bs"><failure>row two failed`)
    process.stdout.write.mockClear()
    printFailures(cfg, out, cases, false)
    expect(printed()).toContain('Failures (2)')
    expect(printed()).not.toContain('✗ [')
  })

  it('prints a passed count that matches the summary (coverage lane headline)', () => {
    const rep = run(out, src)
    process.stdout.write.mockClear()
    const code = report({ out, cfg, opts: {}, killReason: null, coverage: false, state: rep.state, color: false })
    expect(code).toBe(1)
    expect(printed()).toContain('1 passed, 2 failed')
  })

  it('never prints more passed than Rooibos counted', () => {
    const o = summaryOf(3, 2, 1)
    const cases = [0, 1, 2].map((i) => ({ suite: 'S', name: `t${i}`, ok: true }))
    const state = { cases, passed: 3, failed: 0 }
    report({ out: o, cfg, opts: {}, killReason: null, coverage: false, state, color: false })
    expect(printed()).toContain('2 passed, 1 failed')
  })

  it('lists late-settled cases under their own suite header', () => {
    run(out, src)
    expect(printed()).toContain('Par  (results read from the report)')
  })

  it('never settles a row as passed while a [k] failure of the run is left unmatched', () => {
    // the assertion sits in another file, so the failure cannot be tied to a row by its location
    const elsewhere = out.replace(
      new RegExp(`Failed at: ${at(3).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'g'),
      'Failed at: file:///elsewhere/h.brs:9',
    )
    const rep = run(elsewhere, src)
    expect(rep.state.cases.filter((c) => !c.ok)).toHaveLength(2)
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
})
