import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { makeProject, runCli, readFile, exists, cleanupTemp } from './helpers.js'

afterAll(cleanupTemp)

const lcovSorted = (text) => text.split('\n').filter(Boolean).sort().join('\n')
const caseNames = (xml) => [...xml.matchAll(/<testcase name="([^"]*)"/g)].map((m) => m[1]).sort()
const hits = (text) => {
  // file -> line -> hit / not hit (counts differ between runs only in how often a line ran, not whether it did)
  const out = {}
  let sf = null
  for (const l of text.split('\n')) {
    if (l.startsWith('SF:')) out[(sf = l.slice(3))] = {}
    const m = /^DA:(\d+),(\d+)/.exec(l)
    if (m && sf) out[sf][m[1]] = +m[2] > 0
  }
  return out
}

describe('--shards (opt-in suite sharding)', () => {
  let base
  let shard
  beforeAll(() => {
    base = makeProject('shards-app')
    shard = makeProject('shards-app')
  }, 60000)

  it('the default lane gives the same results in 2 shards as in one process', () => {
    const a = runCli(base, ['--junit', 'junit.xml'])
    const b = runCli(shard, ['--junit', 'junit.xml', '--shards', '2'])
    expect(a.status).toBe(0)
    expect(b.status).toBe(0)
    expect(a.output).toContain('10 passed, 0 failed')
    expect(a.output).not.toContain('shard')
    expect(b.output).toContain('2 shards')
    expect(b.output).toContain('shard 1/2')
    expect(b.output).toContain('shard 2/2')
    expect(b.output).toContain('(headless, 2 shards): 10 passed, 0 failed')
    expect(b.output).not.toContain('JUnit report: ')
    expect(caseNames(readFile(shard, 'junit.xml'))).toEqual(caseNames(readFile(base, 'junit.xml')))
    expect(readFile(shard, 'junit.xml')).toContain('tests="10" failures="0"')
    // the per-run scratch is gone
    expect(exists(shard, '.brighttest/shards')).toBe(false)
  }, 180000)

  it('the coverage lane merges LCOV to the same files, executable lines and hit / not-hit as one process', () => {
    const a = runCli(base, ['--coverage', '--lcov', 'cov/lcov.info'])
    const b = runCli(shard, ['--coverage', '--lcov', 'cov/lcov.info', '--shards=2'])
    expect(a.status).toBe(0)
    expect(b.status).toBe(0)
    expect(b.output).toContain('merged from 2 shards')
    expect(b.output).toMatch(/lines 93\.33%/)
    // the suite times of this run are kept for the next plan
    expect(exists(shard, '.brighttest/shard-times.json')).toBe(true)
    const ua = readFile(base, 'cov/lcov.info')
    const ub = readFile(shard, 'cov/lcov.info')
    expect(hits(ub)).toEqual(hits(ua))
    expect(lcovSorted(ub).replace(/DA:(\d+),[1-9]\d*/g, 'DA:$1,1')).toEqual(
      lcovSorted(ua).replace(/DA:(\d+),[1-9]\d*/g, 'DA:$1,1'),
    )
  }, 240000)

  it('a failing test in one shard fails the run and shows in the merged JUnit', () => {
    const p = makeProject('shards-app')
    fs.writeFileSync(
      path.join(p, 'source/tests/ZFail.spec.bs'),
      `namespace tests
  @suite("z fail")
  class ZFailTests extends rooibos.BaseTestSuite

    @describe("cases")

    @it("fails on purpose")
    function _()
      m.assertEqual(1, 2)
    end function

  end class
end namespace
`,
    )
    const r = runCli(p, ['--junit', 'junit.xml', '--shards', '2'])
    expect(r.status).toBe(1)
    // a failure after shard 1 is checked in one process; it fails there too, so it is real
    expect(r.output).toContain('running every spec again in one process')
    expect(r.output).toContain('not caused by the split')
    const xml = readFile(p, 'junit.xml')
    expect(xml).toContain('tests="11" failures="1"')
    expect(xml).toContain('fails on purpose')
  }, 180000)

  it('a spec that needs state from an earlier spec: the split is caught, and shardGroups fixes it', () => {
    const spec = (name, suite, body) =>
      `namespace tests
  @suite("${suite}")
  class ${name}Tests extends rooibos.BaseTestSuite

    @describe("cases")

    @it("${suite}")
    function _()
      ${body}
    end function

  end class
end namespace
`
    const p = makeProject('shards-app')
    fs.writeFileSync(
      path.join(p, 'source/tests/AaaWrite.spec.bs'),
      spec(
        'AaaWrite',
        'aaa writes a marker',
        'm.assertTrue(WriteAsciiFile("tmp:/bt-shard-marker.txt", "left behind"))',
      ),
    )
    fs.writeFileSync(
      path.join(p, 'source/tests/CalcZRead.spec.bs'),
      spec(
        'CalcZRead',
        'calc zread the marker',
        'm.assertEqual(ReadAsciiFile("tmp:/bt-shard-marker.txt"), "left behind")',
      ),
    )
    // one process: green
    expect(runCli(p, ['--shards', '1']).status).toBe(0)
    // split between the two: shard 2 fails, the one-process re-run passes and is the verdict
    const split = runCli(p, ['--junit', 'junit.xml', '--shards', '2'])
    expect(split.status).toBe(0)
    expect(split.output).toContain('came from the split')
    expect(readFile(p, 'junit.xml')).toContain('failures="0"')
    // the same two kept together: no failure, no re-run
    const cfg = JSON.parse(readFile(p, 'brighttest.json'))
    const grouped = { ...cfg, shardGroups: [['source/tests/AaaWrite.spec.bs', 'source/tests/CalcZRead.spec.bs']] }
    fs.writeFileSync(path.join(p, 'brighttest.json'), JSON.stringify(grouped))
    const kept = runCli(p, ['--shards', '2'])
    expect(kept.status).toBe(0)
    expect(kept.output).toContain('2 shards')
    expect(kept.output).not.toContain('again in one process')
    fs.writeFileSync(path.join(p, 'brighttest.json'), JSON.stringify({ ...cfg, shardGroups: 'nope' }))
    expect(runCli(p, ['--shards', '2']).status).toBe(2)
  }, 240000)

  it('--shards 1 is one process, and a bad value or the device lane is a usage error', () => {
    const one = runCli(base, ['--shards', '1'])
    expect(one.status).toBe(0)
    expect(one.output).not.toContain('shard')
    expect(runCli(base, ['--shards', '0']).status).toBe(2)
    expect(runCli(base, ['--shards', 'many']).output).toContain('--shards must be a whole number')
    const dev = runCli(base, ['--shards', '2', '--device', '--host', '127.0.0.1', '--password', 'x'])
    expect(dev.status).toBe(2)
    expect(dev.output).toContain('headless lanes only')
  }, 120000)

  it('config "shards" turns it on and --shards 1 turns it off again', () => {
    const p = makeProject('shards-app')
    const cfg = JSON.parse(readFile(p, 'brighttest.json'))
    fs.writeFileSync(path.join(p, 'brighttest.json'), JSON.stringify({ ...cfg, shards: 2 }))
    const on = runCli(p)
    expect(on.status).toBe(0)
    expect(on.output).toContain('2 shards')
    const off = runCli(p, ['--shards', '1'])
    expect(off.output).not.toContain('shard 1/2')
  }, 180000)
})
