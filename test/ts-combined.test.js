import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import combined from '../lib/ts-combined.js'
import lane from '../lib/ts-lane.js'
import cli from '../bin/cli.js'
import args from '../lib/cli-args.js'

const tmps = []
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-tsc-'))
  tmps.push(d)
  return d
}
afterEach(() => {
  vi.restoreAllMocks()
  while (tmps.length) fs.rmSync(tmps.pop(), { recursive: true, force: true })
})

describe('tsFlagConflict', () => {
  it('accepts --ts alone, with --coverage and with --ts-lcov under --coverage', () => {
    expect(combined.tsFlagConflict({ ts: true })).toBe('')
    expect(combined.tsFlagConflict({ ts: true, coverage: true })).toBe('')
    expect(combined.tsFlagConflict({ ts: true, coverage: true, tsLcov: 'a/ts.info' })).toBe('')
  })
  it('says nothing about --device, --cross-check or --shards when --ts is not given', () => {
    expect(combined.tsFlagConflict({ device: true, crossCheck: true, shards: '2', shardPlan: 'p' })).toBe('')
    expect(combined.flagConflict({ shards: '2' })).toBe('')
  })
  it('names `brighttest ts` for --cross-check and --shards', () => {
    for (const [opts, flag] of [
      [{ ts: true, crossCheck: true }, '--cross-check'],
      [{ ts: true, shards: '2' }, '--shards'],
      [{ ts: true, shardPlan: 'p.json' }, '--shards'],
    ]) {
      const m = combined.tsFlagConflict(opts)
      expect(m).toContain(`not ${flag}`)
      expect(m).toContain('use: brighttest ts')
      expect(m).not.toContain('later release')
    }
  })
  it('says --device is coming later and names the form that works now', () => {
    const m = combined.tsFlagConflict({ ts: true, device: true })
    expect(m).toContain('not --device')
    expect(m).toContain('brighttest ts')
    expect(m).toContain('brighttest ts --device) is coming in a later release')
  })
  it('refuses --ts-lcov without --ts, without --coverage, or without a path', () => {
    expect(combined.tsFlagConflict({ tsLcov: 'x' })).toBe('--ts-lcov needs --ts')
    expect(combined.tsFlagConflict({ ts: true, tsLcov: 'x' })).toContain('needs --coverage')
    expect(combined.tsFlagConflict({ ts: true, coverage: true, tsLcov: '--junit' })).toContain('needs a file path')
    expect(combined.tsFlagConflict({ ts: true, coverage: true, tsLcov: '' })).toContain('needs a file path')
  })
})

describe('flagConflict', () => {
  it('keeps the --ts-host rules and adds the --ts ones', () => {
    expect(combined.flagConflict({})).toBe('')
    expect(combined.flagConflict({ tsHost: true, device: true })).toContain('--ts-host')
    expect(combined.flagConflict({ tsHost: true, ts: true })).toBe('')
    expect(combined.flagConflict({ ts: true, device: true })).toContain('brighttest ts')
  })
})

describe('runTsAfter', () => {
  it('does nothing without --ts', async () => {
    const run = vi.fn()
    expect(await combined.runTsAfter({}, {}, 1, { run })).toBe(1)
    expect(run).not.toHaveBeenCalled()
  })
  const call = (opts, laneCode, tsCode) => {
    opts = { ts: true, ...opts }
    const run = vi.fn().mockResolvedValue(tsCode)
    const out = vi.fn()
    return combined.runTsAfter({ cfg: 1 }, opts, laneCode, { run, out }).then((code) => ({ code, run, out }))
  }
  it('takes the worse of the two codes', async () => {
    expect((await call({}, 0, 0)).code).toBe(0)
    expect((await call({}, 0, 1)).code).toBe(1)
    expect((await call({}, 1, 0)).code).toBe(1)
    expect((await call({}, 0, 2)).code).toBe(2)
    expect((await call({}, 1, 3)).code).toBe(1)
    expect((await call({}, 0, 3)).code).toBe(3)
    expect((await call({}, 3, 0)).code).toBe(3)
  })
  it('passes coverage, junit (appended) and the TypeScript LCOV path to the TypeScript lane, not --lcov or --timeout', async () => {
    const { run, out } = await call(
      { coverage: true, junit: 'j.xml', tsLcov: 't.info', lcov: 'b.info', timeout: 5 },
      0,
      0,
    )
    expect(run.mock.calls[0][1]).toEqual({ coverage: true, junit: 'j.xml', appendJunit: true, tsLcov: 't.info' })
    expect(out).toHaveBeenCalledWith('\n')
  })
  it('defaults to no coverage and no files', async () => {
    const { run } = await call({}, 0, 0)
    expect(run.mock.calls[0][1]).toEqual({ coverage: false, junit: null, appendJunit: true, tsLcov: null })
  })
})

describe('appendJunitSuite', () => {
  const SUITE = '  <testsuite name="brighttest.ts" tests="1" failures="0">\n  </testsuite>\n'
  const BS =
    '<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n  <testsuite name="brighttest" tests="2" failures="0">\n  </testsuite>\n</testsuites>\n'
  it('adds the suite after the existing one and leaves that suite as it was', () => {
    const f = path.join(tmp(), 'j.xml')
    fs.writeFileSync(f, BS)
    expect(lane.appendJunitSuite(f, SUITE)).toBeNull()
    const text = fs.readFileSync(f, 'utf8')
    expect(text.startsWith(BS.slice(0, BS.indexOf('</testsuites>')))).toBe(true)
    expect(text.indexOf('name="brighttest"')).toBeLessThan(text.indexOf('name="brighttest.ts"'))
    expect(text.endsWith('</testsuites>\n')).toBe(true)
    expect(text.match(/<testsuite /g)).toHaveLength(2)
  })
  it('writes a document with just the suite when the file is missing, making its folder', () => {
    const f = path.join(tmp(), 'new', 'j.xml')
    expect(lane.appendJunitSuite(f, SUITE)).toBeNull()
    expect(fs.readFileSync(f, 'utf8')).toBe(
      `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n${SUITE}</testsuites>\n`,
    )
  })
  it('refuses a file that is not a JUnit document and leaves it alone', () => {
    const f = path.join(tmp(), 'j.xml')
    fs.writeFileSync(f, 'not xml')
    expect(lane.appendJunitSuite(f, SUITE)).toContain('no </testsuites>')
    expect(fs.readFileSync(f, 'utf8')).toBe('not xml')
  })
  it('reports an unreadable file instead of throwing', () => {
    const d = tmp() // a folder where the file should be
    expect(typeof lane.appendJunitSuite(d, SUITE)).toBe('string')
  })
})

describe('main argv validation knows --ts and --ts-lcov', () => {
  it('accepts them and still rejects a typo', () => {
    expect(args.validateMainArgs(['--ts', '--coverage', '--ts-lcov', 'a.info'])).toEqual([])
    expect(args.validateMainArgs(['--ts-lcov=a.info'])).toEqual([])
    expect(args.validateMainArgs(['--ts-lcov'])).toEqual(['--ts-lcov needs a value'])
    expect(args.validateMainArgs(['--tss'])[0]).toContain('unknown option')
  })
})

describe('parseArgs reads --ts and --ts-lcov', () => {
  it('sets ts and the LCOV path (both spellings)', () => {
    expect(cli.parseArgs(['--ts', '--ts-lcov', 'a.info']).ts).toBe(true)
    expect(cli.parseArgs(['--ts-lcov', 'a.info']).tsLcov).toBe('a.info')
    expect(cli.parseArgs(['--ts-lcov=b.info']).tsLcov).toBe('b.info')
    expect(cli.parseArgs([]).ts).toBeUndefined()
  })
})
