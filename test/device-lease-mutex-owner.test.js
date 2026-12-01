import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import lease from '../lib/device-lease.js'

const { createStore } = lease
const KEY = '10.9.9.9'

let dir
const mk = (extra = {}) => createStore({ dir, env: {}, hostname: 'fake-host', timers: false, ...extra })
const mutex = () => path.join(dir, KEY, 'reclaim.lock')
const ownerId = () => JSON.parse(fs.readFileSync(path.join(mutex(), 'owner'), 'utf8')).id
const makeStale = (token) => {
  fs.mkdirSync(mutex(), { recursive: true })
  if (token) fs.writeFileSync(path.join(mutex(), 'owner'), JSON.stringify({ id: token, pid: 1, at: 0 }))
  const old = new Date(Date.now() - 120000)
  fs.utimesSync(mutex(), old, old)
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-mutex-'))
  fs.mkdirSync(path.join(dir, KEY))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('reclaim mutex owner token', () => {
  it('writes an owner token on acquire and removes the directory on release', () => {
    const s = mk()
    expect(s.tryMutex(KEY)).toBe(true)
    expect(ownerId()).toMatch(/^[0-9a-f]{16}$/)
    s.releaseMutex(KEY)
    expect(fs.existsSync(mutex())).toBe(false)
  })

  it('a release by a store that does not own the mutex leaves it alone', () => {
    const a = mk(),
      b = mk()
    expect(a.tryMutex(KEY)).toBe(true)
    const id = ownerId()
    b.releaseMutex(KEY)
    expect(ownerId()).toBe(id)
    expect(b.tryMutex(KEY)).toBe(false)
  })

  it('a release whose token was replaced does not delete the new owner', () => {
    const a = mk()
    expect(a.tryMutex(KEY)).toBe(true)
    fs.writeFileSync(path.join(mutex(), 'owner'), JSON.stringify({ id: 'someone-else', pid: 2, at: 1 }))
    a.releaseMutex(KEY)
    expect(ownerId()).toBe('someone-else')
    expect(fs.readdirSync(path.join(dir, KEY)).filter((n) => n.startsWith('reclaim.lock.'))).toEqual([])
  })

  it('takes over a stale mutex with or without a token', () => {
    for (const token of ['old-owner', null]) {
      makeStale(token)
      const s = mk()
      expect(s.tryMutex(KEY)).toBe(true)
      expect(ownerId()).not.toBe('old-owner')
      s.releaseMutex(KEY)
      expect(fs.existsSync(mutex())).toBe(false)
    }
  })

  it('does not take over a fresh mutex', () => {
    const a = mk()
    a.tryMutex(KEY)
    expect(mk().tryMutex(KEY)).toBe(false)
  })

  it('two contenders racing on one stale mutex: exactly one owner, 1000 iterations', () => {
    const t0 = Date.now()
    for (let i = 0; i < 1000; i++) {
      makeStale(`dead-${i}`)
      const b = mk()
      let bGot = null
      // Contender A is paused between its stale check and its rename while B completes a full takeover.
      const racing = {
        ...fs,
        renameSync: (from, to) => {
          if (bGot === null) bGot = b.tryMutex(KEY)
          return fs.renameSync(from, to)
        },
      }
      const a = mk({ fs: racing })
      const aGot = a.tryMutex(KEY)
      expect(bGot).toBe(true)
      expect(aGot).toBe(false)
      a.releaseMutex(KEY) // the loser must not delete the winner
      expect(fs.existsSync(path.join(mutex(), 'owner'))).toBe(true)
      b.releaseMutex(KEY)
      expect(fs.existsSync(mutex())).toBe(false)
      expect(fs.readdirSync(path.join(dir, KEY)).filter((n) => n.startsWith('reclaim.lock.'))).toEqual([])
    }
    expect(Date.now() - t0).toBeLessThan(20000)
  })
})
