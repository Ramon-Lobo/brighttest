import { describe, it, expect } from 'vitest'
import { execStep } from '../lib/e2e/run.js'
import { parseFlow } from '../lib/e2e/flow.js'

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
