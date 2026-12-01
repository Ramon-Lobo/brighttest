import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const e2e = require('../lib/e2e/run.js')
const { parseFlow } = require('../lib/e2e/flow.js')
const ss = require('../lib/e2e/state-steps.js')

// A step with `timeout:` is one budget. Every device request inside it carries min(remaining, its own
// timeout), and a probe still in flight when the budget is spent is cut off. Time is a fake clock; the
// assertions count the timeouts each request received and compare them with the remaining budget.
const BUDGET_MS = 10000

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

// A device whose render thread never answers: every request hangs until its own client timeout aborts it.
function hungDevice() {
  const calls = []
  return {
    calls,
    ecpGet(path, timeoutMs = 6000) {
      calls.push({ path, timeoutMs, at: Date.now() })
      return new Promise((_, reject) => {
        setTimeout(() => {
          const e = new Error('The operation was aborted due to timeout')
          e.name = 'TimeoutError'
          reject(e)
        }, timeoutMs)
      })
    },
    async mediaPlayer() {
      return new Promise(() => {})
    },
  }
}

const stepOf = (yaml) => parseFlow(`appId: dev\nsteps:\n  - ${yaml}\n`).steps[0]

// Run one step to completion on the fake clock. Returns { error, elapsed } where elapsed is fake time.
async function runStep(step, ctx) {
  const start = Date.now()
  let error = null
  const p = e2e.execStep(step, ctx).catch((e) => {
    error = e
  })
  await vi.advanceTimersByTimeAsync(BUDGET_MS * 3)
  await p
  return { error, start }
}

function expectWithinBudget(calls, start) {
  expect(calls.length).toBeGreaterThan(0)
  for (const c of calls) {
    const remaining = start + BUDGET_MS - c.at
    expect(c.timeoutMs).toBeLessThanOrEqual(remaining)
    expect(c.timeoutMs).toBeGreaterThan(0)
  }
  // no request is sent once the budget is spent
  expect(calls.every((c) => c.at < start + BUDGET_MS)).toBe(true)
}

describe('step budget', () => {
  it('waitFor with timeout: 10 on a hung render thread: every request fits the remaining budget', async () => {
    const device = hungDevice()
    const { error, start } = await runStep(stepOf('waitFor: { id: hero, timeout: 10 }'), {
      device,
      stepTimeoutMs: 60000,
      opts: {},
      flow: {},
    })
    expect(error && error.message).toMatch(/not visible within 10s/)
    expectWithinBudget(device.calls, start)
    expect(device.calls.some((c) => c.timeoutMs < 6000)).toBe(true) // a later request was shortened
  })

  it('the step fails at its budget even when the flow default is much longer', async () => {
    const device = hungDevice()
    const step = stepOf('waitFor: { id: hero, timeout: 10 }')
    let settled = false
    const p = e2e
      .execStep(step, { device, stepTimeoutMs: 300000, opts: {}, flow: {} })
      .catch(() => {})
      .then(() => {
        settled = true
      })
    await vi.advanceTimersByTimeAsync(BUDGET_MS - 1)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(2000)
    await p
    expect(settled).toBe(true)
  })

  it('a probe that never answers is cut off at the deadline (no client timeout involved)', async () => {
    const device = { ecpGet: () => new Promise(() => {}), calls: [] }
    const { error } = await runStep(stepOf('waitFor: { id: hero, timeout: 10 }'), {
      device,
      stepTimeoutMs: 60000,
      opts: {},
      flow: {},
    })
    expect(error && error.message).toMatch(/not visible within 10s/)
  })

  it('assertMedia with timeout: 10 gives up on a hung media-player read', async () => {
    const device = hungDevice()
    const { error } = await runStep(stepOf('assertMedia: { state: play, timeout: 10 }'), {
      device,
      stepTimeoutMs: 60000,
      opts: {},
      flow: {},
    })
    expect(error && error.message).toMatch(/did not reach state "play" within 10s/)
  })

  it('assertState on the app layers honours timeout: and bounds each request', async () => {
    for (const yaml of [
      'assertState: { layer: global, path: a.b, equals: x, timeout: 10 }',
      'assertState: { path: a.b, equals: x, timeout: 10 }',
    ]) {
      const device = hungDevice()
      const { error, start } = await runStep(stepOf(yaml), { device, stepTimeoutMs: 60000, opts: {}, flow: {} })
      expect(error && error.message).toMatch(/assertState/)
      expectWithinBudget(device.calls, start)
    }
  })

  it('assertState on a node layer honours timeout: with an unanswered hub command', async () => {
    const hub = {
      hellos: 1,
      stateOps: {
        prepare: ({ op, args, ack }) => ({ op, args, ack }),
        get: () => ({ status: 'pending', phase: 'queued' }),
      },
      push: () => ({ id: 'c1' }),
    }
    const ctx = {
      state: { hub, helloBase: 0, snapshots: new Set(), scope: 's', ack: 'applied' },
      stepTimeoutMs: 60000,
      cfg: {},
      opts: {},
      flow: {},
    }
    const step = stepOf('assertState: { layer: node, node: { id: hero }, path: text, equals: x, timeout: 10 }')
    let error = null
    const p = ss.assertNode(step, ctx).catch((e) => {
      error = e
    })
    await vi.advanceTimersByTimeAsync(BUDGET_MS - 1000)
    expect(error).toBe(null) // still inside the budget
    await vi.advanceTimersByTimeAsync(BUDGET_MS)
    await p
    expect(error).toMatchObject({ code: 'STATE_ACK_TIMEOUT' })
    expect(error.message).toMatch(/within 10s/)
  })

  it('without timeout: the flow default is the budget', async () => {
    const device = hungDevice()
    const start = Date.now()
    const p = e2e
      .execStep(stepOf('waitFor: { id: hero }'), { device, stepTimeoutMs: 4000, opts: {}, flow: {} })
      .catch((e) => e)
    await vi.advanceTimersByTimeAsync(20000)
    const err = await p
    expect(err.message).toMatch(/not visible within 4s/)
    for (const c of device.calls) expect(c.timeoutMs).toBeLessThanOrEqual(start + 4000 - c.at)
  })
})

describe('pollUntil', () => {
  it('hands the remaining budget to each probe and stops once it is spent', async () => {
    const seen = []
    const p = e2e.pollUntil(
      async (left) => {
        seen.push(left)
        return null
      },
      { timeoutMs: 1000, intervalMs: 250 },
    )
    await vi.advanceTimersByTimeAsync(5000)
    expect(await p).toBe(null)
    expect(seen[0]).toBeLessThanOrEqual(1000)
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeLessThan(seen[i - 1])
    expect(seen.length).toBeLessThanOrEqual(5)
  })
})
