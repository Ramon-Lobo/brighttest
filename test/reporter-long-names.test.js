import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeReporter, settleCases, laneFailures, printFailures, buildRooibosJunit } from '../lib/reporter.js'

// Console output shaped like a real Rooibos run, where the START marker cuts a name at about 64 characters, the END
// marker loses its `(PASS|FAIL)` status from 59 characters on, and the report tree keeps about 49.
const nm = (tag, n) => `${tag} len${n} `.padEnd(n, 'x')
const startMark = (n) => `>>>>>> It: ${n.length > 64 ? n.slice(0, 61) + '...' : n}>>>>>>>>>`
const endMark = (n, st) => {
  if (n.length <= 58) return `<<<< END It: ${n} (${st}) <<<`
  if (n.length === 59) return `<<<< END It: ${n} (${st[0]}...<<`
  if (n.length <= 62) return `<<<< END It: ${n} (...<<`
  return `<<<< END It: ${n.slice(0, 56)}...<<`
}

let dir, specPath
const cfg = () => ({ rootDir: dir })
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-ln-'))
  specPath = path.join(dir, 'Long.spec.bs')
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
})
afterAll(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

// tests: [{ name, status, params? }]; returns { out, lines } and writes the spec source those Locations point at.
function build(tests) {
  const src = []
  const out = ['> SUITE: Long>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>', '>>>> Describe: names>>>>>>>>>>>>>>>>>>>>>>>>>>>']
  const fails = []
  tests.forEach((t) => {
    src.push(`    @it("${t.name}")`, '    function _()', '      m.assertTrue(true)', '    end function')
    const loc = `${pathToFileURL(specPath).href}:${src.length - 2}`
    const shown = t.rows ? t.rows.map((r) => `${t.name} ${r}`) : [t.name]
    for (const n of shown) {
      out.push(startMark(n), `  Location: ${loc}`, '', endMark(n, t.status), '')
      if (t.status !== 'PASS') fails.push({ name: t.name, loc })
    }
  })
  fs.writeFileSync(specPath, src.join('\n'))
  const failed = tests.reduce((a, t) => a + (t.status === 'PASS' ? 0 : (t.rows || [0]).length), 0)
  const total = tests.reduce((a, t) => a + (t.rows || [0]).length, 0)
  out.push(' [START TEST REPORT]', '', '  Long ' + pathToFileURL(specPath).href + ':3', '  |-names')
  for (const f of fails) {
    out.push(`  - |--${f.name.slice(0, 49)}.....FAIL (7ms)`, `  |   |--Test : ${f.loc}`)
    out.push(`  |   |--Error Message: boom ${f.name.length}`)
  }
  out.push(
    ` Total: ${total}`,
    `   Passed: ${total - failed}`,
    '   Crashed: 0',
    `   Failed: ${failed}`,
    '   Ignored: 0',
    failed ? ' RESULT: Fail' : ' RESULT: Success',
    ' [END TEST REPORT]',
    '[Rooibos Result]: ' + (failed ? 'FAIL' : 'PASS'),
  )
  return { out: out.join('\n'), total, failed }
}

function run(tests) {
  const { out, total, failed } = build(tests)
  const rep = makeReporter(cfg(), false)
  for (const l of out.split('\n')) rep.onLine(l)
  settleCases(rep, out)
  return { rep, out, cases: rep.state.cases, total, failed }
}

describe('cases are built from the START marker, whatever the length of the name', () => {
  const lens = [40, 50, 55, 58, 59, 60, 64, 65, 80, 120]
  it('keeps every passing case with its full name, in order', () => {
    const { cases, rep, total } = run(lens.map((n) => ({ name: nm('p', n), status: 'PASS' })))
    expect(cases.map((c) => c.name)).toEqual(lens.map((n) => nm('p', n)))
    expect(cases.every((c) => c.ok)).toBe(true)
    expect(rep.state.passed).toBe(total)
    expect(rep.state.failed).toBe(0)
  })

  it('keeps @params rows (rows are told apart by their ` 0`, ` 1` suffix)', () => {
    const { cases } = run([
      { name: nm('pa', 40), status: 'PASS', rows: [0, 1] },
      { name: nm('pb', 60), status: 'PASS', rows: [0, 1] },
    ])
    expect(cases.map((c) => c.name)).toEqual([
      `${nm('pa', 40)} 0`,
      `${nm('pa', 40)} 1`,
      `${nm('pb', 60)} 0`,
      `${nm('pb', 60)} 1`,
    ])
  })

  it('reads the full name of an 80-character failing test back from the spec, with suite and location', () => {
    const { cases, out } = run([{ name: nm('fail', 80), status: 'FAIL' }])
    expect(cases).toHaveLength(1)
    expect(cases[0]).toMatchObject({ name: nm('fail', 80), ok: false, suite: 'Long' })
    expect(cases[0].loc).toMatch(/Long\.spec\.bs:\d+$/)
    expect(laneFailures(out, 1, cases).failed).toBe(1)
  })

  it('tells two long names sharing a 60-character prefix apart by location: only the second fails', () => {
    const a = 's'.repeat(60) + ' first'
    const b = 's'.repeat(60) + ' second'
    const { cases } = run([
      { name: a, status: 'PASS' },
      { name: b, status: 'FAIL' },
    ])
    expect(cases.map((c) => [c.name, c.ok])).toEqual([
      [a, true],
      [b, false],
    ])
  })

  it('still settles a failure whose tree entry has no Test location, by name', () => {
    const name = nm('f', 70)
    const { out } = build([{ name, status: 'FAIL' }])
    const noLoc = out
      .split('\n')
      .filter((l) => !/\|--Test :/.test(l))
      .join('\n')
    const rep = makeReporter(cfg(), false)
    for (const l of noLoc.split('\n')) rep.onLine(l)
    settleCases(rep, noLoc)
    expect(rep.state.cases[0]).toMatchObject({ name, ok: false })
  })
})

describe('failing long names in the printed failures and the JUnit file', () => {
  it('keeps the name, classname and file, and reports each failure once with its message', () => {
    const name = nm('fail', 80)
    const { out, cases } = run([
      { name: nm('p', 60), status: 'PASS' },
      { name, status: 'FAIL' },
    ])
    const junit = path.join(dir, 'r.xml')
    const lane = laneFailures(out, 1, cases)
    buildRooibosJunit({ junit, cases, out, failed: lane.failed, crash: null, sawResult: true, lane: 'headless' })
    const xml = fs.readFileSync(junit, 'utf8')
    expect(xml).toContain('tests="2" failures="1"')
    expect(xml).toContain(`<testcase name="${name}" classname="Long" file="`)
    expect(xml).toContain(`boom ${name.length}`)
    expect((xml.match(/<failure>/g) || []).length).toBe(1)
    printFailures(cfg(), out, cases, false)
    const printed = process.stdout.write.mock.calls.map((c) => c[0]).join('')
    expect(printed).toContain('Failures (1)')
    expect(printed).toContain(`Long › ${name}`)
  })
})

describe('the JUnit count agrees with the summary', () => {
  it('adds a failing entry for each counted test the parser cannot name', () => {
    const out =
      'Total: 5\n  Passed: 5\n  Crashed: 0\n  Failed: 0\n  Ignored: 0\n  RESULT: Success\n[Rooibos Result]: PASS\n'
    const cases = [
      { suite: 'S', name: 'one', ok: true },
      { suite: 'S', name: 'two', ok: true },
    ]
    const junit = path.join(dir, 'gap.xml')
    const lane = laneFailures(out, 0, cases)
    expect(lane.failed).toBe(3)
    buildRooibosJunit({ junit, cases, out, failed: lane.failed, crash: null, sawResult: true, lane: 'headless' })
    const xml = fs.readFileSync(junit, 'utf8')
    expect(xml).toContain('tests="5" failures="3"')
    expect(xml).toContain('(unreported test 1)')
    expect(xml).toContain('(unreported test 3)')
  })

  it("does not count @ignore'd tests as missing", () => {
    const out = 'Total: 3\n  Passed: 2\n  Crashed: 0\n  Failed: 0\n  Ignored: 1\n  RESULT: Success\n'
    const cases = [
      { suite: 'S', name: 'one', ok: true },
      { suite: 'S', name: 'two', ok: true },
    ]
    expect(laneFailures(out, 0, cases).failed).toBe(0)
  })
})
