import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const {
  resolveHeapPlan,
  heapArgs,
  heapEnv,
  childEnv,
  resetNodeOptionsWarning,
  describePlan,
  defaultBudget,
} = require('../lib/engine-heap.js')
const { EngineHeapConfigError } = require('../lib/config.js')

const MB = 1048576
const mem = (mb, constrainedMb = 0) => ({
  totalmem: () => mb * MB,
  constrainedMemory: () => constrainedMb * MB,
  warn: () => {},
})

describe('resolveHeapPlan', () => {
  it('an explicit engineHeapMb wins: one process-wide cap, as before', () => {
    const plan = resolveHeapPlan({ engineHeapMb: 3000 }, { ...mem(16384), isolateCaps: true })
    expect(plan).toEqual({ mode: 'process', heapMb: 3000 })
    expect(heapArgs(plan)).toEqual(['--max-old-space-size=3000'])
    expect(heapEnv(plan)).toEqual({})
  })

  it('a programmatic maxHeapMb wins over the config', () => {
    const plan = resolveHeapPlan({ engineHeapMb: 3000 }, { ...mem(16384), isolateCaps: true, maxHeapMb: 2048 })
    expect(plan).toEqual({ mode: 'process', heapMb: 2048 })
  })

  it('an engine without per-isolate caps keeps the single default cap (no behavior change)', () => {
    expect(resolveHeapPlan({}, { ...mem(8192), isolateCaps: false, coverage: true })).toEqual({
      mode: 'process',
      heapMb: 4096,
    })
    expect(resolveHeapPlan({}, { ...mem(8192), isolateCaps: false })).toEqual({ mode: 'process', heapMb: 6144 })
  })

  it('a patched engine gets per-isolate caps through the environment and no node flag', () => {
    const plan = resolveHeapPlan({}, { ...mem(8090), isolateCaps: true, coverage: true })
    expect(plan.mode).toBe('isolates')
    expect(heapArgs(plan)).toEqual([])
    expect(heapEnv(plan)).toEqual({
      BRS_APP_HEAP_MB: String(plan.appMb),
      BRS_COVERAGE_TASK_HEAP_MB: String(plan.coverageMb),
      BRS_TASK_HEAP_MB: String(plan.taskMb),
    })
    expect(describePlan(plan)).toMatch(/heap budget: app \d+ MB, coverage task \d+ MB/)
  })

  it('engineHeapBudgetMb overrides single roles', () => {
    const plan = resolveHeapPlan({ engineHeapBudgetMb: { app: 3000 } }, { ...mem(8090), isolateCaps: true })
    expect(plan.appMb).toBe(3000)
    expect(plan.taskMb).toBe(defaultBudget(8090, false).taskMb)
  })

  it('engineHeapMb makes engineHeapBudgetMb ignored with a warning', () => {
    const warnings = []
    const plan = resolveHeapPlan(
      { engineHeapMb: 4096, engineHeapBudgetMb: { app: 3000 } },
      { ...mem(8090), isolateCaps: true, warn: (m) => warnings.push(m) },
    )
    expect(plan).toEqual({ mode: 'process', heapMb: 4096 })
    expect(warnings.join()).toMatch(/engineHeapBudgetMb is ignored/)
  })

  it('engineHeapBudgetMb on an engine without caps warns and uses the single cap', () => {
    const warnings = []
    const plan = resolveHeapPlan(
      { engineHeapBudgetMb: { app: 3000 } },
      { ...mem(8192), isolateCaps: false, warn: (m) => warnings.push(m) },
    )
    expect(plan.mode).toBe('process')
    expect(warnings.join()).toMatch(/per-isolate heap caps/)
  })

  it.each([
    [{ app: 100 }, /engineHeapBudgetMb.app must be an integer of at least 256/],
    [{ task: 1.5 }, /engineHeapBudgetMb.task/],
    [{ cov: 1024 }, /no key "cov"/],
    [[1], /must be an object/],
  ])('rejects a bad engineHeapBudgetMb %j', (raw, re) => {
    expect(() => resolveHeapPlan({ engineHeapBudgetMb: raw }, { ...mem(8192), isolateCaps: true })).toThrow(
      EngineHeapConfigError,
    )
    expect(() => resolveHeapPlan({ engineHeapBudgetMb: raw }, { ...mem(8192), isolateCaps: true })).toThrow(re)
  })
})

describe('engineArgv with a heap plan', () => {
  const cov = require('../lib/coverage-headless.js')
  it('a single-cap plan keeps the node flag', () => {
    expect(
      cov.engineArgv({
        cfg: {},
        brsCli: '/e/brs-cli.js',
        plan: { mode: 'process', heapMb: 4096 },
        pkgPath: '/p/pkg.zip',
        deps: {},
      }),
    ).toEqual(['--max-old-space-size=4096', '/e/brs-cli.js', '/p/pkg.zip'])
  })
  it('a per-isolate plan drops the node flag (it would override every per-thread cap)', () => {
    expect(
      cov.engineArgv({
        cfg: {},
        brsCli: '/e/brs-cli.js',
        plan: { mode: 'isolates', appMb: 3072, coverageMb: 1024, taskMb: 1024 },
        pkgPath: '/p/pkg.zip',
        deps: {},
      }),
    ).toEqual(['/e/brs-cli.js', '/p/pkg.zip'])
  })
})

describe('defaultBudget (MB per isolate role)', () => {
  // [label, memory MB, coverage, app, coverage task, task]
  it.each([
    ['1 GB machine: 3/4 of memory at most, never below 512', 1024, true, 768, 768, 768],
    ['2 GB machine', 2048, true, 1536, 1536, 1536],
    ['4 GB machine: the app floor', 4096, true, 2048, 1536, 1536],
    ['7.9 GB runner with coverage: the floor', 8090, true, 2048, 1536, 1536],
    ['7.9 GB runner without the coverage task: what is left', 8090, false, 2483, 1536, 1536],
    ['12 GB machine: the ceiling', 12288, true, 4096, 1536, 1536],
    ['64 GB machine: the ceiling, not 8192', 65536, true, 4096, 1536, 1536],
  ])('%s', (_l, memMb, coverage, app, cov, task) => {
    expect(defaultBudget(memMb, coverage)).toEqual({ appMb: app, coverageMb: cov, taskMb: task })
  })

  it('usable memory is the container limit when lower than total memory', () => {
    const plan = resolveHeapPlan({}, { ...mem(65536, 8090), isolateCaps: true, coverage: true })
    expect(plan).toEqual({ mode: 'isolates', appMb: 2048, coverageMb: 1536, taskMb: 1536 })
  })
})

describe('engineHeapBudgetMb validation and warnings', () => {
  it('is not validated when engineHeapMb is set (it is ignored, with one warning)', () => {
    const warns = []
    const plan = resolveHeapPlan(
      { engineHeapMb: 4096, engineHeapBudgetMb: { app: 100 } },
      { ...mem(16384), isolateCaps: true, warn: (m) => warns.push(m) },
    )
    expect(plan).toEqual({ mode: 'process', heapMb: 4096 })
    expect(warns).toHaveLength(1)
  })
  it('a bad budget still exits 2 when it will be used', () => {
    expect(() => resolveHeapPlan({ engineHeapBudgetMb: { app: 100 } }, { ...mem(16384), isolateCaps: true })).toThrow(
      EngineHeapConfigError,
    )
  })
  it('warns when a budget value is above the machine memory', () => {
    const warns = []
    const plan = resolveHeapPlan(
      { engineHeapBudgetMb: { app: 9000 } },
      { ...mem(8192), isolateCaps: true, warn: (m) => warns.push(m) },
    )
    expect(plan.appMb).toBe(9000)
    expect(warns).toEqual([expect.stringContaining('engineHeapBudgetMb.app 9000 MB is above')])
  })
})

describe('childEnv (NODE_OPTIONS must not override the per-isolate caps)', () => {
  const plan = { mode: 'isolates', appMb: 2048, coverageMb: 1536, taskMb: 1536 }
  it('strips --max-old-space-size and keeps other options, warning once', () => {
    resetNodeOptionsWarning()
    const warns = []
    const w = (m) => warns.push(m)
    const base = { NODE_OPTIONS: '--max-old-space-size=6000 --enable-source-maps', KEEP: '1' }
    const env = childEnv(plan, base, w)
    expect(env.NODE_OPTIONS).toBe('--enable-source-maps')
    expect(env.KEEP).toBe('1')
    expect(env.BRS_APP_HEAP_MB).toBe('2048')
    childEnv(plan, base, w)
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('6000')
    expect(base.NODE_OPTIONS).toContain('6000') // the caller's object is not touched
  })
  it('strips the underscore and space variants, and removes an emptied NODE_OPTIONS', () => {
    resetNodeOptionsWarning()
    expect('NODE_OPTIONS' in childEnv(plan, { NODE_OPTIONS: '--max_old_space_size=6000' }, () => {})).toBe(false)
    expect(childEnv(plan, { NODE_OPTIONS: '--a --max-old-space-size 6000 --b' }, () => {}).NODE_OPTIONS).toBe('--a --b')
  })
  it('does not warn when the value equals the app cap or nothing was present', () => {
    resetNodeOptionsWarning()
    const warns = []
    childEnv(plan, { NODE_OPTIONS: '--max-old-space-size=2048' }, (m) => warns.push(m))
    childEnv(plan, { NODE_OPTIONS: '--enable-source-maps' }, (m) => warns.push(m))
    childEnv(plan, {}, (m) => warns.push(m))
    expect(warns).toEqual([])
  })
  it('leaves NODE_OPTIONS alone in process mode (the argv flag wins there)', () => {
    const env = childEnv({ mode: 'process', heapMb: 4096 }, { NODE_OPTIONS: '--max-old-space-size=6000' }, () => {})
    expect(env.NODE_OPTIONS).toBe('--max-old-space-size=6000')
  })
})
