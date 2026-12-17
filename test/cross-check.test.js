import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const crossCheck = require('../lib/cross-check.js')
const { diffCases, parseRooibosCases } = crossCheck

const m = (o) => new Map(Object.entries(o))

describe('diffCases', () => {
  it('classifies agree, diverge, device-only and headless-only', () => {
    const r = diffCases(
      m({ 'S | g | a': true, 'S | g | b': true, 'S | g | h': true }),
      m({ 'S | g | a': true, 'S | g | b': false, 'S | g | d': true }),
    )
    expect(r.agree).toEqual(['S | g | a'])
    expect(r.diverge).toEqual([{ key: 'S | g | b', hlPass: true, devPass: false }])
    expect(r.deviceOnly).toEqual(['S | g | d'])
    expect(r.headlessOnly).toEqual(['S | g | h'])
  })
  it('separates BTNet_ and BTMedia_ suites from unexpected headless-only cases', () => {
    const r = diffCases(m({ 'BTNet_x | g | a': true, 'BTMedia_y | g | b': true, 'Z | g | c': true }), m({}), {
      netSuites: new Set(['BTNet_x']),
      mediaSuites: new Set(['BTMedia_y']),
    })
    expect(r.netOnly).toEqual(['BTNet_x | g | a'])
    expect(r.mediaOnly).toEqual(['BTMedia_y | g | b'])
    expect(r.headlessOnly).toEqual(['Z | g | c'])
  })
  it('handles partial-run inputs: an empty leg', () => {
    expect(diffCases(m({ 'S | g | a': true }), m({}))).toMatchObject({
      agree: [],
      deviceOnly: [],
      headlessOnly: ['S | g | a'],
    })
    expect(diffCases(m({}), m({ 'S | g | a': true }))).toMatchObject({
      agree: [],
      deviceOnly: ['S | g | a'],
      headlessOnly: [],
    })
    expect(diffCases(m({}), m({}))).toMatchObject({ agree: [], diverge: [], deviceOnly: [], headlessOnly: [] })
  })
})

describe('parseRooibosCases', () => {
  it('keys cases by suite, group and name and strips colour', () => {
    const out =
      '> SUITE: S\n  Describe: g\n<<<< END It: \x1b[32mtest a\x1b[0m (PASS) >>>>\n<<<< END It: test b (FAIL) >>>>\n'
    expect([...parseRooibosCases(out)]).toEqual([
      ['S | g | test a', true],
      ['S | g | test b', false],
    ])
  })
})

// Stock Rooibos output: the markers are padded with `>` / `<` to a fixed width, and a name that does not fit cuts the
// END marker to `name...<<` with no `(PASS|FAIL)`.
const pad = (text, ch, width = 80) => text + ch.repeat(Math.max(0, width - text.length))
const endMarker = (name, ok) => {
  const full = `<<<< END It: ${name} (${ok ? 'PASS' : 'FAIL'}) `
  return full.length <= 80 ? pad(full, '<') : `<<<< END It: ${name.slice(0, 56)}...<<`
}
const laneOutput = (suites) =>
  suites
    .map(
      (s) =>
        pad(`> SUITE: ${s.name}`, '>') +
        '\n\n' +
        s.groups
          .map(
            (g) =>
              pad(`>>>> Describe: ${g.name}`, '>') +
              '\n  Location: file:///p/a.spec.bs:3\n\n' +
              g.tests
                .map(
                  ([n, ok]) =>
                    pad(`>>>>>> It: ${n.length > 64 ? n.slice(0, 61) + '...' : n}`, '>') +
                    '\n  Location: file:///p/a.spec.bs:5\n\n' +
                    endMarker(n, ok) +
                    '\n\n',
                )
                .join(''),
          )
          .join(''),
    )
    .join('') + '[Rooibos Result]: PASS\nTotal: 0\n'

describe('parseRooibosCases: every case counts', () => {
  const long = 'compares floats to float literals (assertEqual is type-strict on numbers)'
  const twoTests = laneOutput([
    {
      name: 'example',
      groups: [
        {
          name: 'sanity',
          tests: [
            ['runs a passing assertion', true],
            [long, true],
          ],
        },
      ],
    },
  ])
  it('keeps a case whose END marker was cut by a long name', () => {
    const cases = parseRooibosCases(twoTests)
    expect(cases.size).toBe(2)
    expect([...cases.values()]).toEqual([true, true])
  })
  it('agree equals the number of cases when both lanes print two tests per suite', () => {
    const four = laneOutput([
      {
        name: 'one',
        groups: [
          {
            name: 'g',
            tests: [
              ['short a', true],
              [long, true],
            ],
          },
        ],
      },
      {
        name: 'two',
        groups: [
          {
            name: 'g',
            tests: [
              ['short b', true],
              [long + ' again', true],
            ],
          },
        ],
      },
    ])
    const r = diffCases(parseRooibosCases(four), parseRooibosCases(four.replace(/\n/g, '\r\n')))
    expect(r.agree).toHaveLength(4)
    expect(r.headlessOnly).toEqual([])
    expect(r.deviceOnly).toEqual([])
  })
  it('settles a cut END marker from the failures in the report tree', () => {
    const out =
      laneOutput([{ name: 'S', groups: [{ name: 'g', tests: [[long, false]] }] }]) +
      '[START TEST REPORT]\nTotal: 1\nFailed: 1\n' +
      `  |-g\n  | |--${long.slice(0, 49)} : FAIL\n`
    expect([...parseRooibosCases(out).values()]).toEqual([false])
  })
  it('keeps suites that share test names apart', () => {
    const out = laneOutput([
      {
        name: 'A',
        groups: [
          {
            name: 'g',
            tests: [
              ['same', true],
              ['other', true],
            ],
          },
        ],
      },
      {
        name: 'B',
        groups: [
          {
            name: 'g',
            tests: [
              ['same', false],
              ['other', true],
            ],
          },
        ],
      },
    ])
    expect([...parseRooibosCases(out)]).toEqual([
      ['A | g | same', true],
      ['A | g | other', true],
      ['B | g | same', false],
      ['B | g | other', true],
    ])
  })
  it('keeps repeated describe names and repeated test names in one suite', () => {
    const out = laneOutput([
      {
        name: 'S',
        groups: [
          {
            name: 'g',
            tests: [
              ['t', true],
              ['t', false],
            ],
          },
          { name: 'g', tests: [['t', true]] },
        ],
      },
    ])
    const cases = parseRooibosCases(out)
    expect(cases.size).toBe(3)
    expect([...cases.values()]).toEqual([true, false, true])
  })
})

// run(): exit codes with fake legs (no spawn, no device).
const rooibos = (cases, { result = true, shutdown = true } = {}) =>
  '> SUITE: S\n  Describe: g\n' +
  cases.map(([n, p]) => `<<<< END It: ${n} (${p ? 'PASS' : 'FAIL'}) >>>>\n`).join('') +
  (result
    ? '[Rooibos Result]: PASS\nTotal: ' +
      cases.length +
      '\nPassed: ' +
      cases.filter((c) => c[1]).length +
      '\nFailed: ' +
      cases.filter((c) => !c[1]).length +
      '\n'
    : '') +
  (shutdown ? '[Rooibos Shutdown]\n' : '')

describe('cross-check run: incomplete legs', () => {
  let dir
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-xcheck-'))
    fs.mkdirSync(path.join(dir, 'source'))
    fs.writeFileSync(path.join(dir, 'manifest'), 'title=x\n')
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const cfg = () => ({
    rootDir: dir,
    sourceGlobs: ['manifest', 'source/**/*'],
    testsFilePattern: '**/*.spec.bs',
    stagingDir: path.join(dir, '.brighttest'),
  })
  const go = (hl, dev, files = {}) => {
    for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), body)
    return crossCheck.run(
      cfg(),
      { host: '127.0.0.1', password: 'pw' },
      {
        headless: async () => ({ built: true, ...hl }),
        acquireForLane: async () => ({ lease: { release() {} } }),
        buildAndRun: async () => dev,
      },
    )
  }
  const both = [
    ['a', true],
    ['b', true],
  ]

  it('passes a complete pair of legs with matching cases', async () => {
    expect(await go({ output: rooibos(both), exit: { code: 0, signal: null } }, { output: rooibos(both) })).toBe(0)
  })
  it('fails when the headless leg was killed (kill reason set)', async () => {
    expect(await go({ output: rooibos(both), killReason: 'timeout' }, { output: rooibos(both) })).toBe(1)
  })
  it('fails when the headless leg exited abnormally before the Shutdown marker', async () => {
    expect(
      await go(
        { output: rooibos(both, { shutdown: false }), exit: { code: 1, signal: null } },
        { output: rooibos(both) },
      ),
    ).toBe(1)
    expect(
      await go(
        { output: rooibos(both, { shutdown: false }), exit: { code: null, signal: 'SIGSEGV' } },
        { output: rooibos(both) },
      ),
    ).toBe(1)
  })
  it('fails when the headless leg ran fewer tests than its summary declared', async () => {
    const hl = rooibos(both, { result: false }) + 'Total: 5\nPassed: 2\n'
    expect(await go({ output: hl, exit: { code: 0, signal: null } }, { output: rooibos(both) })).toBe(1)
  })
  it('fails when the device leg printed no [Rooibos Result]', async () => {
    expect(await go({ output: rooibos(both) }, { output: rooibos(both, { result: false }) })).toBe(1)
  })
  it('fails on headless-only tests that the device did not run and no known skip explains', async () => {
    expect(
      await go(
        {
          output: rooibos([
            ['a', true],
            ['b', true],
            ['c', true],
          ]),
        },
        { output: rooibos([['a', true]]) },
      ),
    ).toBe(1)
  })
  it('passes headless-only tests explained by a known skip (BTNet_ suite)', async () => {
    const hl = '> SUITE: BTNet_x\n  Describe: g\n<<<< END It: n (PASS) >>>>\n' + rooibos(both)
    const r = await go(
      { output: hl },
      { output: rooibos(both) },
      { 'net.spec.bs': '\'@suite("BTNet_x")\n\' uses BTNet_fixture\n' },
    )
    expect(r).toBe(0)
  })

  it('starts both legs before either finishes, and still reports in headless-first order', async () => {
    const events = []
    let releaseHeadless
    const gate = new Promise((r) => {
      releaseHeadless = r
    })
    const code = crossCheck.run(
      cfg(),
      { host: '127.0.0.1', password: 'pw' },
      {
        headless: async () => {
          events.push('headless-start')
          await gate
          events.push('headless-end')
          return { built: true, output: rooibos(both) }
        },
        acquireForLane: async () => {
          events.push('acquire')
          return {
            lease: {
              release() {
                events.push('release')
              },
            },
          }
        },
        buildAndRun: async () => {
          events.push('device-start')
          releaseHeadless()
          events.push('device-end')
          return { output: rooibos(both) }
        },
      },
    )
    expect(await code).toBe(0)
    // The device leg started and finished its run while the headless leg was still waiting.
    expect(events.slice(0, 4)).toEqual(['headless-start', 'acquire', 'device-start', 'device-end'])
    expect(events.indexOf('headless-end')).toBeGreaterThan(events.indexOf('device-end'))
    expect(events).toContain('release')
  })
  it('a failed headless build wins over the device leg result', async () => {
    const code = await crossCheck.run(
      cfg(),
      { host: '127.0.0.1', password: 'pw' },
      {
        headless: async () => ({ built: false, output: 'boom' }),
        acquireForLane: async () => ({ code: 7 }),
        buildAndRun: async () => ({ output: '' }),
      },
    )
    expect(code).toBe(1)
  })
})
