import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execStep, makeCtx } from '../lib/e2e/run.js'
import { RouteFacts } from '../lib/e2e/route-facts.js'
import { createRequire } from 'module'
import { parseFlow } from '../lib/e2e/flow.js'

// run.js reaches navigate.js through require(); take the same cached module so the spy sees its calls.
const nav = createRequire(import.meta.url)('../lib/e2e/navigate.js')

describe('step dispatch tables', () => {
  it('execStep rejects an unknown op and inherited property names', async () => {
    await expect(execStep({ op: 'nope' }, {})).rejects.toThrow('unsupported step op: nope')
    await expect(execStep({ op: 'constructor' }, {})).rejects.toThrow('unsupported step op: constructor')
  })

  it('execStep runs a handler picked by op', async () => {
    const r = await execStep({ op: 'requires', requires: {} }, { deviceInfo: {} })
    expect(r).toEqual({ detail: 'requirements met' })
    expect(await execStep({ op: 'screenshot', name: 'home.png' }, {})).toEqual({ detail: 'home.png' })
  })

  it('parseFlow rejects keys that only exist on Object.prototype', () => {
    expect(() => parseFlow('steps:\n  - constructor: x\n')).toThrow(/unknown step "constructor"/)
  })
})

describe('run-wide focus facts on the step context', () => {
  afterEach(() => vi.restoreAllMocks())
  const flow = { config: {}, steps: [] }
  const focusStep = { op: 'focus', selector: { id: 'save' } }
  const spy = () => vi.spyOn(nav, 'focusTo').mockResolvedValue({ presses: 0, route: [], screen: null })

  it('makeCtx carries the partition and the unit id; without them focus gets no facts', async () => {
    const part = new RouteFacts().partition('192.0.2.1', 'dev')
    const focus = spy()
    await execStep(focusStep, makeCtx({ device: {}, cfg: {}, opts: {}, flow, routeFacts: part, unitId: 'one.yaml' }))
    expect(focus.mock.calls[0][2].facts).toEqual({ partition: part, unitId: 'one.yaml' })
    await execStep(focusStep, makeCtx({ device: {}, cfg: {}, opts: {}, flow }))
    expect(focus.mock.calls[1][2].facts).toBeUndefined()
  })

  it('a subflow shares the parent partition by reference', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-facts-'))
    try {
      fs.writeFileSync(path.join(dir, 'sub.yaml'), 'steps:\n  - focus: { id: save }\n')
      const part = new RouteFacts().partition('192.0.2.1', 'dev')
      const focus = spy()
      const ctx = makeCtx({
        device: {},
        cfg: {},
        opts: {},
        flow: { ...flow, file: path.join(dir, 'parent.yaml') },
        routeFacts: part,
        unitId: 'parent.yaml',
      })
      await execStep({ op: 'runFlow', file: 'sub.yaml' }, ctx)
      const seen = focus.mock.calls[0][2].facts
      expect(seen.partition).toBe(part)
      expect(seen.unitId).toBe('parent.yaml')
      // what the subflow records is visible to the parent afterwards
      seen.partition.record(seen.unitId, 'screen', '#a', 'Down', '#b')
      expect(ctx.routeFacts.lookup('parent.yaml', 'screen', '#a', 'Down')).toMatchObject({ to: '#b', rank: 'observed' })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
