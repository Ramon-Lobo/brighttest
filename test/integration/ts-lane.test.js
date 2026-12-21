import { describe, it, expect, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { makeEmptyDir, runCli, readFile, exists, cleanupTemp } from './helpers.js'

afterAll(cleanupTemp)

// The fake Jest is a plain Node script (test/fixtures/fake-jest/jest.js); no real Jest or SDK is installed, so these
// run on Node 22.
const FAKE = path.resolve(import.meta.dirname, '..', 'fixtures', 'fake-jest', 'jest.js')

// A project folder (package.json listing jest) with the fake Jest installed as node_modules/jest, and an app folder
// inside it that is rootDir and the working directory.
function makeTsProject({ config = {}, install = true, listJest = true } = {}) {
  const root = makeEmptyDir()
  const app = path.join(root, 'app')
  fs.mkdirSync(app)
  if (listJest) fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ devDependencies: { jest: '^30' } }))
  if (install) {
    const j = path.join(root, 'node_modules', 'jest')
    fs.mkdirSync(path.join(j, 'bin'), { recursive: true })
    fs.copyFileSync(FAKE, path.join(j, 'bin', 'jest.js'))
    fs.writeFileSync(
      path.join(j, 'package.json'),
      JSON.stringify({ name: 'jest', version: '30.5.2', bin: 'bin/jest.js' }),
    )
    // the fake reads its samples relative to its own file: point it at the real ones
    fs.writeFileSync(
      path.join(j, 'bin', 'jest.js'),
      fs
        .readFileSync(FAKE, 'utf8')
        .replace(
          "path.join(__dirname, '..', 'jest-results')",
          JSON.stringify(path.join(path.dirname(FAKE), '..', 'jest-results')),
        ),
    )
  }
  fs.writeFileSync(path.join(app, 'brighttest.json'), JSON.stringify(config))
  return { root, app }
}

// runCli with the fake's mode (and an args dump file) in the child's environment.
function ts(p, args, mode = 'pass') {
  const out = path.join(p.root, 'args.json')
  const prev = { m: process.env.FAKE_JEST_MODE, a: process.env.FAKE_JEST_ARGS_OUT }
  process.env.FAKE_JEST_MODE = mode
  process.env.FAKE_JEST_ARGS_OUT = out
  try {
    const r = runCli(p.app, ['ts', ...args])
    return { ...r, argsOut: fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null }
  } finally {
    for (const [k, v] of [
      ['FAKE_JEST_MODE', prev.m],
      ['FAKE_JEST_ARGS_OUT', prev.a],
    ]) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

describe('brighttest ts (fake Jest)', () => {
  it('passes with exit 0 and prints the TypeScript summary', () => {
    const p = makeTsProject()
    const r = ts(p, [])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('brighttest: TypeScript (Jest 30.5.2')
    expect(r.stdout).toMatch(/TypeScript: \d+ passed, 0 failed/)
    expect(r.stderr).toContain('[ts] fake jest: mode pass')
  })

  it('a Jest that exits 1 with a failed test gives exit 1 and names the failure', () => {
    const r = ts(makeTsProject(), [], 'fail')
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('FAIL')
    expect(r.stdout).toMatch(/TypeScript: 1 passed, 2 failed, 1 skipped, 1 todo/)
    expect(r.stdout).toContain('TypeScript failed: 1 test failed')
  })

  it('runs Jest from the project folder with --json, --outputFile and no coverage flags by default', () => {
    const p = makeTsProject({ config: { ts: { args: ['--ci'], jestConfig: 'jest.config.mjs' } } })
    const r = ts(p, ['--', '--runInBand'])
    expect(r.status).toBe(0)
    const a = r.argsOut
    expect(fs.realpathSync(a.cwd)).toBe(fs.realpathSync(p.root))
    expect(a.argv.slice(0, 3)).toEqual(['--config', 'jest.config.mjs', '--ci'])
    expect(a.argv).toContain('--json')
    expect(a.argv[a.argv.indexOf('--outputFile') + 1]).toMatch(/results\.json$/)
    expect(a.argv.at(-1)).toBe('--runInBand')
    expect(a.argv).not.toContain('--coverage')
  })

  it.each([
    ['no-file', 'wrote no results file'],
    ['bad-json', 'not valid JSON'],
    ['no-tests', 'wrote no results file'],
    ['threshold', 'after all tests passed'],
    ['crash', 'wrote no results file'],
  ])('fails closed (%s)', (mode, reason) => {
    const r = ts(makeTsProject(), [], mode)
    expect(r.status).toBe(1)
    expect(r.stdout).toContain(reason)
  })

  it('passes with no tests only when --passWithNoTests is given to Jest', () => {
    const r = ts(makeTsProject(), ['--', '--passWithNoTests'], 'no-tests')
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('TypeScript: 0 passed, 0 failed')
  })

  it('kills a Jest that hangs past --timeout and exits 1', () => {
    const r = ts(makeTsProject(), ['--timeout', '1'], 'hang')
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('did not finish within 1s')
  }, 30000)

  it('exit 2: Jest not installed, with a hint', () => {
    const r = ts(makeTsProject({ install: false }), [])
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('Jest not found')
    expect(r.stderr).toContain('ts.command')
  })

  it('exit 2: no TypeScript project next to rootDir', () => {
    const r = ts(makeTsProject({ listJest: false }), [])
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('no TypeScript project found')
    expect(r.stderr).toContain('ts.projectDir')
  })

  it('exit 2: a bad ts block names the key', () => {
    const r = ts(makeTsProject({ config: { ts: { timeoutSec: 'soon', bogus: 1 } } }), [])
    expect(r.status).toBe(2)
    expect(r.stderr).toMatch(/ts\.(timeoutSec|bogus)/)
  })

  it('exit 2: an unknown flag', () => {
    const r = ts(makeTsProject(), ['--nope'])
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('unknown option "--nope"')
  })

  it('ts.command replaces the Jest command; ts.projectDir picks the folder', () => {
    const p = makeTsProject({ install: false, listJest: false })
    const proj = path.join(p.root, 'elsewhere')
    fs.mkdirSync(proj)
    fs.writeFileSync(
      path.join(p.app, 'brighttest.json'),
      JSON.stringify({ ts: { projectDir: '../elsewhere', command: [process.execPath, FAKE] } }),
    )
    const r = ts(p, [])
    expect(r.status).toBe(0)
    expect(fs.realpathSync(r.argsOut.cwd)).toBe(fs.realpathSync(proj))
  })

  it('ts.node picks the Node that runs Jest', () => {
    const p = makeTsProject({ config: { ts: { node: process.execPath } } })
    expect(ts(p, []).argsOut.node).toBe(process.version)
    const bad = makeTsProject({ config: { ts: { node: path.join(p.root, 'no-such-node') } } })
    const r = ts(bad, [])
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('cannot run ts.node')
  })

  it('warns once when the project Node is below 24 and still runs', () => {
    const p = makeTsProject({ config: { ts: { node: process.execPath } } })
    const r = ts(p, [])
    if (Number(process.versions.node.split('.')[0]) < 24) {
      expect(r.stderr).toContain('need Node 24 or newer')
      expect(r.stderr.match(/need Node 24/g)).toHaveLength(1)
    } else expect(r.stderr).not.toContain('need Node 24')
    expect(r.status).toBe(0)
  })

  it('--junit writes one brighttest.ts suite whose counts match the summary', () => {
    const p = makeTsProject()
    const r = ts(p, ['--junit', 'out/j.xml'], 'fail')
    expect(r.status).toBe(1)
    const xml = readFile(p.app, 'out/j.xml')
    expect(xml).toContain('<testsuite name="brighttest.ts" tests="5" failures="2"')
    expect(xml.match(/<testsuite /g)).toHaveLength(1)
    expect(xml).toContain('name="brighttest.lane" value="ts"')
    expect(xml).toContain('name="jest.version" value="30.5.2"')
    expect(xml.match(/<testcase /g)).toHaveLength(5)
    expect(xml.match(/<failure/g)).toHaveLength(2)
  })

  it('--coverage passes the coverage flags, writes coverage/ts/lcov.info and prints a TypeScript table', () => {
    const p = makeTsProject()
    const r = ts(p, ['--coverage'])
    expect(r.status).toBe(0)
    const a = r.argsOut.argv
    expect(a).toContain('--coverage')
    expect(a[a.indexOf('--coverageDirectory') + 1]).toMatch(/coverage$/)
    expect(r.stdout).toContain('Coverage: TypeScript')
    expect(r.stdout).toContain('All files')
    expect(r.stdout).not.toContain('Coverage — lines/statements')
    expect(readFile(p.app, 'coverage/ts/lcov.info')).toContain('SF:src/math.ts')
    expect(exists(p.app, 'coverage/lcov.info')).toBe(false)
  })

  it('--ts-lcov chooses the file and absolute SF paths inside the project become relative', () => {
    const p = makeTsProject()
    const r = ts(p, ['--coverage', '--ts-lcov', 'cov/t.info'], 'abs-lcov')
    expect(r.status).toBe(0)
    expect(readFile(p.app, 'cov/t.info')).toContain('SF:src/math.ts\n')
    expect(readFile(p.app, 'cov/t.info')).not.toContain(p.root)
  })

  it('exit 3 when coverage is asked for and Jest wrote no lcov.info; exit 1 still wins when tests fail', () => {
    const p = makeTsProject()
    const r = ts(p, ['--coverage'], 'no-lcov')
    expect(r.status).toBe(3)
    expect(r.stderr).toContain('coverageReporters')
    expect(ts(p, ['--coverage'], 'fail').status).toBe(1)
  })

  it('leaves no staging folder behind', () => {
    const p = makeTsProject()
    ts(p, ['--coverage'])
    const left = exists(p.app, '.brighttest') ? fs.readdirSync(path.join(p.app, '.brighttest')) : []
    expect(left.filter((n) => n.startsWith('ts-'))).toEqual([])
  })

  it('brighttest ts --help prints the help and exits 0', () => {
    const r = runCli(makeEmptyDir(), ['ts', '--help'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('--ts-lcov')
  })
})
