import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import e2e from '../lib/e2e/run.js'
import { loadConfig } from '../lib/config.js'

// One host that throws must not drop the other hosts: every host still gets a result, a summary and JUnit records.
let dir, cfg, flow, out
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-e2e-iso-'))
  cfg = loadConfig(dir, null)
  flow = path.join(dir, 'bad.e2e.yaml')
  fs.writeFileSync(flow, 'steps: [')
  out = []
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => {
    out.push(String(s))
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

const createDevice = ({ host }) => {
  if (host === 'h2') throw new Error('boom on h2')
  return { deviceInfo: async () => ({ model: 'Stub', developerEnabled: true }) }
}
const acquireForLane = async () => ({ lease: { release() {} } })

describe('host isolation', () => {
  it('a rejecting host yields a failed result; summary and JUnit cover all hosts', async () => {
    const junit = path.join(dir, 'out.xml')
    const code = await e2e.run(
      cfg,
      { e2eAction: 'run', flows: [flow, flow, flow], host: 'h1,h2,h3', screenshotsMode: 'off', junit },
      { createDevice, acquireForLane },
    )
    expect(code).toBe(1)
    const text = out.join('')
    expect(text).toContain('━━ h1 ━━')
    expect(text).toContain('━━ h2 ━━')
    expect(text).toContain('━━ h3 ━━')
    expect(text).toContain('[h2] host run failed: boom on h2')
    expect(text).toContain('3 device(s)')
    const xml = fs.readFileSync(junit, 'utf8')
    expect((xml.match(/<testcase /g) || []).length).toBe(3)
    expect(xml).toContain('boom on h2')
  })

  it('keeps the lease exit code from another host over the lane exit 1', async () => {
    const lane = async ({ host }) => (host === 'h3' ? { code: 75 } : { lease: { release() {} } })
    const code = await e2e.run(
      cfg,
      { e2eAction: 'run', flows: [flow, flow, flow], host: 'h1,h2,h3', screenshotsMode: 'off' },
      { createDevice, acquireForLane: lane },
    )
    expect(code).toBe(75)
  })

  it('reset: a rejecting host becomes dead and the others still return', async () => {
    const resetAndProbe = async () => ({ ok: true })
    const lane = async ({ host }) => {
      if (host === 'h2') throw new Error('lease crash')
      return { lease: { release() {} } }
    }
    const code = await e2e.run(
      cfg,
      { e2eAction: 'run', flows: [flow, flow], host: 'h1:pw,h2:pw,h3:pw', screenshotsMode: 'off', resetDevice: true },
      {
        createDevice: () => ({ deviceInfo: async () => ({ developerEnabled: true }) }),
        acquireForLane: lane,
        resetAndProbe,
      },
    )
    const text = out.join('')
    expect(text).toContain('device h2 marked dead')
    expect(text).toContain('lease crash')
    expect(text).toContain('2 device(s)')
    expect(code).toBe(1)
  })
})
