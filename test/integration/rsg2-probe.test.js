import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { makeProject, runCli, cleanupTemp } from './helpers.js'

afterAll(cleanupTemp)

// Baseline probe of what the headless lane does today with RSG 2.0 shaped projects. It records current behavior and
// pins no engine change: when one of these expectations moves, an engine or CLI change altered how an RSG 2.0
// project is treated, and the docs on the supported lanes need a look. The fixtures are source only; their
// TypeScript is never built here, so only the BrightScript half is exercised.

const setManifestVersion = (dir, version) => {
  const file = path.join(dir, 'manifest')
  const lines = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l && !l.startsWith('rsg_version='))
  if (version !== null) lines.push(`rsg_version=${version}`)
  fs.writeFileSync(file, lines.join('\n') + '\n')
}

describe('hybrid fixture, BrightScript half', () => {
  let res
  beforeAll(() => {
    res = runCli(makeProject('rsg2-hybrid'))
  }, 240000)

  it('runs the pure BrightScript spec headless', () => {
    expect(res.output).toMatch(/✓ formats a count/)
    expect(res.output).toMatch(/✓ rejects a negative count/)
    expect(res.output).toMatch(/✓ wraps at the maximum/)
  })

  it('cannot create the anchor node: createChild gives invalid, no engine error, and the seam spec fails', () => {
    expect(res.output).toMatch(/✗ mounts the anchor and writes its input field/)
    expect(res.output).toContain('expected "Invalid" to not be invalid')
    expect(res.output).toMatch(/3 passed, 1 failed/)
    expect(res.status).not.toBe(0)
  })

  it('prints the one RSG 2.0 note and nothing about anchor nodes', () => {
    expect(res.output.match(/\[brighttest\] note: RSG 2\.0 project/g)).toHaveLength(1)
    expect(res.output).not.toMatch(/anchor node/i)
  })
})

describe('rsg_version in the manifest', () => {
  // Only the BrightScript logic spec, so the result depends on nothing but the manifest value.
  const cases = [
    ['1.3', '1.3'],
    ['2.0', '2.0'],
    ['absent', null],
    ['an unknown value', '9.9'],
  ]
  for (const [label, version] of cases) {
    it(`does not change the headless result when it is ${label}`, () => {
      const dir = makeProject('rsg2-hybrid')
      fs.rmSync(path.join(dir, 'source', 'tests', 'Seam.spec.bs'))
      setManifestVersion(dir, version)
      const res = runCli(dir)
      expect(res.output).toMatch(/3 passed, 0 failed/)
      expect(res.status).toBe(0)
      // The fixture has roku-config.ts, so the note appears whatever the manifest says, once, without changing the result.
      expect(res.output.match(/\[brighttest\] note: RSG 2\.0 project/g)).toHaveLength(1)
    }, 240000)
  }
})

describe('anchor and component names the engine does not know', () => {
  let res
  beforeAll(() => {
    const dir = makeProject('rsg2-hybrid')
    fs.rmSync(path.join(dir, 'source', 'tests', 'Seam.spec.bs'))
    fs.writeFileSync(
      path.join(dir, 'source', 'tests', 'Names.spec.bs'),
      `namespace tests
  @suite("Names")
  @SGNode("BaseAppScene")
  class NamesTests extends rooibos.BaseTestSuite

    @describe("unknown names")

    ' The names are held in variables because a literal unknown name is a build error (next describe).
    @it("createObject of the declared anchor name")
    function _()
      name = "CounterPanel"
      m.assertInvalid(createObject("roSGNode", name))
    end function

    @it("createObject of a name nothing declares")
    function _()
      name = "NoSuchAnchorAnywhere"
      m.assertInvalid(createObject("roSGNode", name))
    end function

    @it("createChild of a name nothing declares")
    function _()
      m.assertInvalid(m.top.createChild("NoSuchAnchorAnywhere"))
    end function

    ' Control: a built-in type is created in the same suite, so the invalid results above are not a missing scene.
    @it("createObject of a built-in node type still works")
    function _()
      m.assertNotInvalid(createObject("roSGNode", "Group"))
    end function

  end class
end namespace
`,
    )
    res = runCli(dir)
  }, 240000)

  it('treats the declared anchor name like any unknown name: invalid, no engine error', () => {
    expect(res.output).toMatch(/✓ createObject of the declared anchor name/)
    expect(res.output).toMatch(/✓ createObject of a name nothing declares/)
    expect(res.output).toMatch(/✓ createChild of a name nothing declares/)
    expect(res.output).toMatch(/✓ createObject of a built-in node type still works/)
    expect(res.output).toMatch(/7 passed, 0 failed/)
    expect(res.status).toBe(0)
  })
})

describe('a literal createObject of an anchor name in BrightScript', () => {
  it('fails the headless build with an unknown roSGNode error before any test runs', () => {
    const dir = makeProject('rsg2-hybrid')
    fs.rmSync(path.join(dir, 'source', 'tests', 'Seam.spec.bs'))
    fs.appendFileSync(
      path.join(dir, 'components', 'BaseAppScene.bs'),
      '\nfunction makePanel() as object\n  return createObject("roSGNode", "CounterPanel")\nend function\n',
    )
    const res = runCli(dir)
    expect(res.output).toMatch(/BS1128: Unknown roSGNode 'CounterPanel'/)
    expect(res.output).toMatch(/build failed/)
    expect(res.output).not.toMatch(/passed, \d+ failed/)
    expect(res.status).not.toBe(0)
  }, 240000)
})

describe('ts-only fixture', () => {
  it('has no BrightScript spec, so the headless lane runs zero tests', () => {
    const dir = makeProject('rsg2-ts-only')
    fs.writeFileSync(
      path.join(dir, 'brighttest.json'),
      JSON.stringify({
        rootDir: '.',
        sourceGlobs: ['manifest', 'source/**/*', '!source/main.brs', 'components/**/*'],
        testsFilePattern: '**/*.spec.bs',
        stagingDir: '.brighttest',
      }),
    )
    const res = runCli(dir)
    expect(res.output).toMatch(/0 passed, 0 failed/)
    expect(res.status).toBe(0)
  }, 240000)
})
