import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const device = require('../lib/device.js')
const { loadConfig } = require('../lib/config.js')

// The dev password goes to the Rooibos child through its environment, never its argument vector.
const PW = 'fake-pw-123'
let dir, cfg
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-pw-'))
  cfg = loadConfig(dir, null)
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

// Records the spawn call. pid stays undefined so nothing can signal a real process group.
function recorder(calls) {
  return (cmd, args, o) => {
    calls.push({ cmd, args, env: o && o.env })
    const c = new EventEmitter()
    c.stdout = new EventEmitter()
    c.stderr = new EventEmitter()
    c.kill = () => {}
    setTimeout(() => {
      c.stdout.emit('data', Buffer.from('[Rooibos Result]\n'))
      c.emit('close', 0)
    }, 5)
    return c
  }
}
function expectNoPasswordInArgs(call) {
  expect(call.args.join('\n')).not.toContain(PW)
  expect(call.args.some((a) => a.startsWith('--password'))).toBe(false)
  expect(call.env.ROKU_PASSWORD).toBe(PW)
  expect(call.args.some((a) => a.startsWith('--host=127.0.0.1'))).toBe(true)
}

describe('device password via environment', () => {
  it('streaming device lane', async () => {
    const calls = []
    await device.run(
      cfg,
      { host: '127.0.0.1', password: PW },
      {
        engineFor: () => ({ kind: 'rooibos', version: '5.17.0', stamp: null }),
        acquireForLane: async () => ({ lease: { addChild: () => {}, release: () => {} } }),
        homeBeforeDeploy: async () => null,
        spawn: recorder(calls),
      },
    )
    expect(calls).toHaveLength(1)
    expectNoPasswordInArgs(calls[0])
  })

  it('buildAndRun (cross-check device phase)', async () => {
    const calls = []
    await device.buildAndRun(cfg, { host: '127.0.0.1', password: PW }, { spawn: recorder(calls) })
    expect(calls).toHaveLength(1)
    expectNoPasswordInArgs(calls[0])
  })
})
