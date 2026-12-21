import { describe, it, expect, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { makeProject, runCli, readFile, exists, cleanupTemp, enginesArePatched, patchedOnly } from './helpers.js'

afterAll(cleanupTemp)

// `--ts` on the headless lanes, with the fake Jest (test/fixtures/fake-jest) standing in for the project's Jest. The
// hybrid fixture's BrightScript suite: Logic passes; the Seam spec needs the firmware's TypeScript anchor and fails
// headless, so removing it gives a passing BrightScript part.
const FAKE = path.resolve(import.meta.dirname, '..', 'fixtures', 'fake-jest', 'jest.js')
const SAMPLES = path.resolve(import.meta.dirname, '..', 'fixtures', 'jest-results')

function hybrid({ brightscriptPasses }) {
  const dir = makeProject('rsg2-hybrid')
  if (brightscriptPasses) fs.rmSync(path.join(dir, 'source', 'tests', 'Seam.spec.bs'))
  const j = path.join(dir, 'node_modules', 'jest')
  fs.mkdirSync(path.join(j, 'bin'), { recursive: true })
  fs.writeFileSync(path.join(j, 'package.json'), JSON.stringify({ name: 'jest', version: '30.5.2' }))
  fs.writeFileSync(
    path.join(j, 'bin', 'jest.js'),
    fs.readFileSync(FAKE, 'utf8').replace("path.join(__dirname, '..', 'jest-results')", JSON.stringify(SAMPLES)),
  )
  return dir
}

// runCli with the fake Jest's mode in the child's environment (restored afterwards).
function withMode(mode, fn) {
  const prev = process.env.FAKE_JEST_MODE
  process.env.FAKE_JEST_MODE = mode
  try {
    return fn()
  } finally {
    if (prev === undefined) delete process.env.FAKE_JEST_MODE
    else process.env.FAKE_JEST_MODE = prev
  }
}

const count = (text, re) => (text.match(re) || []).length

describe('--ts with a passing BrightScript part', () => {
  it('a failing TypeScript test exits 1 while the BrightScript part passes', () => {
    const dir = hybrid({ brightscriptPasses: true })
    const r = withMode('fail', () => runCli(dir, ['--ts']))
    expect(r.output).toMatch(/BrightScript: |\d+ passed, 0 failed/)
    expect(r.output).toContain('brighttest: TypeScript (Jest 30.5.2')
    expect(r.output).toMatch(/TypeScript: 1 passed, 2 failed/)
    expect(r.status).toBe(1)
  }, 240000)

  it('both parts passing exit 0; two suites with matching counts; two tables and no combined total', () => {
    const dir = hybrid({ brightscriptPasses: true })
    const r = withMode('pass', () =>
      runCli(dir, [
        '--coverage',
        '--ts',
        '--junit',
        'reports/junit.xml',
        '--lcov',
        'out/bs.info',
        '--ts-lcov',
        'out/ts.info',
      ]),
    )
    expect(r.status).toBe(0)
    const xml = readFile(dir, 'reports/junit.xml')
    expect(count(xml, /<testsuite /g)).toBe(2)
    expect(xml.indexOf('<testsuite name="brighttest"')).toBeLessThan(xml.indexOf('<testsuite name="brighttest.ts"'))
    const ts = xml.slice(xml.indexOf('<testsuite name="brighttest.ts"'))
    const tests = Number(/tests="(\d+)"/.exec(ts)[1])
    expect(count(ts, /<testcase /g)).toBe(tests)
    const bs = xml.slice(0, xml.indexOf('<testsuite name="brighttest.ts"'))
    expect(Number(/tests="(\d+)"/.exec(bs)[1])).toBe(count(bs, /<testcase /g))
    expect(count(r.stdout, /Coverage: BrightScript/g)).toBe(1)
    expect(count(r.stdout, /Coverage: TypeScript/g)).toBe(1)
    expect(count(r.stdout, /All files/g)).toBe(2)
    expect(r.stdout.indexOf('Coverage: BrightScript')).toBeLessThan(r.stdout.indexOf('Coverage: TypeScript'))
    expect(r.stdout).not.toMatch(/combined|overall/i)
    // two LCOV files: the BrightScript one has no TypeScript record and the other way round
    expect(exists(dir, 'out/bs.info')).toBe(true)
    expect(exists(dir, 'out/ts.info')).toBe(true)
    expect(readFile(dir, 'out/bs.info')).toContain('SF:source/Logic.bs')
    expect(readFile(dir, 'out/bs.info')).not.toMatch(/SF:.*\.tsx?$/m)
    expect(readFile(dir, 'out/ts.info')).not.toContain('SF:source/Logic.bs')
    expect(exists(dir, 'coverage/ts/lcov.info')).toBe(false)
  }, 240000)

  it('writes the TypeScript LCOV to coverage/ts/lcov.info by default and leaves coverage/lcov.info alone', () => {
    const dir = hybrid({ brightscriptPasses: true })
    const r = withMode('pass', () => runCli(dir, ['--coverage', '--ts']))
    expect(r.status).toBe(0)
    expect(exists(dir, 'coverage/ts/lcov.info')).toBe(true)
    expect(readFile(dir, 'coverage/lcov.info')).not.toContain('SF:src/')
  }, 240000)
})

describe('--ts with a failing BrightScript part', () => {
  it('exits 1 even though the TypeScript part passes, and still runs Jest', () => {
    const dir = hybrid({ brightscriptPasses: false })
    const r = withMode('pass', () => runCli(dir, ['--ts', '--junit', 'j.xml']))
    expect(r.status).toBe(1)
    expect(r.output).toContain('brighttest: TypeScript (Jest 30.5.2')
    expect(r.stdout).toMatch(/TypeScript: \d+ passed, 0 failed/)
    expect(count(readFile(dir, 'j.xml'), /<testsuite /g)).toBe(2)
  }, 240000)
})

describe('--ts usage errors (exit 2, nothing runs)', () => {
  const cases = [
    [['--ts', '--device'], 'brighttest ts', 'coming in a later release'],
    [['--ts', '--cross-check'], 'brighttest ts', null],
    [['--ts', '--shards', '2'], 'brighttest ts', null],
    [['--ts-lcov', 'x.info', '--coverage'], '--ts-lcov needs --ts', null],
    [['--ts', '--ts-lcov', 'x.info'], '--ts-lcov needs --coverage', null],
  ]
  for (const [args, msg, extra] of cases) {
    it(`brighttest ${args.join(' ')}`, () => {
      const dir = hybrid({ brightscriptPasses: true })
      const r = runCli(dir, args)
      expect(r.status).toBe(2)
      expect(r.stderr).toContain(msg)
      if (extra) expect(r.stderr).toContain(extra)
      expect(r.stdout).not.toContain('headless')
    })
  }
})

const GOLDEN = path.resolve(import.meta.dirname, '..', 'fixtures', 'ts-golden')
const golden = (n) => fs.readFileSync(path.join(GOLDEN, n), 'utf8')

// The goldens were captured from the runner before --ts existed (hybrid fixture, `--coverage --junit j.xml`); only
// the engine banner line, which names package versions, is left out.
describe('without --ts the output is unchanged', () => {
  it.skipIf(!enginesArePatched())(
    patchedOnly('stdout and stderr equal the output from before --ts existed'),
    () => {
      const dir = hybrid({ brightscriptPasses: false })
      fs.rmSync(path.join(dir, 'node_modules'), { recursive: true })
      const r = withMode('fail', () => runCli(dir, ['--coverage', '--junit', 'j.xml']))
      expect(r.stdout.replace(/^engine: .*\n/m, '')).toBe(golden('hybrid-coverage.stdout.txt'))
      expect(r.stderr).toBe(golden('hybrid-coverage.stderr.txt'))
      expect(r.status).toBe(1)
      expect(count(readFile(dir, 'j.xml'), /<testsuite /g)).toBe(1)
      expect(exists(dir, 'coverage/ts/lcov.info')).toBe(false)
    },
    240000,
  )
})
