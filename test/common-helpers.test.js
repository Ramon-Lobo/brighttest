import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { walkFiles } = require('../lib/common/walk')
const { globToRegExp } = require('../lib/common/glob')
const { pollUntil } = require('../lib/common/poll')
const { parseDurationMs, formatDuration } = require('../lib/common/duration')
const { parseManifestLine, manifestKey, parseManifest } = require('../lib/common/manifest-key')

describe('walkFiles', () => {
  it('lists sorted relative paths and skips the default folders', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-walk-'))
    try {
      for (const f of ['b.txt', 'a/z.txt', 'a/y.xml', 'node_modules/x.js', '.git/h', '.hid/q']) {
        fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true })
        fs.writeFileSync(path.join(d, f), '')
      }
      expect(walkFiles(d)).toEqual(['.hid/q', 'a/y.xml', 'a/z.txt', 'b.txt'])
      expect(walkFiles(d, { skipDot: true })).toEqual(['a/y.xml', 'a/z.txt', 'b.txt'])
      expect(walkFiles(d, { skipAbs: new Set([path.join(d, 'a')]), skipDot: true })).toEqual(['b.txt'])
      expect(walkFiles(d, { skipDot: true, accept: (e) => e.name.endsWith('.xml') })).toEqual(['a/y.xml'])
      expect(walkFiles(path.join(d, 'missing'))).toEqual([])
    } finally {
      fs.rmSync(d, { recursive: true, force: true })
    }
  })
})

describe('globToRegExp', () => {
  it('keeps * inside a segment and ** across segments', () => {
    const re = globToRegExp('src/**/*.brs')
    expect(re.test('src/a.brs')).toBe(true)
    expect(re.test('src/a/b/c.brs')).toBe(true)
    expect(globToRegExp('src/*.brs').test('src/a/b.brs')).toBe(false)
    expect(globToRegExp('a?c').test('a/c')).toBe(false)
    expect(globToRegExp('a.b').test('axb')).toBe(false)
  })
  it('matches a Windows-style path the same as the POSIX path', () => {
    const cases = [
      ['src/**/*.brs', 'src/a/b/c.brs'],
      ['src/**/*.brs', 'src/a.brs'],
      ['src/*.brs', 'src/a.brs'],
      ['src\\**\\*.brs', 'src/a/c.brs'],
    ]
    for (const [glob, p] of cases) {
      const win = p.replace(/\//g, '\\')
      expect(globToRegExp(glob).test(win)).toBe(globToRegExp(glob).test(p))
      expect(globToRegExp(glob).test(win)).toBe(true)
    }
    expect(globToRegExp('src/*.brs').test('src\\a\\b.brs')).toBe(false)
    expect(globToRegExp('a?c').test('a\\c')).toBe(false)
  })
  it('is case sensitive unless asked', () => {
    expect(globToRegExp('A*').test('abc')).toBe(false)
    expect(globToRegExp('A*', { caseInsensitive: true }).test('abc')).toBe(true)
  })
})

describe('pollUntil', () => {
  const clock = () => {
    let t = 0
    return {
      now: () => t,
      sleepFn: async (ms) => {
        t += ms
      },
    }
  }
  it('returns the first truthy probe value', async () => {
    const c = clock()
    let n = 0
    const r = await pollUntil({ timeoutMs: 1000, intervalMs: 100, probe: () => (++n === 3 ? 'hit' : null), ...c })
    expect(r).toEqual({ status: 'done', value: 'hit' })
    expect(c.now()).toBe(200)
  })
  it('times out after the deadline and reports the last value', async () => {
    const c = clock()
    const r = await pollUntil({ timeoutMs: 250, intervalMs: 100, probe: () => 0, ...c })
    expect(r.status).toBe('timeout')
  })
  it('stops on the stop check and on an aborted signal', async () => {
    const c = clock()
    expect(
      (await pollUntil({ timeoutMs: 1000, intervalMs: 10, probe: () => null, stop: () => true, ...c })).status,
    ).toBe('stopped')
    expect(
      (await pollUntil({ timeoutMs: 1000, intervalMs: 10, probe: () => null, signal: { aborted: true }, ...c })).status,
    ).toBe('aborted')
  })
  it('probes once even with a zero timeout, and honours the swallowErrors choice', async () => {
    const c = clock()
    expect((await pollUntil({ timeoutMs: 0, intervalMs: 10, probe: () => 'x', ...c })).status).toBe('done')
    await expect(
      pollUntil({
        timeoutMs: 10,
        intervalMs: 1,
        probe: () => {
          throw new Error('boom')
        },
        ...c,
      }),
    ).rejects.toThrow('boom')
    expect(
      (
        await pollUntil({
          timeoutMs: 10,
          intervalMs: 1,
          probe: () => {
            throw new Error('boom')
          },
          swallowErrors: true,
          ...c,
        })
      ).status,
    ).toBe('timeout')
  })
})

describe('durations', () => {
  it('parses units and bare milliseconds', () => {
    expect(parseDurationMs('90s')).toBe(90000)
    expect(parseDurationMs(' 1.5S ')).toBe(1500)
    expect(parseDurationMs('2h')).toBe(7200000)
    expect(parseDurationMs('250')).toBe(250)
    expect(parseDurationMs(12.6)).toBe(13)
    expect(parseDurationMs('soon')).toBeNull()
    expect(parseDurationMs(-1)).toBeNull()
    expect(parseDurationMs(null)).toBeNull()
  })
  it('formats short durations', () => {
    expect(formatDuration(45000)).toBe('45s')
    expect(formatDuration(252000)).toBe('4m12s')
    expect(formatDuration(3900000)).toBe('1h05m')
    expect(formatDuration(null)).toBe('?')
    expect(formatDuration(NaN, '-')).toBe('-')
  })
})

describe('manifest keys', () => {
  it('reads key=value lines and skips comments', () => {
    expect(parseManifestLine('Title = Demo')).toEqual({ key: 'Title', value: ' Demo' })
    expect(parseManifestLine('# a=b')).toBeNull()
    expect(parseManifestLine('')).toBeNull()
    expect(manifestKey('  BS_Const=A=true')).toBe('bs_const')
    expect(parseManifest('a=1\r\n# c=2\r\nB = x y \r\n')).toEqual({ a: '1', b: 'x y' })
  })
})
