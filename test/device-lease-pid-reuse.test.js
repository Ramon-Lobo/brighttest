import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import lease from '../lib/device-lease.js'

const { acquire, createStore, forceRelease } = lease
const KEY = '10.9.9.8'
let dir
const seams = (extra = {}) => ({
  dir,
  env: {},
  timers: false,
  identity: { worktree: '/tmp/wt', branch: 'b' },
  hostname: 'fake-host',
  isAlive: () => true,
  random: () => 0.5,
  ...extra,
})

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-reuse-'))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

async function holdAs(pidStart, extra = {}) {
  const l = await acquire({
    key: KEY,
    pid: 4242,
    pidStartValue: pidStart,
    waitMs: 0,
    exitOnLost: false,
    ...seams(),
    ...extra,
  })
  return l
}

describe('forceRelease signals only a process whose start time matches', () => {
  it('sends no signal when the live start time differs from the record', async () => {
    await holdAs('Mon Jan  1 00:00:00 2024')
    const sig = vi.fn(),
      kids = vi.fn()
    const r = forceRelease({
      ...seams({ pidStart: () => 'Tue Feb  2 00:00:00 2025' }),
      key: KEY,
      reason: 'test',
      kill: true,
      killGroup: sig,
      killChildren: kids,
    })
    expect(sig).not.toHaveBeenCalled()
    expect(kids).toHaveBeenCalledWith([], 2000)
    expect(r.released).toBe(true)
    expect(r.notes.join(' ')).toMatch(/holder pid 4242 not signalled/)
  })

  it('does not signal recorded children of a mismatched holder', async () => {
    const l = await holdAs('S1', { pidStart: () => 'S1' })
    l.addChild(7001)
    const kids = vi.fn()
    forceRelease({
      ...seams({ pidStart: () => 'other' }),
      key: KEY,
      reason: 'test',
      kill: true,
      killGroup: vi.fn(),
      killChildren: kids,
    })
    expect(kids).toHaveBeenCalledWith([], 2000)
  })

  it('still kills when the start time matches (positive control)', async () => {
    const l = await holdAs('S1', { pidStart: () => 'S1' })
    l.addChild(7001)
    const sig = vi.fn(),
      kids = vi.fn()
    const r = forceRelease({
      ...seams({ pidStart: () => 'S1' }),
      key: KEY,
      reason: 'test',
      kill: true,
      killGroup: sig,
      killChildren: kids,
    })
    expect(sig).toHaveBeenCalledWith(4242, 'SIGTERM')
    expect(kids).toHaveBeenCalledWith([7001], 2000)
    expect(r.notes).toBeUndefined()
  })

  it('sends no signal when the record has no start time to compare', async () => {
    await holdAs(null)
    const sig = vi.fn()
    forceRelease({
      ...seams({ pidStart: () => 'S1' }),
      key: KEY,
      reason: 'test',
      kill: true,
      killGroup: sig,
      killChildren: vi.fn(),
    })
    expect(sig).not.toHaveBeenCalled()
  })
})

describe('child PIDs leave the record when they exit', () => {
  const rec = () => JSON.parse(fs.readFileSync(path.join(dir, KEY, 'holder.json'), 'utf8')).holder

  it('removeChild drops the pid and its start time', async () => {
    const l = await holdAs('S1', { pidStart: (p) => `start-${p}` })
    l.addChild(7001)
    l.addChild(7002)
    expect(rec().childPids).toEqual([7001, 7002])
    l.removeChild(7001)
    expect(rec().childPids).toEqual([7002])
    expect(rec().childStarts).toEqual({ 7002: 'start-7002' })
  })

  it('a spawned child that exits is removed from the record', async () => {
    const l = await holdAs(null, { isAlive: () => true })
    const child = l.spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' })
    expect(rec().childPids).toContain(child.pid)
    await new Promise((res) => child.once('exit', res))
    await new Promise((res) => setImmediate(res))
    expect(rec().childPids).not.toContain(child.pid)
  })

  it('a dead child registered without an exit hook is pruned on the next write', async () => {
    let live = true
    const l = await holdAs('S1', { isAlive: (p) => (p === 7001 ? live : true) })
    l.addChild(7001)
    expect(rec().childPids).toEqual([7001])
    live = false
    l.heartbeat()
    expect(rec().childPids).toEqual([])
  })
})
