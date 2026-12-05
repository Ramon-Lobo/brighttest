import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import e2e from '../lib/e2e/run.js'
import { loadConfig } from '../lib/config.js'

// An unwritable --junit path is a typed failure (exit 1), never a throw, and the lease is still released.
const require = createRequire(import.meta.url)
const sg = require('../lib/e2e/sgnodes.js')

function makeColumn() {
  const state = { focus: 'a' }
  return {
    deviceInfo: async () => ({ model: 'Stub', firmware: '1', developerEnabled: true }),
    async keypress() {
      return 200
    },
    async ecpGet() {
      return {
        status: 200,
        text: `<sgnodes><All_Nodes node-count="2"><Default name="" /><Scene name="root" bounds="{0, 0, 1920, 1080}"><Button name="${state.focus}" bounds="{100, 100, 200, 60}" focused="true" /></Scene></All_Nodes><status>OK</status></sgnodes>`,
      }
    },
  }
}

let dir, cfg, flow, err, release
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-e2e-junit-fail-'))
  cfg = loadConfig(dir, null)
  flow = path.join(dir, 'f.e2e.yaml')
  fs.writeFileSync(flow, 'steps:\n  - focus: { id: a }\n')
  err = []
  release = vi.fn()
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  vi.spyOn(process.stderr, 'write').mockImplementation((s) => (err.push(String(s)), true))
  const settle = sg.waitForSettle
  vi.spyOn(sg, 'waitForSettle').mockImplementation((device, o) =>
    settle(device, { ...o, intervalMs: 0, timeoutMs: 200 }),
  )
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

const runIt = (junit) =>
  e2e.run(
    cfg,
    { e2eAction: 'run', flows: [flow], host: 'h1', screenshotsMode: 'off', logs: false, junit },
    { createDevice: makeColumn, acquireForLane: async () => ({ lease: { release } }) },
  )

describe('e2e run with an unwritable --junit path', () => {
  it('prints one typed line, exits 1 and releases the lease', async () => {
    const blocker = path.join(dir, 'plain-file')
    fs.writeFileSync(blocker, 'not a folder')
    const target = path.join(blocker, 'out.xml')
    expect(await runIt(target)).toBe(1)
    const lines = err
      .join('')
      .split('\n')
      .filter((l) => l.includes('could not write --junit'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(`[brighttest e2e] could not write --junit ${target}: `)
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('a writable path is unchanged: exit 0, file written, lease released', async () => {
    const target = path.join(dir, 'sub', 'out.xml')
    expect(await runIt(target)).toBe(0)
    expect(fs.existsSync(target)).toBe(true)
    expect(release).toHaveBeenCalledTimes(1)
  })
})
