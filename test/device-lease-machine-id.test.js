import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import lease from '../lib/device-lease.js'

const { acquire, createStore } = lease
const KEY = '10.9.9.7'
let dir
const seams = (extra = {}) => ({
  dir,
  env: {},
  timers: false,
  identity: { worktree: '/tmp/wt', branch: 'b' },
  isAlive: () => true,
  random: () => 0.5,
  ...extra,
})

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-mid-'))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('stable machine id for lease liveness', () => {
  it('is the same across two process starts on one host, even with a different pid and hostname', async () => {
    const a = await acquire({ key: KEY, pid: 1111, waitMs: 0, exitOnLost: false, hostname: 'host-a', ...seams() })
    const first = createStore(seams({ hostname: 'host-a' })).readMachineId()
    await a.release()
    const b = await acquire({ key: KEY, pid: 2222, waitMs: 0, exitOnLost: false, hostname: 'host-renamed', ...seams() })
    const second = createStore(seams({ hostname: 'host-renamed' })).readMachineId()
    expect(first).toMatch(/^[0-9a-f]{32}$/)
    expect(second).toBe(first)
    await b.release()
  })

  it('records the machine id and treats a renamed host as the same machine', async () => {
    const a = await acquire({ key: KEY, pid: 1111, waitMs: 0, exitOnLost: false, hostname: 'host-a', ...seams() })
    const store = createStore(seams({ hostname: 'host-renamed' }))
    const rec = store.readHolder(KEY)
    expect(rec.lease.holder.machineId).toBe(store.readMachineId())
    expect(store.isForeign(rec.lease.holder)).toBe(false)
    await a.release()
  })

  it('a record from another machine id is foreign even with the same hostname', () => {
    const store = createStore(seams({ hostname: 'h', machineId: 'a'.repeat(32) }))
    expect(store.isForeign({ hostname: 'h', machineId: 'b'.repeat(32) })).toBe(true)
  })

  it('keeps an old record without a machine id readable, falling back to hostname', async () => {
    const store = createStore(seams({ hostname: 'host-a' }))
    expect(store.ensureMachineId()).toMatch(/^[0-9a-f]{32}$/)
    expect(store.isForeign({ hostname: 'host-a' })).toBe(false)
    expect(store.isForeign({ hostname: 'other' })).toBe(true)
    expect(store.isForeign({})).toBe(false)
  })
})
