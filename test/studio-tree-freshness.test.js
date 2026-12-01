import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const {
  MAX_TREE_AGE_MS,
  isReusable,
  createTreeReuse,
  recordingRead,
  makeMark,
  SETTLE_WINDOW_MS,
  createSettle,
} = require('../lib/studio/tree-freshness.js')

const entry = { tree: { roots: [] }, host: '10.0.0.1', mark: 's|3|0', startedAtMs: 5000 }
const want = (nowMs, over = {}) => ({ nowMs, host: '10.0.0.1', mark: 's|3|0', ...over })

describe('isReusable', () => {
  it('has a one second bound', () => {
    expect(MAX_TREE_AGE_MS).toBe(1000)
  })
  it('is false without an entry', () => {
    expect(isReusable(null, want(5000))).toBe(false)
  })
  it('is false for another host or another mark', () => {
    expect(isReusable(entry, want(5000, { host: '10.0.0.2' }))).toBe(false)
    expect(isReusable(entry, want(5000, { mark: 's|4|0' }))).toBe(false)
    expect(isReusable(entry, want(5000, { mark: 's|3|1' }))).toBe(false)
  })
  it('is fresh up to and including 1000 ms, stale after', () => {
    expect(isReusable(entry, want(5000))).toBe(true)
    expect(isReusable(entry, want(5999))).toBe(true)
    expect(isReusable(entry, want(6000))).toBe(true)
    expect(isReusable(entry, want(6001))).toBe(false)
  })
  it('is never fresh for a negative age', () => {
    expect(isReusable(entry, want(4999))).toBe(false)
  })
  it('honours a custom bound', () => {
    expect(isReusable(entry, want(5200, { maxAgeMs: 100 }))).toBe(false)
    expect(isReusable(entry, want(5100, { maxAgeMs: 100 }))).toBe(true)
  })
})

describe('createTreeReuse', () => {
  const key = { host: '10.0.0.1', mark: 'm' }
  it('records, takes with the age, and clears', () => {
    let t = 100
    const r = createTreeReuse({ now: () => t })
    expect(r.take(key)).toBeNull()
    const tree = { roots: [1] }
    r.record({ tree, ...key, startedAtMs: 100 })
    t = 350
    expect(r.take(key)).toEqual({ tree, ageMs: 250 })
    r.clear()
    expect(r.take(key)).toBeNull()
  })
  it('does not refresh the age when taken', () => {
    let t = 0
    const r = createTreeReuse({ now: () => t })
    r.record({ tree: {}, ...key, startedAtMs: 0 })
    t = 900
    expect(r.take(key).ageMs).toBe(900)
    t = 1001
    expect(r.take(key)).toBeNull()
  })
  it('replaces the entry on record and takes only a matching one', () => {
    const r = createTreeReuse({ now: () => 10 })
    r.record({ tree: { a: 1 }, ...key, startedAtMs: 5 })
    r.record({ tree: { a: 2 }, ...key, startedAtMs: 8 })
    expect(r.take(key)).toEqual({ tree: { a: 2 }, ageMs: 2 })
    expect(r.take({ host: 'other', mark: 'm' })).toBeNull()
  })
  it('uses a custom bound', () => {
    let t = 0
    const r = createTreeReuse({ now: () => t, maxAgeMs: 50 })
    r.record({ tree: {}, ...key, startedAtMs: 0 })
    t = 51
    expect(r.take(key)).toBeNull()
  })
})

describe('recordingRead', () => {
  const make = (reads, over = {}) => {
    let t = 0
    const reuse = createTreeReuse({ now: () => t })
    const run = recordingRead({
      reuse,
      now: () => t,
      read: async () => reads.shift(),
      host: () => 'h',
      mark: () => 'm',
      ...over,
    })
    return { reuse, run, at: (n) => (t = n) }
  }
  it('records a good read with the start time captured before the read', async () => {
    const tree = { roots: [] }
    const { reuse, run, at } = make([tree])
    at(10)
    expect(await run()).toBe(tree)
    at(300)
    expect(reuse.take({ host: 'h', mark: 'm' })).toEqual({ tree, ageMs: 290 })
    expect(run.startedAt(tree)).toBe(10)
  })
  it('does not refresh the start time when the same object comes back (a cached answer)', async () => {
    const tree = { roots: [] }
    const { reuse, run, at } = make([tree, tree])
    at(0)
    await run()
    at(800)
    await run() // served from cache: same object
    at(1001)
    expect(reuse.take({ host: 'h', mark: 'm' })).toBeNull()
    expect(run.startedAt(tree)).toBe(0)
  })
  it('records nothing for a failed read or while recording is not allowed', async () => {
    const { reuse, run } = make([], { read: async () => Promise.reject(new Error('boom')) })
    await expect(run()).rejects.toThrow('boom')
    expect(reuse.take({ host: 'h', mark: 'm' })).toBeNull()
    const b = make([{ roots: [] }], { canRecord: () => false })
    await b.run()
    expect(b.reuse.take({ host: 'h', mark: 'm' })).toBeNull()
  })
})

describe('makeMark', () => {
  it('differs when the hub session, the event count or the write count differs', () => {
    const base = { sessionId: 'a', lastSeq: 4, writeGen: 2 }
    const m = makeMark(base)
    expect(makeMark({ ...base })).toBe(m)
    expect(makeMark({ ...base, sessionId: 'b' })).not.toBe(m)
    expect(makeMark({ ...base, lastSeq: 5 })).not.toBe(m)
    expect(makeMark({ ...base, writeGen: 3 })).not.toBe(m)
    expect(makeMark({ sessionId: null, lastSeq: null, writeGen: 2 })).toBe('-|-|2')
  })
})

describe('createSettle', () => {
  it('starts at 1500 ms and is quiet before any write', () => {
    expect(SETTLE_WINDOW_MS).toBe(1500)
    expect(createSettle({ now: () => 0 }).settling(0)).toBe(false)
  })
  it('settles for reads starting less than 1500 ms after a write', () => {
    let t = 10_000
    const s = createSettle({ now: () => t })
    s.touch()
    expect(s.settling(10_000)).toBe(true)
    expect(s.settling(10_000 + 1499)).toBe(true)
    expect(s.settling(10_000 + 1500)).toBe(false)
    expect(s.settling(10_000 + 1501)).toBe(false)
  })
  it('a second write extends the window', () => {
    let t = 0
    const s = createSettle({ now: () => t })
    s.touch()
    t = 1000
    s.touch()
    expect(s.settling(2499)).toBe(true)
    expect(s.settling(2500)).toBe(false)
  })
  it('defaults the read time to the clock', () => {
    let t = 0
    const s = createSettle({ now: () => t })
    s.touch()
    t = 1499
    expect(s.settling()).toBe(true)
    t = 1500
    expect(s.settling()).toBe(false)
  })
})

describe('recordingRead settle', () => {
  it('returns but does not record a read that starts while settling', async () => {
    const reuse = createTreeReuse({ now: () => 0 })
    let settling = true
    const tree = { roots: [] }
    let n = 0
    const run = recordingRead({
      reuse,
      now: () => 0,
      read: async () => (n++ ? { roots: [] } : tree),
      host: () => 'h',
      mark: () => 'm',
      settling: () => settling,
    })
    expect(await run()).toBe(tree)
    expect(reuse.take({ host: 'h', mark: 'm' })).toBeNull()
    settling = false
    await run()
    expect(reuse.take({ host: 'h', mark: 'm' })).not.toBeNull()
  })
})
