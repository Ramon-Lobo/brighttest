import { describe, it, expect, afterEach, vi } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const e2e = require('../lib/e2e/run.js')
const sg = require('../lib/e2e/sgnodes.js')

const device = {
  keypress: async () => {},
  keypressSeq: async () => {},
  holdKey: async () => {},
  text: async () => {},
}
const ctx = { device, stepTimeoutMs: 1000 }
afterEach(() => vi.restoreAllMocks())

function spyReads() {
  return vi.spyOn(sg, 'fetchTree').mockResolvedValue({ roots: [] })
}

describe('settle read before an id assertion', () => {
  const actions = [
    { op: 'press', key: 'Down', count: 1 },
    { op: 'back' },
    { op: 'text', value: 'abc' },
    { op: 'holdKey', key: 'Down', ms: 10 },
  ]

  it.each(actions)('is skipped after $op when the next step asserts an id', async (step) => {
    const spy = spyReads()
    for (const op of ['assertVisible', 'waitFor', 'assertGone', 'assertFocused', 'assertText', 'assertField']) {
      await e2e.execStep(step, ctx, { op, selector: { id: 'tile' } })
    }
    expect(spy).toHaveBeenCalledTimes(0)
  })

  it.each(actions)('still runs after $op for any other next step', async (step) => {
    const spy = spyReads()
    await e2e.execStep(step, ctx, undefined)
    await e2e.execStep(step, ctx, { op: 'press', key: 'Down', count: 1 })
    await e2e.execStep(step, ctx, { op: 'assertVisible', selector: { text: 'Play' } })
    await e2e.execStep(step, ctx, { op: 'assertLog', value: 'x' })
    expect(spy).toHaveBeenCalledTimes(4)
  })

  it('keeps the best-effort behaviour when the settle read times out', async () => {
    const spy = vi.spyOn(sg, 'fetchTree').mockRejectedValue(new Error('timeout'))
    await expect(e2e.execStep({ op: 'back' }, ctx, { op: 'press', key: 'Up', count: 1 })).resolves.toEqual({
      detail: 'Back',
    })
    expect(spy).toHaveBeenCalledTimes(1)
  })
})
