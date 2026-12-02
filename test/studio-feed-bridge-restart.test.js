import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import { spawn as nodeSpawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// The bridge, the real guard and the fake ffmpeg (no device, no camera): start/stop ordering and restart limits.
const require = createRequire(import.meta.url)
const { FeedBridge } = require('../lib/studio/feed-bridge.js')
const FAKE = path.join(import.meta.dirname, 'fixtures', 'fake-ffmpeg', 'ffmpeg')
const WIN = process.platform === 'win32'

const TIMINGS = {
  splashMs: 80,
  graceMs: 150,
  restartDelayMs: 60,
  settleMs: 200,
  stopWaitMs: 4000,
  stallMs: 5000,
  firstFrameMs: 5000,
}
const until = async (cond, ms = 8000) => {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 15))
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const bridges = []
function make(mode, extra = []) {
  const runs = [] // one record per guard child: when it started and when it exited
  const spawn = (...a) => {
    const c = nodeSpawn(...a)
    const rec = { at: Date.now(), exitAt: null, overlap: runs.some((r) => r.exitAt === null) }
    runs.push(rec)
    c.on('exit', () => (rec.exitAt = Date.now()))
    return c
  }
  const bridge = new FeedBridge({
    config: { device: 'Fake Card' },
    ffmpegPath: FAKE,
    inputOverride: ['--mode', mode, ...extra],
    spawn,
    platform: 'darwin',
    dir: fs.mkdtempSync(path.join(os.tmpdir(), 'bt-feed-restart-')),
    timings: TIMINGS,
  })
  bridges.push(bridge)
  return { bridge, runs }
}
afterEach(async () => {
  await Promise.all(bridges.splice(0).map((b) => b.close()))
})

describe.skipIf(WIN)('capture bridge: one child per device', () => {
  it('a viewer that connects while the child is stopping waits, then gets exactly one new child after the settle delay', async () => {
    const { bridge, runs } = make('slow-exit:600')
    const first = bridge.subscribe(() => {})
    await until(() => bridge.status().state === 'live')
    first.release() // idle stop starts after graceMs and takes about 600 ms
    await until(() => bridge.killing)
    const during = [bridge.subscribe(() => {}), bridge.subscribe(() => {})] // two viewers during the stop
    await until(() => bridge.status().state === 'live' && runs.length === 2)
    await sleep(100)
    expect(during.every(Boolean)).toBe(true)
    expect(runs).toHaveLength(2) // never a third, never two overlapping
    expect(runs.every((r) => !r.overlap)).toBe(true)
    expect(runs[0].exitAt).not.toBeNull()
    expect(runs[1].at).toBeGreaterThanOrEqual(runs[0].exitAt + TIMINGS.settleMs - 20)
    expect(bridge.status().viewers).toBe(2) // the viewers who arrived during the stop were kept
  })

  it('stop() leaves a clean state once the slow child has exited', async () => {
    const { bridge, runs } = make('slow-exit:400')
    bridge.subscribe(() => {})
    await until(() => bridge.status().state === 'live')
    await bridge.stop()
    expect(runs[0].exitAt).not.toBeNull()
    expect(bridge.child).toBeNull()
    expect(bridge.killing).toBeNull()
    expect(bridge.stopping).toBeNull()
    expect(bridge.status().state).toBe('off')
    expect(bridge.status().viewers).toBe(0)
  })

  it('rapid select/restart cycles never run two children at once', async () => {
    const { bridge, runs } = make('slow-exit:150')
    bridge.subscribe(() => {})
    await until(() => bridge.status().state === 'live')
    for (let i = 0; i < 3; i++) {
      await bridge.restart()
      await until(() => bridge.status().state === 'live')
    }
    expect(runs.length).toBe(4)
    expect(runs.every((r) => !r.overlap)).toBe(true)
  })
})

describe.skipIf(WIN)('capture bridge: a device that stops opening', () => {
  it('backs off, then stops with a replug message instead of looping; restart() tries again', async () => {
    const counter = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-feed-count-')), 'runs')
    const { bridge, runs } = make('open-fails-after:1', ['--counter', counter])
    const sub = bridge.subscribe(() => {})
    await until(() => bridge.status().state === 'live') // run 1 opens fine
    sub.release()
    await until(() => bridge.status().state === 'off') // idle stop
    bridge.subscribe(() => {}) // every later open fails at once
    await until(() => bridge.status().state === 'failed', 15000)
    const st = bridge.status()
    expect(st.code).toBe('FEED_DEVICE_STUCK')
    expect(st.message).toMatch(/replug the capture card/)
    const spawned = runs.length
    expect(spawned).toBe(1 + bridge.t.openFailMax)
    await sleep(500)
    expect(runs).toHaveLength(spawned) // no silent looping
    expect(runs.every((r) => !r.overlap)).toBe(true)
    await bridge.restart()
    expect(bridge.openFails).toBeLessThan(bridge.t.openFailMax) // the counter was cleared
  }, 30000)
})
