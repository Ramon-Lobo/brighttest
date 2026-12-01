import { describe, it, expect } from 'vitest'
import { createRunTrace, createStepCache, summarize, STEP_CACHE_CAP } from '../lib/studio/web/src/lib/runsteps.js'

const N = 50
const fakeApi = () => {
  const calls = { detail: [], step: [] }
  return {
    calls,
    runDetail: async (id) => {
      calls.detail.push(id)
      return {
        id,
        flow: 'f',
        steps: Array.from({ length: N }, (_, i) => ({
          index: i,
          op: 'press',
          status: 'pass',
          nodes: [{ path: 'x' }],
          appState: { present: true },
        })),
      }
    },
    runStep: async (id, n) => {
      calls.step.push([id, n])
      return { index: n, nodes: [{ path: 'n' + n }], appState: null }
    },
  }
}

describe('run trace loading', () => {
  it('opening a 50-step run issues one summary fetch and no step fetches, with no nodes held', async () => {
    const api = fakeApi()
    const run = await createRunTrace(api).open(7)
    expect(api.calls.detail).toEqual([7])
    expect(api.calls.step).toEqual([])
    expect(run.steps).toHaveLength(N)
    expect(run.steps.every((s) => !('nodes' in s) && !('appState' in s))).toBe(true)
  })

  it('fetches each viewed step once and serves repeats from the cache', async () => {
    const api = fakeApi()
    const t = createRunTrace(api)
    await t.open(7)
    await t.step(3)
    await t.step(4)
    await t.step(3)
    await t.step(4)
    expect(api.calls.step).toEqual([
      [7, 3],
      [7, 4],
    ])
  })

  it('never holds more than the cap and drops the oldest first', async () => {
    const api = fakeApi()
    const t = createRunTrace(api)
    await t.open(7)
    for (let i = 0; i < STEP_CACHE_CAP + 3; i++) await t.step(i)
    expect(t.cache.size).toBe(STEP_CACHE_CAP)
    expect(t.cache.keys()).toEqual(Array.from({ length: STEP_CACHE_CAP }, (_, k) => k + 3))
    await t.step(0) // evicted, so fetched again
    expect(api.calls.step.filter(([, n]) => n === 0)).toHaveLength(2)
  })

  it('opening another run clears the cache; a failed step is not cached', async () => {
    const api = fakeApi()
    const t = createRunTrace(api)
    await t.open(1)
    await t.step(0)
    await t.open(2)
    expect(t.cache.size).toBe(0)
    const bad = createRunTrace({ ...api, runStep: async () => null })
    await bad.open(1)
    expect(await bad.step(0)).toBe(null)
    expect(bad.cache.size).toBe(0)
  })

  it('cache helpers: summarize drops nodes and appState; set refreshes an existing key', () => {
    expect(summarize({ index: 1, nodes: [], appState: {}, op: 'x' })).toEqual({ index: 1, op: 'x' })
    const c = createStepCache(2)
    c.set('a', 1)
    c.set('b', 2)
    c.set('a', 3)
    c.set('c', 4)
    expect(c.keys()).toEqual(['a', 'c'])
  })
})
