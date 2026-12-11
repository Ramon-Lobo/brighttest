import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const S = require('../lib/shards.js')
const { resolveHeapPlan } = require('../lib/engine-heap.js')

const MB = 1048576
const items = (...w) => w.map((weight, i) => ({ id: `s${i}`, weight }))

describe('parseShards / autoShards', () => {
  it('accepts a whole number or auto, rejects the rest', () => {
    expect(S.parseShards('2')).toEqual({ auto: false, n: 2 })
    expect(S.parseShards(3)).toEqual({ auto: false, n: 3 })
    expect(S.parseShards('auto')).toEqual({ auto: true, n: 0 })
    for (const bad of ['0', '-1', '1.5', 'two', '', '65']) expect(() => S.parseShards(bad)).toThrow(/--shards/)
  })
  it('auto is bounded by CPUs, memory, spec count and 8', () => {
    const base = { cpus: 4, memMb: 16000, specs: 50, coverage: false }
    expect(S.autoShards(base)).toBe(4)
    expect(S.autoShards({ ...base, cpus: 16, memMb: 64000 })).toBe(8)
    expect(S.autoShards({ ...base, memMb: 7900 })).toBe(3)
    expect(S.autoShards({ ...base, memMb: 7900, coverage: true })).toBe(2)
    expect(S.autoShards({ ...base, specs: 1 })).toBe(1)
    expect(S.autoShards({ ...base, cpus: 1 })).toBe(1)
    expect(S.autoShards({ ...base, memMb: 1000 })).toBe(1)
  })
})

describe('specWeight', () => {
  it('counts @it, and @params lines instead of their @it', () => {
    const text = [
      '@suite("x")',
      "  '@it('a')",
      '  @it("b")',
      '  @params(1)',
      '  @params(2)',
      '  @params(3)',
      '  @it("c")',
    ].join('\n')
    expect(S.specWeight(text)).toBe(1 + 3 + 1)
    expect(S.specWeight('no tests here')).toBe(1)
  })
})

describe('planContiguous', () => {
  it('keeps order, covers every item once, no empty group', () => {
    const plan = S.planContiguous(items(5, 1, 1, 1, 8, 2, 2), 3)
    expect(plan.flat()).toEqual(['s0', 's1', 's2', 's3', 's4', 's5', 's6'])
    expect(plan.every((g) => g.length > 0)).toBe(true)
    expect(plan).toHaveLength(3)
  })
  it('minimises the heaviest group', () => {
    // best split of 4 4 4 4 into 2 is 8/8
    expect(S.planContiguous(items(4, 4, 4, 4), 2)).toEqual([
      ['s0', 's1'],
      ['s2', 's3'],
    ])
    // one huge item stays alone
    expect(S.planContiguous(items(1, 1, 10, 1, 1), 3)).toEqual([['s0', 's1'], ['s2'], ['s3', 's4']])
  })
  it('is deterministic and clamps n to the item count', () => {
    const a = S.planContiguous(items(3, 3, 3, 3, 3, 3), 3)
    expect(S.planContiguous(items(3, 3, 3, 3, 3, 3), 3)).toEqual(a)
    expect(S.planContiguous(items(1, 1), 5)).toEqual([['s0'], ['s1']])
    expect(S.planContiguous([], 3)).toEqual([])
    expect(S.planContiguous(items(0, 0, 0), 2).flat()).toEqual(['s0', 's1', 's2'])
  })
})

describe('planShards', () => {
  const specs = [
    { rel: 'a.spec.bs', weight: 10 },
    { rel: 'b.spec.bs', weight: 1 },
    { rel: 'c.spec.bs', weight: 1 },
  ]
  it('uses test counts without recorded times', () => {
    const p = S.planShards(specs, 2)
    expect(p.basis).toBe('estimated')
    expect(p.shards).toEqual([['a.spec.bs'], ['b.spec.bs', 'c.spec.bs']])
  })
  it('uses recorded seconds only when they cover every spec', () => {
    const times = { 'a.spec.bs': 1, 'b.spec.bs': 1, 'c.spec.bs': 30 }
    const p = S.planShards(specs, 2, times)
    expect(p.basis).toBe('recorded')
    expect(p.shards).toEqual([['a.spec.bs', 'b.spec.bs'], ['c.spec.bs']])
    expect(S.planShards(specs, 2, { 'a.spec.bs': 1 }).basis).toBe('estimated')
  })
})

describe('shardGroups', () => {
  const specs = ['a', 'b', 'c', 'd', 'e', 'f'].map((x) => ({ rel: `t/${x}.spec.bs`, weight: 1 }))
  it('never cuts inside a group, and everything between its ends joins it', () => {
    const plan = S.planShards(specs, 3, undefined, [['t/b.spec.bs', 't/e.spec.bs']])
    const idx = (r) => plan.shards.findIndex((g) => g.includes(r))
    expect(new Set(['b', 'c', 'd', 'e'].map((x) => idx(`t/${x}.spec.bs`))).size).toBe(1)
    expect(plan.shards.flat()).toEqual(specs.map((x) => x.rel))
  })
  it('merges overlapping groups and understands globs', () => {
    const a = S.atoms(specs, [
      ['t/a.spec.bs', 't/c.spec.bs'],
      ['t/b*.spec.bs', 't/d.spec.bs'],
    ])
    expect(a).toEqual([['t/a.spec.bs', 't/b.spec.bs', 't/c.spec.bs', 't/d.spec.bs'], ['t/e.spec.bs'], ['t/f.spec.bs']])
    expect(S.atoms(specs, undefined)).toHaveLength(6)
    expect(S.atoms(specs, [['t/zzz.spec.bs']])).toHaveLength(6)
  })
  it('rejects a malformed setting', () => {
    expect(() => S.checkGroups('x')).toThrow(/shardGroups/)
    expect(() => S.checkGroups([['ok'], [1]])).toThrow(/shardGroups/)
    expect(() => S.checkGroups([['a', 'b']])).not.toThrow()
  })
})

describe('runOrder', () => {
  const sp = (rel, ...suites) => ({ rel, weight: 1, suites })
  it('orders files by their suite names, as Rooibos runs them, not by path', () => {
    const { ordered, spans } = S.runOrder([
      sp('a/Zeta.spec.bs', 'alpha'),
      sp('a/Alpha.spec.bs', 'zulu'),
      sp('a/Mid.spec.bs', 'mike'),
    ])
    expect(ordered.map((x) => x.rel)).toEqual(['a/Zeta.spec.bs', 'a/Mid.spec.bs', 'a/Alpha.spec.bs'])
    expect(spans).toEqual([])
  })
  it('keeps files together whose suites interleave with another file', () => {
    // f1 holds suites a and c, f2 holds b: f2 runs between f1's suites, so no cut can separate them
    const specs = [sp('f1.spec.bs', 'a', 'c'), sp('f2.spec.bs', 'b'), sp('f3.spec.bs', 'd')]
    expect(S.atoms(specs, undefined)).toEqual([['f1.spec.bs', 'f2.spec.bs'], ['f3.spec.bs']])
  })
  it('sorts by suite name with localeCompare, like the framework', () => {
    const { ordered } = S.runOrder([sp('x', 'b suite'), sp('y', 'A suite'), sp('z', 'a suite')])
    expect(ordered.map((o) => o.rel)).toEqual(['z', 'y', 'x'])
  })
})

describe('shardExcludes / loadShard', () => {
  it('negates the specs of the other shards only', () => {
    const fs = require('node:fs')
    const os = require('node:os')
    const path = require('node:path')
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-shard-'))
    fs.mkdirSync(path.join(root, 'source', 'tests'), { recursive: true })
    for (const n of ['A', 'B', 'C']) fs.writeFileSync(path.join(root, 'source', 'tests', `${n}.spec.bs`), '@it("x")')
    const cfg = { rootDir: root, shard: { index: 1, count: 2, specs: ['source/tests/A.spec.bs'] } }
    expect(S.shardExcludes(cfg).sort()).toEqual(['!source/tests/B.spec.bs', '!source/tests/C.spec.bs'])
    expect(S.shardExcludes({ rootDir: root })).toEqual([])
    const plan = path.join(root, 'plan.json')
    fs.writeFileSync(plan, JSON.stringify({ shards: [['a'], ['b']] }))
    expect(S.loadShard(plan, '2')).toEqual({ index: 2, count: 2, specs: ['b'] })
    expect(() => S.loadShard(plan, '3')).toThrow(/shard-index/)
    expect(() => S.loadShard(path.join(root, 'none.json'), '1')).toThrow(/cannot read/)
    fs.rmSync(root, { recursive: true, force: true })
  })
})

describe('mergeLcov', () => {
  const rec = (sf, das) =>
    `TN:\nSF:${sf}\n${das.map(([l, h]) => `DA:${l},${h}\n`).join('')}LF:${das.length}\nLH:${das.filter(([, h]) => h > 0).length}\nend_of_record\n`
  it('unions lines, sums hits, recomputes LF/LH, keeps first-seen file order', () => {
    const a =
      rec('x.brs', [
        [1, 1],
        [2, 0],
        [3, 0],
      ]) + rec('y.brs', [[5, 0]])
    const b =
      rec('x.brs', [
        [1, 0],
        [2, 2],
        [3, 0],
      ]) + rec('z.brs', [[9, 4]])
    const m = S.mergeLcov([a, b])
    expect(m.count).toBe(3)
    expect(m.text).toBe(
      rec('x.brs', [
        [1, 1],
        [2, 2],
        [3, 0],
      ]) +
        rec('y.brs', [[5, 0]]) +
        rec('z.brs', [[9, 4]]),
    )
  })
  it('merging a split of one run gives the whole run (hit / not hit)', () => {
    const whole = rec('x.brs', [
      [1, 3],
      [2, 1],
      [3, 0],
      [4, 0],
    ])
    const half1 = rec('x.brs', [
      [1, 2],
      [2, 1],
      [3, 0],
      [4, 0],
    ])
    const half2 = rec('x.brs', [
      [1, 1],
      [2, 0],
      [3, 0],
      [4, 0],
    ])
    expect(S.mergeLcov([half1, half2]).text).toBe(whole)
  })
})

describe('mergeJunit', () => {
  const junit = (cases, extra = '') =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n  <testsuite name="brighttest" tests="${cases.length}" failures="${cases.filter((c) => c[1]).length}">\n` +
    `    <properties><property name="brighttest.lane" value="headless"/></properties>\n` +
    cases
      .map(([n, f]) =>
        f ? `    <testcase name="${n}"><failure>boom</failure></testcase>\n` : `    <testcase name="${n}"/>\n`,
      )
      .join('') +
    extra +
    `  </testsuite>\n</testsuites>\n`
  it('concatenates cases in shard order and sums the counts', () => {
    const x = S.mergeJunit([{ xml: junit([['a'], ['b', 1]]) }, { xml: junit([['c']]) }])
    expect(x).toContain('tests="3" failures="1"')
    expect(x.indexOf('name="a"')).toBeLessThan(x.indexOf('name="b"'))
    expect(x.indexOf('name="b"')).toBeLessThan(x.indexOf('name="c"'))
    expect((x.match(/<testcase /g) || []).length).toBe(3)
  })
  it('turns a shard without a file into a failing case named after it', () => {
    const x = S.mergeJunit([{ xml: junit([['a']]) }, { missing: 'shard 2/2 was killed by SIGKILL' }])
    expect(x).toContain('tests="2" failures="1"')
    expect(x).toContain('name="shard 2/2"')
    expect(x).toContain('killed by SIGKILL')
  })
  it('merges system-out blocks and leftover counts, labelled per shard', () => {
    const so = (t) => `    <system-out>${t}</system-out>\n`
    const withLeft = (xml, n) =>
      xml.replace('</properties>', `<property name="brighttest.leftovers" value="${n}"/></properties>`)
    const x = S.mergeJunit([
      { xml: withLeft(junit([['a']], so('1 Timer after A')), 1) },
      { xml: withLeft(junit([['b']], so('2 Tasks after B')), 2) },
    ])
    expect(x).toContain('brighttest.leftovers" value="3"')
    expect((x.match(/<system-out>/g) || []).length).toBe(1)
    expect(x).toContain('[shard 1/2]')
    expect(x).toContain('2 Tasks after B')
  })
})

describe('mergeExit', () => {
  it('any failure or crash fails the run', () => {
    expect(S.mergeExit([0, 0])).toBe(0)
    expect(S.mergeExit([0, 1])).toBe(1)
    expect(S.mergeExit([0, null])).toBe(1)
    expect(S.mergeExit([3, 0])).toBe(3)
    expect(S.mergeExit([3, 1])).toBe(1)
    expect(S.mergeExit([2, 1])).toBe(2)
    expect(S.mergeExit([0, 137])).toBe(1)
  })
})

describe('childArgv', () => {
  it('drops the sharding flags and the report paths', () => {
    expect(
      S.childArgv([
        '-c',
        'b.json',
        '--shards',
        '2',
        '--coverage',
        '--lcov',
        'x.info',
        '--junit=j.xml',
        '--timeout',
        '9',
      ]),
    ).toEqual(['-c', 'b.json', '--coverage', '--timeout', '9'])
    expect(S.childArgv(['--lcov', '--coverage', '--shards=auto'])).toEqual(['--coverage'])
  })
})

describe('suiteSeconds', () => {
  it('times each spec file from its first line to the next one', () => {
    const st = [
      { t: 0, text: 'Suite A' },
      { t: 1000, text: '  source/tests/A.spec.bs' },
      { t: 4000, text: '  source/tests/B.spec.bs' },
      { t: 5000, text: '  ✓ test' },
    ]
    expect(S.suiteSeconds(st, 9000)).toEqual({ 'source/tests/A.spec.bs': 3, 'source/tests/B.spec.bs': 5 })
  })
})

describe('heap budget per shard', () => {
  it('divides the machine memory among the shards', () => {
    const deps = {
      totalmem: () => 8000 * MB,
      constrainedMemory: () => 0,
      isolateCaps: true,
      coverage: true,
      warn: () => {},
    }
    const whole = resolveHeapPlan({}, deps)
    const half = resolveHeapPlan({ shard: { count: 2 } }, deps)
    expect(half.mode).toBe('isolates')
    expect(half.appMb).toBeLessThanOrEqual(whole.appMb)
    const warned = []
    resolveHeapPlan(
      { engineHeapBudgetMb: { app: 5000 }, shard: { count: 2 } },
      { ...deps, warn: (m) => warned.push(m) },
    )
    expect(warned.join()).toMatch(/above this machine's memory/)
    const none = []
    resolveHeapPlan({ engineHeapBudgetMb: { app: 5000 } }, { ...deps, warn: (m) => none.push(m) })
    expect(none).toEqual([])
  })
})

describe('runShards (fake children)', () => {
  const fs = require('node:fs')
  const os = require('node:os')
  const path = require('node:path')
  const mk = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-shardrun-'))
    return { rootDir: root, stagingDir: path.join(root, '.brighttest') }
  }
  const specs = [
    { rel: 'a.spec.bs', weight: 2 },
    { rel: 'b.spec.bs', weight: 2 },
  ]
  // a child that reports `totals` and exits with `status` (or the signal)
  const fake = (plan) => (cmd, args, o) => {
    const i = Number(args[args.indexOf('--shard-index') + 1])
    const f = plan[i - 1]
    const junit = args[args.indexOf('--junit') + 1]
    const done = Promise.resolve().then(() => {
      if (f.out) o.onData(f.out, 'stdout')
      if (f.junit) fs.writeFileSync(junit, f.junit)
      return { status: f.signal ? null : f.status, signal: f.signal || null }
    })
    return { done }
  }
  const j = (n, fail = 0) =>
    `<testsuites>\n  <testsuite name="brighttest" tests="${n}" failures="${fail}">\n    <properties><property name="brighttest.lane" value="headless"/></properties>\n    <testcase name="t"/>\n  </testsuite>\n</testsuites>\n`
  const run = async (plan, opts = {}) => {
    const cfg = mk()
    const out = []
    const err = []
    const code = await S.runShards(cfg, { junit: path.join(cfg.rootDir, 'j.xml'), ...opts }, [], 2, specs, {
      spawn: fake(plan),
      noFallback: true,
      out: (s) => out.push(s),
      err: (s) => err.push(s),
    })
    return { code, out: out.join(''), err: err.join(''), cfg }
  }

  it('merges totals and exits 0 when every shard passes; output comes in shard order', async () => {
    const r = await run([
      { status: 0, out: '  brighttest (headless): 2 passed, 0 failed\n', junit: j(2) },
      { status: 0, out: '  brighttest (headless): 3 passed, 0 failed\n', junit: j(3) },
    ])
    expect(r.code).toBe(0)
    expect(r.out).toContain('(headless, 2 shards): 5 passed, 0 failed')
    expect(r.out.indexOf('shard 1/2')).toBeLessThan(r.out.indexOf('shard 2/2'))
    expect(fs.readFileSync(path.join(r.cfg.rootDir, 'j.xml'), 'utf8')).toContain('tests="5"')
  })
  it('a crashed shard fails the run and is named, with a failing case in the JUnit', async () => {
    const r = await run([
      { status: 0, out: '  brighttest (headless): 2 passed, 0 failed\n', junit: j(2) },
      { signal: 'SIGKILL', out: 'partial\n' },
    ])
    expect(r.code).toBe(1)
    expect(r.err).toContain('shard 2/2 was killed by SIGKILL')
    expect(r.err).toContain('results are incomplete')
    const xml = fs.readFileSync(path.join(r.cfg.rootDir, 'j.xml'), 'utf8')
    expect(xml).toContain('failures="1"')
    expect(xml).toContain('name="shard 2/2"')
  })
  it('a failing shard fails the run and is named', async () => {
    const f = await run([
      { status: 0, out: '  brighttest (headless): 2 passed, 0 failed\n', junit: j(2) },
      { status: 1, out: '  brighttest (headless): 1 passed, 1 failed\n', junit: j(2, 1) },
    ])
    expect(f.code).toBe(1)
    expect(f.out).toContain('3 passed, 1 failed')
    expect(f.err).toContain('shard 2/2 exited with code 1')
  })

  // the one-process re-run is spawned without --shard-plan; the fake answers it from `rerun`
  const withRerun = (plan, rerun) => (cmd, args, o) => {
    if (!args.includes('--shard-plan')) {
      expect(args).toContain('--shards')
      return {
        done: Promise.resolve().then(() => {
          o.onData('  brighttest (headless): 5 passed, 0 failed\n', 'stdout')
          return { status: rerun, signal: null }
        }),
      }
    }
    return fake(plan)(cmd, args, o)
  }
  const runFb = async (plan, rerun) => {
    const cfg = mk()
    const out = []
    const err = []
    const code = await S.runShards(
      cfg,
      { junit: path.join(cfg.rootDir, 'j.xml') },
      ['--shards', '2', '--junit', 'x'],
      2,
      specs,
      {
        spawn: withRerun(plan, rerun),
        out: (x) => out.push(x),
        err: (x) => err.push(x),
      },
    )
    return { code, out: out.join(''), err: err.join(''), cfg }
  }
  it('a failure after shard 1 is re-run in one process; passing there means the split caused it', async () => {
    const r = await runFb(
      [
        { status: 0, out: '  brighttest (headless): 2 passed, 0 failed\n', junit: j(2) },
        { status: 1, out: '  brighttest (headless): 1 passed, 2 failed\n', junit: j(3, 2) },
      ],
      0,
    )
    expect(r.code).toBe(0)
    expect(r.err).toContain('running every spec again in one process')
    expect(r.err).toContain('came from the split')
    expect(r.err).toContain('shardGroups')
    // the sharded attempt wrote no merged report: the one-process run owns them
    expect(fs.existsSync(path.join(r.cfg.rootDir, 'j.xml'))).toBe(false)
  })
  it('the same failure in the one-process run is a real failure', async () => {
    const r = await runFb(
      [{ status: 0, out: '  brighttest (headless): 2 passed, 0 failed\n', junit: j(2) }, { signal: 'SIGKILL' }],
      1,
    )
    expect(r.code).toBe(1)
    expect(r.err).toContain('not caused by the split')
  })
  it('a failure in shard 1 needs no re-run: it starts like the one-process run', async () => {
    const r = await runFb(
      [
        { status: 1, out: '  brighttest (headless): 1 passed, 1 failed\n', junit: j(2, 1) },
        { status: 0, out: '  brighttest (headless): 3 passed, 0 failed\n', junit: j(3) },
      ],
      0,
    )
    expect(r.code).toBe(1)
    expect(r.err).not.toContain('again in one process')
  })
})
