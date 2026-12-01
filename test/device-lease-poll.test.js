import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const L = require('../lib/device-lease.js')

const lookup = async (h) => ({ address: h })
let dir
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-lease-poll-'))
  L.clearPidStartCache()
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('quiet pool wait', () => {
  it('reads no event log while polling without an onWait consumer', async () => {
    let eventReads = 0
    const countingFs = new Proxy(fs, {
      get(target, prop) {
        if (prop === 'readFileSync') {
          return (f, ...rest) => {
            if (String(f).includes('events')) eventReads++
            return target.readFileSync(f, ...rest)
          }
        }
        const v = target[prop]
        return typeof v === 'function' ? v.bind(target) : v
      },
    })
    const base = { dir, lookup, timers: false, identity: {}, exitOnLost: false, pollMs: 1, settleMs: 0, fs: countingFs }
    const hosts = ['192.0.2.10', '192.0.2.20']
    const holders = []
    for (const h of hosts)
      holders.push(await L.acquire({ ...base, host: h, waitMs: 0, agent: 'holder', purpose: 'hold' }))
    eventReads = 0
    // Wait a bounded number of poll cycles (the injected sleep counts them), then free the members.
    let sleeps = 0
    let readsAtFirstSleep = null
    const sleep = async () => {
      sleeps++
      if (readsAtFirstSleep === null) readsAtFirstSleep = eventReads
      if (sleeps >= 6) holders.forEach((h) => h.release())
    }
    const l = await L.acquirePool({ ...base, hosts, waitMs: 60000, sleep, agent: 'waiter', purpose: 'pool wait' })
    expect(sleeps).toBeGreaterThanOrEqual(3)
    // Release writes events, but only after the last poll: reads stay level across the quiet polls.
    expect(readsAtFirstSleep).toBe(0)
    l.release()
  })

  it('a quiet BUSY error builds its snapshot only when read', async () => {
    let eventReads = 0
    const countingFs = new Proxy(fs, {
      get(target, prop) {
        if (prop === 'readFileSync')
          return (f, ...rest) => {
            if (String(f).includes('events')) eventReads++
            return target.readFileSync(f, ...rest)
          }
        const v = target[prop]
        return typeof v === 'function' ? v.bind(target) : v
      },
    })
    const base = { dir, lookup, timers: false, identity: {}, exitOnLost: false, pollMs: 1, settleMs: 0, fs: countingFs }
    const h = await L.acquire({ ...base, host: '192.0.2.10', waitMs: 0, agent: 'holder', purpose: 'hold' })
    eventReads = 0
    const errs = []
    for (let i = 0; i < 4; i++) {
      await L.acquire({ ...base, host: '192.0.2.10', waitMs: 0, quietBusy: true }).catch((e) => errs.push(e))
    }
    expect(errs).toHaveLength(4)
    expect(eventReads).toBe(0)
    expect(errs[0].snapshot.holder).toBeTruthy()
    expect(eventReads).toBeGreaterThan(0)
    h.release()
  })

  it('a non-quiet BUSY error still carries its snapshot', async () => {
    const base = { dir, lookup, timers: false, identity: {}, exitOnLost: false, pollMs: 1, settleMs: 0 }
    const h = await L.acquire({ ...base, host: '192.0.2.10', waitMs: 0, agent: 'holder', purpose: 'hold' })
    const e = await L.acquire({ ...base, host: '192.0.2.10', waitMs: 0 }).catch((x) => x)
    expect(Object.keys(e)).toContain('snapshot')
    expect(e.snapshot.holder).toBeTruthy()
    h.release()
  })
})

describe('batched start-time lookup', () => {
  const darwin = (calls, table) => (args) => {
    calls.push(args)
    const pids = args[args.indexOf('-p') + 1].split(',')
    if (args[1] === 'pid=,lstart=')
      return (
        pids
          .filter((p) => table[p])
          .map((p) => `  ${p} ${table[p]}`)
          .join('\n') + '\n'
      )
    return table[pids[0]] ? `${table[pids[0]]}\n` : ''
  }

  it('one ps call covers a queue of N tickets', () => {
    const calls = []
    const table = {}
    const pids = Array.from({ length: 8 }, (_, i) => 5000 + i)
    for (const p of pids) table[p] = `Mon Jan  1 00:00:0${p - 5000} 2024`
    const run = darwin(calls, table)
    L.primePidStarts(pids, { platform: 'darwin', run })
    for (const p of pids) expect(L.pidStart(p, { platform: 'darwin', run })).toBe(table[p])
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual(['-o', 'pid=,lstart=', '-p', pids.join(',')])
  })

  it('a pid missing from the batch output is cached as gone', () => {
    const calls = []
    const run = darwin(calls, { 6001: 'Mon Jan  1 00:00:00 2024' })
    L.primePidStarts([6001, 6002], { platform: 'darwin', run })
    expect(L.pidStart(6002, { platform: 'darwin', run })).toBeNull()
    expect(calls).toHaveLength(1)
  })

  it('pid reuse is still detected: a cached mismatch re-probes fresh', () => {
    const calls = []
    const table = { 7001: 'Mon Jan  1 00:00:00 2024', 7002: 'Mon Jan  1 00:00:01 2024' }
    const run = darwin(calls, table)
    L.primePidStarts([7001, 7002], { platform: 'darwin', run })
    table[7001] = 'Tue Jan  2 00:00:00 2024' // the pid now belongs to another process; the cache is stale
    const startOf = (pid, o) => L.pidStart(pid, { ...o, platform: 'darwin', run })
    const ticket = { pid: 7001, pidStart: 'Tue Jan  2 00:00:00 2024', hostname: 'h', mtimeMs: 0, waitUntil: null }
    const same = { ...ticket, pid: 7002, pidStart: 'Mon Jan  1 00:00:01 2024' }
    const ctx = { now: 1e9, hostname: 'h', alive: () => true, startOf, graceMs: 1 }
    // Cached start for 7001 differs from the ticket's, the fresh probe agrees: live, after one extra fresh call.
    expect(L.ticketState(ticket, ctx)).toBe('live')
    expect(calls).toHaveLength(2)
    // Cached start matches and the fresh probe is not needed.
    expect(L.ticketState(same, ctx)).toBe('live')
    expect(calls).toHaveLength(2)
    // A ticket recorded under the old start while the process is now a different one: dead.
    const reused = { ...ticket, pidStart: 'Mon Jan  1 00:00:00 2024' }
    expect(L.ticketState(reused, ctx)).toBe('dead')
  })

  it('the store batches ticket liveness into one lookup per poll', () => {
    const batches = []
    const store = L.createStore({
      dir,
      lookup,
      now: () => 1e9,
      hostname: 'h',
      isAlive: () => true,
      pidStart: () => 'S',
      primeStarts: (pids) => batches.push(pids),
    })
    for (let i = 0; i < 5; i++) {
      store.ensureKeyDir('k')
      fs.writeFileSync(
        path.join(dir, 'k', 'queue', `0000000000${i}-${i}.json`),
        JSON.stringify({ leaseId: `${i}`, pid: 100 + i, pidStart: 'S', hostname: 'h', waitUntil: null }),
      )
    }
    store.liveTickets('k')
    expect(batches).toHaveLength(1)
    expect(batches[0]).toHaveLength(5)
  })
})

describe('primePidStarts when ps rejects the batch', () => {
  it('caches nothing on empty output so live PIDs still resolve per PID', () => {
    L.clearPidStartCache()
    L.primePidStarts([process.pid, process.ppid, 4194999], { platform: 'darwin', run: () => '' })
    expect(L.pidStart(process.pid, { platform: 'darwin', run: () => 'Mon Nov 30 10:00:00 2026\n' })).toBe(
      'Mon Nov 30 10:00:00 2026',
    )
  })
})
