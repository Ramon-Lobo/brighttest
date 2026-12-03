import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { makeProject, runCli, readFile, cleanupTemp } from './helpers.js'

afterAll(cleanupTemp)

// A project with an @SGNode suite goes through the scene lane, where Rooibos cuts long names in its console markers
// and loses the PASS status of the END marker. Every case must still be listed and in the JUnit file.
const nm = (tag, n) => `${tag} len${n} `.padEnd(n, 'x')
const it_ = (name, body, params = '') =>
  `    @it("${name}")\n${params}    function _(${params ? 'v' : ''})\n      ${body}\n    end function\n\n`
const suite = (name, node, tests) =>
  `namespace tests\n  @suite("${name}")\n${node ? '  @SGNode("HostNode")\n' : ''}  class ${name} extends rooibos.BaseTestSuite\n    @describe("names")\n\n${tests}  end class\nend namespace\n`

describe('long @it names in a project with an @SGNode suite', () => {
  let dir, res, xml
  const lens = [40, 50, 55, 58, 60, 80]
  beforeAll(() => {
    dir = makeProject()
    const tests = path.join(dir, 'source', 'tests')
    fs.rmSync(path.join(tests, 'Widget.spec.bs'))
    fs.rmSync(path.join(dir, 'components'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'components'))
    fs.writeFileSync(
      path.join(dir, 'components', 'HostNode.xml'),
      '<component name="HostNode" extends="Group"></component>\n',
    )
    fs.writeFileSync(
      path.join(tests, 'NodeNames.spec.bs'),
      suite(
        'NodeNames',
        true,
        lens.map((n) => it_(nm('node', n), 'm.assertTrue(true)')).join('') +
          [40, 60].map((n) => it_(nm('nodep', n), 'm.assertTrue(v > 0)', '    @params(1)\n    @params(2)\n')).join('') +
          // rows 1 and 2 of this long-named @params test fail
          it_(nm('parfail', 70), 'm.assertTrue(v < 2)', '    @params(1)\n    @params(2)\n    @params(3)\n'),
      ),
    )
    fs.writeFileSync(
      path.join(tests, 'Edge.spec.bs'),
      suite(
        'Edge',
        false,
        [58, 59, 60].map((n) => it_(nm('plain', n), 'm.assertTrue(true)')).join('') +
          it_(nm('fail', 80), 'm.assertTrue(false)') +
          // two long names that share their first 60 characters; only the second fails
          it_(`${'s'.repeat(60)} first`, 'm.assertTrue(true)') +
          it_(`${'s'.repeat(60)} second`, 'm.assertTrue(false)'),
      ),
    )
    res = runCli(dir, ['--junit', 'reports/junit.xml'])
    xml = readFile(dir, 'reports/junit.xml')
  }, 240000)

  it('fails the run for the four failing tests only', () => {
    expect(res.status).not.toBe(0)
    expect(res.output).toMatch(/\d+ passed, 4 failed/)
  })

  it('lists every case in the JUnit file and the count equals the summary total', () => {
    const total = Number(
      /(\d+) passed, (\d+) failed/
        .exec(res.output)
        .slice(1)
        .reduce((a, b) => +a + +b),
    )
    // 2 pure Math tests + 6 node + 4 params rows + 3 plain + 1 failing + 2 sharing a prefix + 3 rows of a failing 70-character @params test
    expect(total).toBe(21)
    expect(xml).toContain('tests="21"')
    expect(xml).toContain('failures="4"')
    for (const n of lens) expect(xml).toContain(`name="${nm('node', n)}"`)
    for (const n of [58, 59, 60]) expect(xml).toContain(`name="${nm('plain', n)}"`)
    expect(xml).toContain(`name="${nm('nodep', 60)} 0"`)
    expect(xml).toContain(`name="${nm('nodep', 60)} 1"`)
  })

  it('keeps the failing names, classname and file, and tells the shared-prefix pair apart', () => {
    const fail = (n) => new RegExp(`<testcase name="${n}" classname="Edge" file="source/tests/Edge.spec.bs"><failure>`)
    expect(xml).toMatch(fail(nm('fail', 80)))
    expect(xml).toMatch(fail(`${'s'.repeat(60)} second`))
    expect(xml).toMatch(new RegExp(`<testcase name="${'s'.repeat(60)} first" classname="Edge" file="[^"]+"/>`))
    expect(res.output).toContain(nm('fail', 80))
    // rows 1 and 2 fail, row 0 passes, each under the full name with its own classname and file
    const par = nm('parfail', 70)
    expect(xml).toMatch(new RegExp(`<testcase name="${par} 0" classname="NodeNames" file="[^"]+"/>`))
    for (const row of [1, 2])
      expect(xml).toMatch(new RegExp(`<testcase name="${par} ${row}" classname="NodeNames" file="[^"]+"><failure>`))
    expect(res.output).toMatch(/\b17 passed, 4 failed/)
    expect(xml).not.toContain('(unreported test')
  })
})
