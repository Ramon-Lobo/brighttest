import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import e2e from '../lib/e2e/run.js'
import { loadConfig } from '../lib/config.js'

// Under `net capture -- <command>` the child sees BRIGHTTEST_NET_CAPTURE; the wrapped run must not start a hub.
let marker, dir, cfg, plain, quiet, netFlow, stateFlow
beforeEach(() => {
  marker = undefined
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-e2e-guard-'))
  cfg = loadConfig(dir, null)
  plain = path.join(dir, 'plain.e2e.yaml')
  fs.writeFileSync(plain, 'steps: [')
  quiet = path.join(dir, 'quiet.e2e.yaml')
  fs.writeFileSync(quiet, 'steps:\n  - wait: 0.01\n')
  netFlow = path.join(dir, 'net.e2e.yaml')
  fs.writeFileSync(netFlow, 'config:\n  net: {}\nsteps:\n  - clearHttp: {}\n')
  stateFlow = path.join(dir, 'state.e2e.yaml')
  fs.writeFileSync(stateFlow, 'steps:\n  - waitForAgent: { timeout: 0.1 }\n')
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

const createDevice = () => ({ deviceInfo: async () => ({ model: 'Stub', developerEnabled: true }) })
const acquireForLane = async () => ({ lease: { release: () => {} } })
const go = async (flows, startLanHub, opts = {}) => {
  return e2e.run(
    cfg,
    { e2eAction: 'run', flows, host: '10.0.0.1', cwd: dir, screenshots: path.join(dir, 'shots'), ...opts },
    { createDevice, acquireForLane, startLanHub, env: { BRIGHTTEST_NET_CAPTURE: marker } },
  )
}
const out = () => process.stdout.write.mock.calls.map((a) => String(a[0])).join('')

describe('e2e run under net capture', () => {
  it('starts no hub when the marker is set, even with lanHub', async () => {
    marker = '1'
    const startLanHub = vi.fn()
    await go([plain], startLanHub, { lanHub: true })
    expect(startLanHub).not.toHaveBeenCalled()
  })
  it('still starts the hub without the marker', async () => {
    const startLanHub = vi.fn(async () => ({ stop: async () => {} }))
    await go([plain], startLanHub, { lanHub: true })
    expect(startLanHub).toHaveBeenCalledTimes(1)
  })
  it('fails a net flow up front naming the capture, and never reaches the hub', async () => {
    marker = '1'
    const startLanHub = vi.fn()
    const code = await go([netFlow], startLanHub)
    expect(code).toBe(1)
    expect(startLanHub).not.toHaveBeenCalled()
    expect(out()).not.toMatch(/already in use/)
    expect(out()).toMatch(/instrument hub, which the outer `net capture` owns/)
  })
  it('fails a state flow up front, and runs the flows that need no hub', async () => {
    marker = '1'
    const startLanHub = vi.fn()
    const code = await go([stateFlow, quiet], startLanHub)
    expect(code).toBe(1)
    const text = out()
    expect(text.match(/instrument hub, which the outer/g)).toHaveLength(1)
    expect(text).toMatch(/quiet\.e2e\.yaml/) // only the state flow, not the plain one
  })
  it('does not fail net flows up front without the marker', async () => {
    const startLanHub = vi.fn(async () => ({ stop: async () => {} }))
    await go([netFlow], startLanHub)
    expect(out()).not.toMatch(/outer `net capture` owns/)
    expect(startLanHub).toHaveBeenCalled()
  })
})
