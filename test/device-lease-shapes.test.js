import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import lease from '../lib/device-lease.js'

const { acquire } = lease
const METHODS = ['release', 'note', 'addChild', 'killChildren', 'spawn', 'assertHeld', 'heartbeat']

let dir
const seams = (extra = {}) => ({
  dir,
  env: {},
  timers: false,
  identity: { worktree: '/tmp/wt', branch: 'main' },
  hostname: 'this-host',
  isAlive: () => true,
  pidStart: () => null,
  random: () => 0.5,
  waitMs: 0,
  ...extra,
})

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-shape-'))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function expectInterface(l) {
  expect(typeof l.leaseId).toBe('string')
  expect(typeof l.key).toBe('string')
  expect(typeof l.reentrant).toBe('boolean')
  expect('lost' in l).toBe(true)
  for (const m of METHODS) expect(typeof l[m], m).toBe('function')
}

describe('lease shapes share one interface', () => {
  it('held, session, re-entrant and paired leases all expose it', async () => {
    const held = await acquire({ key: '10.0.0.1', ...seams({ exitOnLost: false }) })
    expectInterface(held)
    held.release()

    const session = await acquire({ key: '10.0.0.2', mode: 'session', pid: 2001, ...seams() })
    expectInterface(session)
    const nested = await acquire({ key: '10.0.0.2', token: session.leaseId, ...seams() })
    expect(nested.reentrant).toBe(true)
    expectInterface(nested)
    session.release()

    const pair = await acquire({
      host: '10.0.0.3',
      deviceId: 'serial-1',
      lookup: async () => ({ address: '10.0.0.3' }),
      ...seams({ exitOnLost: false }),
    })
    expect(pair.keys).toHaveLength(2)
    expectInterface(pair)
    pair.release()
  })

  it('does not export the process registry sets', () => {
    expect(lease._held).toBeUndefined()
    expect(lease._waiters).toBeUndefined()
  })
})
