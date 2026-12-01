import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { Session } = require('../lib/mcp/server')
const { TOOLS } = require('../lib/mcp/tools')

const MODULES = ['device-tools', 'net-tools', 'builds-tools', 'state-tools', 'perf-tools']

describe('mcp tool modules', () => {
  const session = new Session({ cwd: process.cwd(), env: {} })

  it('declares in NEEDS only members the session coordinator has', () => {
    for (const m of MODULES) {
      const { NEEDS } = require(`../lib/mcp/${m}`)
      expect(Array.isArray(NEEDS), m).toBe(true)
      for (const member of NEEDS) expect(member in session, `${m} needs ${member}`).toBe(true)
    }
  })

  it('keeps no tool implementation on the Session prototype', () => {
    const own = Object.getOwnPropertyNames(Session.prototype)
    for (const gone of [
      'press',
      'runFlow',
      'netRequests',
      'netMock',
      'appState',
      'appStateGet',
      'perfSummary',
      'listDevices',
    ])
      expect(own).not.toContain(gone)
  })

  it('takes handlers as (ctx, args, call) and budgets from the tool definition', () => {
    for (const t of TOOLS) expect(t.handler.length, t.name).toBeLessThanOrEqual(3)
    const budget = (name) => {
      const t = TOOLS.find((x) => x.name === name)
      return t.timeoutMs ? t.timeoutMs(session.limits) : session.limits.toolTimeoutMs
    }
    expect(budget('press')).toBe(30000)
    expect(budget('run_flow')).toBe(120000)
    expect(budget('app_state_set')).toBe(45000)
    expect(budget('app_state_snapshot')).toBe(45000)
  })
})
