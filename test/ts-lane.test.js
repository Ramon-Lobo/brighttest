import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import lane from '../lib/ts-lane.js'

const SAMPLES = path.join(import.meta.dirname, 'fixtures', 'jest-results')
const sample = (n) => fs.readFileSync(path.join(SAMPLES, n), 'utf8')

let tmp
const mkTmp = () => fs.mkdtempSync(path.join(tmp, 'j-'))
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-ts-unit-'))
  lane._resetNodeWarning()
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(tmp, { recursive: true, force: true })
})

// A project: <tmp>/proj holds package.json (lists jest) and node_modules/jest; <tmp>/proj/app is rootDir.
let seq = 0
function project({ install = true, listJest = true } = {}) {
  const root = path.join(tmp, `proj${seq++}`) // a new path each time: require.resolve caches by path
  fs.mkdirSync(path.join(root, 'app'), { recursive: true })
  if (listJest) fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ devDependencies: { jest: '^30' } }))
  if (install) {
    const j = path.join(root, 'node_modules', 'jest')
    fs.mkdirSync(path.join(j, 'bin'), { recursive: true })
    fs.writeFileSync(path.join(j, 'bin', 'jest.js'), '')
    fs.writeFileSync(path.join(j, 'package.json'), JSON.stringify({ name: 'jest', version: '30.5.2' }))
  }
  const cfg = (ts) => ({ rootDir: path.join(root, 'app'), stagingDir: path.join(root, 'app', '.brighttest'), ts })
  return { root, app: path.join(root, 'app'), cfg }
}

// An injected spawn: answers `--version`, and for the Jest call writes the results/lcov files like Jest would.
function fakeSpawn({ version = 'v24.1.0', results = 'passing.json', status = 0, lcov = true, extra = {} } = {}) {
  const calls = []
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts })
    if (args[0] === '--version') return { done: Promise.resolve({ stdout: `${version}\n`, status: 0 }) }
    const arg = (n) => args[args.indexOf(n) + 1]
    if (results !== null && arg('--outputFile'))
      fs.writeFileSync(arg('--outputFile'), results === 'bad' ? '{ nope' : sample(results))
    if (args.includes('--coverage') && lcov) {
      fs.mkdirSync(arg('--coverageDirectory'), { recursive: true })
      fs.writeFileSync(path.join(arg('--coverageDirectory'), 'lcov.info'), sample('lcov-relative.info'))
    }
    opts.onData && opts.onData('line one\npartial', 'stderr')
    return { done: Promise.resolve({ stdout: '', stderr: '', status, signal: null, ...extra }) }
  }
  return { spawn, calls }
}

describe('resolveProjectDir', () => {
  const ts = (o) => ({ projectDir: null, ...o })
  it('uses ts.projectDir against the working directory', () => {
    const p = project()
    expect(lane.resolveProjectDir(p.cfg(), ts({ projectDir: '..' }), p.app)).toBe(p.root)
  })
  it('fails for a projectDir that is not a folder', () => {
    const p = project()
    expect(() => lane.resolveProjectDir(p.cfg(), ts({ projectDir: 'nope' }), p.app)).toThrow(/is not a folder/)
  })
  it('finds rootDir or its parent by package.json listing jest', () => {
    const p = project()
    expect(lane.resolveProjectDir(p.cfg(), ts(), p.app)).toBe(p.root)
    fs.writeFileSync(path.join(p.app, 'package.json'), JSON.stringify({ dependencies: { jest: '1' } }))
    expect(lane.resolveProjectDir(p.cfg(), ts(), p.app)).toBe(p.app)
  })
  it('finds a roku-config file', () => {
    const p = project({ listJest: false })
    fs.writeFileSync(path.join(p.root, 'roku-config.ts'), '')
    expect(lane.resolveProjectDir(p.cfg(), ts(), p.app)).toBe(p.root)
  })
  it('fails when nothing looks like a TypeScript project', () => {
    const p = project({ listJest: false })
    expect(() => lane.resolveProjectDir(p.cfg(), ts(), p.app)).toThrow(/no TypeScript project found.*ts\.projectDir/)
  })
})

describe('runJest', () => {
  it('runs the project node on the project jest from the project dir, with the lane flags last-but-pass-through', async () => {
    const p = project()
    const f = fakeSpawn()
    const r = await lane.runJest(
      p.cfg({ args: ['--ci'], jestConfig: 'j.mjs' }),
      { coverage: true, jestArgs: ['-t', 'x'], cwd: p.app },
      { spawn: f.spawn, err: () => {} },
    )
    const jest = f.calls[1]
    expect(jest.cmd).toBe('node')
    expect(jest.args[0]).toBe(fs.realpathSync(path.join(p.root, 'node_modules', 'jest', 'bin', 'jest.js')))
    expect(jest.args.slice(1, 4)).toEqual(['--config', 'j.mjs', '--ci'])
    expect(jest.args).toContain('--json')
    expect(jest.args).toContain('--coverageDirectory')
    expect(jest.args.slice(-2)).toEqual(['-t', 'x'])
    expect(jest.opts.cwd).toBe(p.root)
    expect(jest.opts.timeoutMs).toBe(600000)
    expect(r).toMatchObject({ code: 0, jestVersion: '30.5.2', nodeVersion: 'v24.1.0' })
    expect(r.lcovText).toContain('SF:src/math.ts')
  })

  it('--timeout overrides ts.timeoutSec; ts.command skips the Node and Jest lookup', async () => {
    const p = project({ install: false })
    const f = fakeSpawn()
    const r = await lane.runJest(
      p.cfg({ command: ['pnpm', 'exec', 'jest'], timeoutSec: 9 }),
      { timeout: '3', cwd: p.app },
      { spawn: f.spawn, err: () => {} },
    )
    expect(f.calls).toHaveLength(1)
    expect(f.calls[0].cmd).toBe('pnpm')
    expect(f.calls[0].args.slice(0, 2)).toEqual(['exec', 'jest'])
    expect(f.calls[0].opts.timeoutMs).toBe(3000)
    expect(r.jestVersion).toBeNull()
  })

  it('warns once when the project Node is older than 24, never for 24', async () => {
    const p = project()
    const err = vi.fn()
    await lane.runJest(p.cfg(), { cwd: p.app }, { spawn: fakeSpawn({ version: 'v22.5.0' }).spawn, err })
    await lane.runJest(p.cfg(), { cwd: p.app }, { spawn: fakeSpawn({ version: 'v22.5.0' }).spawn, err })
    const notes = err.mock.calls.map((c) => c[0]).filter((s) => s.includes('need Node 24'))
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain('v22.5.0')
    lane._resetNodeWarning()
    const err2 = vi.fn()
    await lane.runJest(p.cfg(), { cwd: p.app }, { spawn: fakeSpawn({ version: 'v24.0.0' }).spawn, err: err2 })
    expect(err2.mock.calls.map((c) => c[0]).join('')).not.toContain('need Node 24')
  })

  it('prefixes Jest output lines with [ts] and flushes a partial last line', async () => {
    const p = project()
    const err = vi.fn()
    await lane.runJest(p.cfg(), { cwd: p.app }, { spawn: fakeSpawn().spawn, err })
    const out = err.mock.calls.map((c) => c[0])
    expect(out).toContain('[ts] line one\n')
    expect(out).toContain('[ts] partial\n')
  })

  it('throws TsLaneError for a Node that cannot run, Jest not installed, a spawn error', async () => {
    const p = project()
    const noNode = () => ({
      done: Promise.resolve({ stdout: '', status: null, error: Object.assign(new Error('x'), { code: 'ENOENT' }) }),
    })
    await expect(lane.runJest(p.cfg(), { cwd: p.app }, { spawn: noNode, err: () => {} })).rejects.toThrow(
      /cannot run ts\.node "node" \(ENOENT\)/,
    )
    const q = project({ install: false })
    await expect(lane.runJest(q.cfg(), { cwd: q.app }, { spawn: fakeSpawn().spawn, err: () => {} })).rejects.toThrow(
      /Jest not found/,
    )
    const bad = {
      spawn: (c, a) =>
        a[0] === '--version'
          ? fakeSpawn().spawn(c, a)
          : { done: Promise.resolve({ error: Object.assign(new Error('x'), { code: 'EACCES' }) }) },
      err: () => {},
    }
    const p2 = project()
    await expect(lane.runJest(p2.cfg(), { cwd: p2.app }, bad)).rejects.toThrow(/cannot run the Jest command \(EACCES\)/)
  })

  it.each([
    ['a timeout', { results: null, status: null, extra: { timedOut: true } }, /did not finish within 3s/],
    ['no results file', { results: null, status: 1 }, /exited 1 and wrote no results file \(no tests found/],
    [
      'a killed Jest',
      { results: null, status: null, extra: { signal: 'SIGKILL' } },
      /by SIGKILL and wrote no results file/,
    ],
    ['an unreadable results file', { results: 'bad' }, /not valid JSON/],
    ['a failing run', { results: 'mixed-with-runtime-error.json', status: 1 }, /1 test failed/],
    ['a non-zero exit after green tests', { status: 1 }, /exited 1 after all tests passed/],
  ])('fails closed on %s', async (_n, spawnOpts, reason) => {
    const p = project()
    const r = await lane.runJest(
      p.cfg(),
      { cwd: p.app, timeout: 3 },
      { spawn: fakeSpawn(spawnOpts).spawn, err: () => {} },
    )
    expect(r.code).toBe(1)
    expect(r.summary.ok).toBe(false)
    expect(r.summary.reason).toMatch(reason)
  })

  it('passes with no tests only with --passWithNoTests (in ts.args or after --)', async () => {
    const p = project()
    const run = (cfgArgs, extra) =>
      lane.runJest(
        p.cfg({ args: cfgArgs }),
        { cwd: p.app, jestArgs: extra },
        { spawn: fakeSpawn({ results: 'no-tests.json' }).spawn, err: () => {} },
      )
    expect((await run([], [])).code).toBe(1)
    expect((await run(['--passWithNoTests'], [])).code).toBe(0)
    expect((await run([], ['--passWithNoTests=true'])).code).toBe(0)
  })

  it('code 3 when coverage is asked for and no lcov.info exists; 1 still wins over 3', async () => {
    const p = project()
    const r = await lane.runJest(
      p.cfg(),
      { cwd: p.app, coverage: true },
      { spawn: fakeSpawn({ lcov: false }).spawn, err: () => {} },
    )
    expect(r).toMatchObject({ code: 3, lcovText: null })
    const f = await lane.runJest(
      p.cfg(),
      { cwd: p.app, coverage: true },
      { spawn: fakeSpawn({ lcov: false, results: 'mixed-with-runtime-error.json', status: 1 }).spawn, err: () => {} },
    )
    expect(f.code).toBe(1)
  })

  it('removes its staging folder', async () => {
    const p = project()
    await lane.runJest(p.cfg(), { cwd: p.app, coverage: true }, { spawn: fakeSpawn().spawn, err: () => {} })
    expect(fs.readdirSync(path.join(p.app, '.brighttest'))).toEqual([])
  })
})

describe('run', () => {
  const capture = () => {
    const out = []
    vi.spyOn(process.stdout, 'write').mockImplementation((x) => (out.push(String(x)), true))
    return out
  }
  const go = (p, opts, spawnOpts, cfgTs = {}) => {
    const err = []
    return lane
      .run(p.cfg(cfgTs), { cwd: p.app, ...opts }, { spawn: fakeSpawn(spawnOpts).spawn, err: (s) => err.push(s) })
      .then((code) => ({ code, err: err.join('') }))
  }

  it('prints the summary and returns 0 for a passing run', async () => {
    const out = capture()
    const p = project()
    const r = await go(p, {})
    expect(r.code).toBe(0)
    const text = out.join('')
    expect(text).toContain('brighttest: TypeScript (Jest 30.5.2, node 24.1.0')
    expect(text).toMatch(/TypeScript: \d+ passed, 0 failed/)
  })

  it('prints failures with the file and message, and the reason', async () => {
    const out = capture()
    const r = await go(project(), {}, { results: 'mixed-with-runtime-error.json', status: 1 })
    expect(r.code).toBe(1)
    const text = out.join('')
    expect(text).toContain('FAIL')
    expect(text).toContain('TypeScript failed: 1 test failed')
    expect(text).toMatch(/1 skipped, 1 todo/)
  })

  it('writes --junit (one brighttest.ts suite) and the TypeScript LCOV and table', async () => {
    const out = capture()
    const p = project()
    const r = await go(p, {
      coverage: true,
      junit: path.join(p.app, 'o', 'j.xml'),
      tsLcov: path.join(p.app, 'o', 't.info'),
    })
    expect(r.code).toBe(0)
    expect(fs.readFileSync(path.join(p.app, 'o', 'j.xml'), 'utf8')).toMatch(
      /^<\?xml[\s\S]*<testsuite name="brighttest\.ts"/,
    )
    expect(fs.readFileSync(path.join(p.app, 'o', 't.info'), 'utf8')).toContain('SF:src/math.ts')
    const text = out.join('')
    expect(text).toContain('Coverage: TypeScript')
    expect(text).toContain('JUnit report:')
  })

  it('appendJunit adds the suite after the one already in --junit and exits 1 when that file cannot take it', async () => {
    capture()
    const p = project()
    const f = path.join(p.app, 'j.xml')
    fs.writeFileSync(f, '<testsuites>\n  <testsuite name="brighttest" tests="1" failures="0"/>\n</testsuites>\n')
    const a = await go(p, { junit: f, appendJunit: true })
    expect(a.code).toBe(0)
    const xml = fs.readFileSync(f, 'utf8')
    expect(xml.indexOf('name="brighttest"')).toBeLessThan(xml.indexOf('name="brighttest.ts"'))
    fs.writeFileSync(f, 'not xml')
    const b = await go(p, { junit: f, appendJunit: true })
    expect(b.code).toBe(1)
    expect(b.err).toContain('could not write --junit')
  })

  it('exit 3 and a coverageReporters hint when no lcov.info was written', async () => {
    capture()
    const r = await go(project(), { coverage: true }, { lcov: false })
    expect(r.code).toBe(3)
    expect(r.err).toContain('coverageReporters')
  })

  it('exit 1 when --junit or --ts-lcov cannot be written', async () => {
    capture()
    const p = project()
    const blocker = path.join(p.app, 'file')
    fs.writeFileSync(blocker, '')
    const a = await go(p, { junit: path.join(blocker, 'j.xml') })
    expect(a.code).toBe(1)
    expect(a.err).toContain('could not write --junit')
    const b = await go(p, { coverage: true, tsLcov: path.join(blocker, 't.info') })
    expect(b.code).toBe(1)
    expect(b.err).toContain('could not write --ts-lcov')
  })

  it('exit 2 with a one-line message for setup errors and a bad ts block', async () => {
    capture()
    const p = project({ listJest: false })
    const a = await go(p, {})
    expect(a.code).toBe(2)
    expect(a.err).toMatch(/\[brighttest ts\] no TypeScript project found/)
    const q = project()
    const b = await go(q, {}, {}, { timeoutSec: 'x' })
    expect(b.code).toBe(2)
    expect(b.err).toContain('ts.timeoutSec')
  })
})

describe('appendJunitSuite', () => {
  const SUITE = '  <testsuite name="brighttest.ts" tests="1" failures="0">\n  </testsuite>\n'
  const BS =
    '<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n  <testsuite name="brighttest" tests="2" failures="0">\n  </testsuite>\n</testsuites>\n'
  it('adds the suite after the existing one and leaves that suite as it was', () => {
    const f = path.join(mkTmp(), 'j.xml')
    fs.writeFileSync(f, BS)
    expect(lane.appendJunitSuite(f, SUITE)).toBeNull()
    const text = fs.readFileSync(f, 'utf8')
    expect(text.startsWith(BS.slice(0, BS.indexOf('</testsuites>')))).toBe(true)
    expect(text.indexOf('name="brighttest"')).toBeLessThan(text.indexOf('name="brighttest.ts"'))
    expect(text.endsWith('</testsuites>\n')).toBe(true)
    expect(text.match(/<testsuite /g)).toHaveLength(2)
  })
  it('writes a document with just the suite when the file is missing, making its folder', () => {
    const f = path.join(mkTmp(), 'new', 'j.xml')
    expect(lane.appendJunitSuite(f, SUITE)).toBeNull()
    expect(fs.readFileSync(f, 'utf8')).toBe(
      `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n${SUITE}</testsuites>\n`,
    )
  })
  it('refuses a file that is not a JUnit document and leaves it alone', () => {
    const f = path.join(mkTmp(), 'j.xml')
    fs.writeFileSync(f, 'not xml')
    expect(lane.appendJunitSuite(f, SUITE)).toContain('no </testsuites>')
    expect(fs.readFileSync(f, 'utf8')).toBe('not xml')
  })
  it('reports an unreadable file instead of throwing', () => {
    const d = mkTmp() // a folder where the file should be
    expect(typeof lane.appendJunitSuite(d, SUITE)).toBe('string')
  })
})

describe('defaults and error paths', () => {
  it('runJest and run use the real stderr when no deps are given, and report a missing project as exit 2', async () => {
    const p = project({ listJest: false })
    const written = []
    vi.spyOn(process.stderr, 'write').mockImplementation((x) => (written.push(String(x)), true))
    await expect(lane.runJest(p.cfg(), { cwd: p.app })).rejects.toThrow(/no TypeScript project found/)
    expect(await lane.run(p.cfg(), { cwd: p.app })).toBe(2)
    expect(written.join('')).toContain('[brighttest ts] no TypeScript project found')
  })

  it('treats a rootDir that is not a folder as "not a project" instead of throwing', () => {
    const f = path.join(tmp, 'afile')
    fs.writeFileSync(f, '')
    const cfg = { rootDir: f }
    expect(() => lane.resolveProjectDir(cfg, { projectDir: null }, tmp)).toThrow(/no TypeScript project found/)
  })

  it('rethrows an error that is not a setup error', async () => {
    const p = project()
    const spawn = () => {
      throw new RangeError('boom')
    }
    await expect(lane.run(p.cfg(), { cwd: p.app }, { spawn, err: () => {} })).rejects.toThrow('boom')
  })
})
