import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createStore } = require('../lib/lease/store')

let dir
let kd
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-logrot-'))
  kd = path.join(dir, 'k1')
  fs.mkdirSync(kd, { recursive: true })
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

const big = () => JSON.stringify({ t: 'x', key: 'k1', ev: 'old', pad: 'p'.repeat(1024 * 1024 + 10) }) + '\n'
const names = () => fs.readdirSync(kd).sort()
const readable = (store) => store.readEvents({ key: 'k1' }).map((e) => e.ev)

describe('events log rotation', () => {
  it('rotates by renaming a complete new file into place', () => {
    fs.writeFileSync(path.join(kd, 'events.log'), big())
    const store = createStore({ dir })
    store.logEvent('k1', { ev: 'new' })
    expect(names()).toEqual(['events.log', 'events.log.1'])
    expect(readable(store)).toEqual(['old', 'new'])
  })

  it('an interruption before the old log moves leaves the old log readable and no temp file', () => {
    fs.writeFileSync(path.join(kd, 'events.log'), big())
    const failing = {
      ...fs,
      renameSync: () => {
        throw new Error('boom')
      },
    }
    const store = createStore({ dir, fs: failing })
    store.logEvent('k1', { ev: 'new' })
    expect(names()).toEqual(['events.log'])
    expect(readable(createStore({ dir }))).toEqual(['old'])
  })

  it('an interruption between the two renames leaves one readable log; the next start sweeps the temp file', () => {
    fs.writeFileSync(path.join(kd, 'events.log'), big())
    let calls = 0
    const failing = {
      ...fs,
      renameSync: (a, b) => {
        if (++calls === 2) throw new Error('boom')
        return fs.renameSync(a, b)
      },
    }
    const store = createStore({ dir, fs: failing })
    store.logEvent('k1', { ev: 'new' })
    const left = names().filter((n) => n.endsWith('.rotating'))
    expect(left).toHaveLength(1)
    expect(names()).toContain('events.log.1')
    expect(names()).not.toContain('events.log')
    expect(readable(createStore({ dir }))).toEqual(['old'])

    // a later process: the stale temp file goes, an unrelated file stays
    fs.writeFileSync(path.join(kd, 'keep.txt'), 'x')
    fs.writeFileSync(path.join(kd, 'events.log.1.other'), 'x')
    const old = new Date(Date.now() - 3600 * 1000)
    fs.utimesSync(path.join(kd, left[0]), old, old)
    const next = createStore({ dir })
    next.logEvent('k1', { ev: 'later' })
    expect(names()).toEqual(['events.log', 'events.log.1', 'events.log.1.other', 'keep.txt'])
    expect(readable(next)).toEqual(['old', 'later'])
  })

  it('a young temp file (a rotation in progress elsewhere) is not swept', () => {
    const tmp = path.join(kd, 'events.log.1234.abcd.rotating')
    fs.writeFileSync(tmp, 'x')
    createStore({ dir }).logEvent('k1', { ev: 'a' })
    expect(names()).toContain('events.log.1234.abcd.rotating')
  })
})
