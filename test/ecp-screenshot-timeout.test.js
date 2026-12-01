import { describe, it, expect, vi, afterEach } from 'vitest'
import { createQueue, MAX_JOB_MS } from '../lib/e2e/ecpq.js'
import { digestFetch, SCREENSHOT_FETCH_TIMEOUT_MS } from '../lib/e2e/ecp.js'

afterEach(() => {
  vi.useRealTimers()
})

const never = () => new Promise(() => {})

describe('queue per-job cap', () => {
  it('rejects a stalled job within the cap, retrying once (about two caps)', async () => {
    vi.useFakeTimers()
    const q = createQueue({ gaps: {}, retryDelayMs: 250 })
    let calls = 0
    const p = q.run('fake-host', 'screenshot', () => {
      calls++
      return never()
    })
    const assertion = expect(p).rejects.toMatchObject({ name: 'TimeoutError' })
    await vi.advanceTimersByTimeAsync(2 * MAX_JOB_MS + 250)
    await assertion
    expect(calls).toBe(2)
  })

  it('does not block the next queued job on the same host', async () => {
    vi.useFakeTimers()
    const q = createQueue({ gaps: {}, retryDelayMs: 0, maxJobMs: 1000 })
    const stalled = q.run('fake-host', 'other', never)
    const stalledAssert = expect(stalled).rejects.toMatchObject({ name: 'TimeoutError' })
    const next = q.run('fake-host', 'other', async () => ({ status: 200 }))
    await vi.advanceTimersByTimeAsync(3000)
    await stalledAssert
    await expect(next).resolves.toEqual({ status: 200 })
  })

  it('does not retry a deterministic screenshot-not-ok error', async () => {
    const q = createQueue({ gaps: {}, retryDelayMs: 0 })
    let calls = 0
    const err = Object.assign(new Error('screenshot not ok'), { code: 'SCREENSHOT_NOT_FOREGROUND' })
    await expect(
      q.run('fake-host', 'screenshot', async () => {
        calls++
        throw err
      }),
    ).rejects.toBe(err)
    expect(calls).toBe(1)
  })
})

describe('screenshot installer fetch timeout', () => {
  it('fails a stalled installer within the abort timeout, as a transient TimeoutError', async () => {
    vi.useFakeTimers()
    const fetchFn = (url, init) =>
      new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason))
      })
    const p = digestFetch('http://fake-host/pkgs/dev.jpg', '/pkgs/dev.jpg', {
      user: 'u',
      password: 'p',
      signal: AbortSignal.timeout(SCREENSHOT_FETCH_TIMEOUT_MS),
      fetchFn,
    })
    const assertion = expect(p).rejects.toMatchObject({ name: 'TimeoutError' })
    await vi.advanceTimersByTimeAsync(SCREENSHOT_FETCH_TIMEOUT_MS + 1)
    await assertion
    expect(SCREENSHOT_FETCH_TIMEOUT_MS).toBeLessThanOrEqual(10000)
  })
})
