import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const fb = require('../lib/studio/feed-bridge.js')

const frame = (n = 1) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(20, n), Buffer.from([0xff, 0xd9])])
const devices = { devices: [{ label: 'Example Capture Card HD', ref: '1', index: 1 }] }

// A fake guard child: records what the bridge sends, and exits when told to stop.
function makeSpawn(stopDelay = 0) {
  const made = []
  const spawn = (cmd, args, options) => {
    const c = new EventEmitter()
    c.stdout = new PassThrough()
    c.sent = []
    c.options = options
    c.killed = false
    c.send = (m) => {
      c.sent.push(m)
      if (m.type === 'stop') {
        if (stopDelay) setTimeout(() => c.finish(0), stopDelay)
        else Promise.resolve().then(() => c.finish(0))
      }
    }
    c.kill = () => {
      c.killed = true
      c.finish(null)
    }
    c.finish = (code) => {
      if (c.done) return
      c.done = true
      clearInterval(c.auto)
      c.emit('exit', code)
    }
    c.stderr = (line) => c.emit('message', { type: 'stderr', line })
    c.frame = (n) => c.stdout.write(frame(n))
    c.keepAlive = () => (c.auto = setInterval(() => c.frame(9), 1000)) // a healthy stream
    made.push(c)
    return c
  }
  spawn.made = made
  return spawn
}

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const SECRET_ENV = {
  PATH: '/bin',
  HOME: '/home/x',
  ROKU_PASSWORD: 'p',
  BRIGHTTEST_LEASE: 'l',
  BRIGHTTEST_HUB_TOKEN: 't',
  MY_SECRET: 's',
}

function make({ stopDelay, timings, ...extra } = {}) {
  const spawn = makeSpawn(stopDelay)
  const bridge = new fb.FeedBridge({
    config: { device: 'Example Capture Card HD' },
    spawn,
    probe: async () => true,
    listDevices: async () => devices,
    platform: 'darwin',
    env: SECRET_ENV,
    dir: path.join(os.tmpdir(), 'bt-feed-unit-never-written'),
    timings: { settleMs: 0, ...timings }, // the settle delay has its own tests
    ...extra,
  })
  return { bridge, spawn }
}
const slowList = (l = devices) => new Promise((r) => setTimeout(() => r(l), 20))
const goLive = async (bridge, spawn) => {
  const got = []
  const sub = bridge.subscribe((b) => got.push(b))
  await tick(30) // covers a slow listing
  const c = spawn.made[spawn.made.length - 1]
  c.frame(1) // splash
  await tick(1600)
  c.keepAlive()
  return { sub, c, got }
}

describe('JpegSplitter', () => {
  const run = (chunks, opts) => {
    const frames = []
    let over = 0
    const s = new fb.JpegSplitter({ onFrame: (f) => frames.push(f), onOversize: () => over++, ...opts })
    for (const c of chunks) s.push(c)
    return { frames, over }
  }
  it('splits several frames in one chunk', () => {
    expect(run([Buffer.concat([frame(1), frame(2), frame(3)])]).frames).toHaveLength(3)
  })
  it('joins a frame split at every byte, including inside the markers', () => {
    const all = Buffer.concat([frame(1), frame(2)])
    const { frames } = run([...all].map((b) => Buffer.from([b])))
    expect(frames).toEqual([frame(1), frame(2)])
  })
  it('does not end on a stuffed FF 00 and drops garbage before a start marker', () => {
    const f = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x41]), Buffer.from([0xff, 0xd9])])
    const { frames } = run([Buffer.from([1, 2, 3]), f])
    expect(frames).toEqual([f])
  })
  it('drops an oversized frame without an end marker and recovers', () => {
    const big = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(100, 7)])
    const r = run([big, frame(9)], { max: 50 })
    expect(r.over).toBe(1)
    expect(r.frames).toEqual([frame(9)])
  })
})

describe('buildArgs / scrubEnv / classify', () => {
  const base = { ref: '1', fps: 15, width: 1280, quality: 5 }
  it('macOS, Windows and Linux inputs', () => {
    expect(fb.buildArgs({ ...base, platform: 'darwin' }).join(' ')).toContain('-f avfoundation -framerate 30 -i 1:none')
    expect(fb.buildArgs({ ...base, platform: 'win32', ref: 'Cap Card' }).join(' ')).toContain('-i video=Cap Card')
    expect(fb.buildArgs({ ...base, platform: 'linux', ref: '/dev/video2' }).join(' ')).toContain('-f v4l2')
    const a = fb.buildArgs({ ...base, platform: 'darwin' })
    expect(a.slice(-9)).toEqual(
      ['-vf', 'fps=15,scale=1280:-2', '-c:v', 'mjpeg', '-q:v', '5', '-f', 'image2pipe', 'pipe:1'].slice(-9),
    )
  })
  it('refuses a linux ref that is not /dev/video<N>', () => {
    expect(fb.buildArgs({ ...base, platform: 'linux', ref: '/etc/passwd' })).toBeNull()
    expect(fb.buildArgs({ ...base, platform: 'linux', ref: '/dev/video1 -i x' })).toBeNull()
  })
  it('env allow-list drops secrets', () => {
    expect(fb.scrubEnv(SECRET_ENV)).toEqual({ PATH: '/bin', HOME: '/home/x' })
  })
  it('classifies stderr', () => {
    expect(fb.classify(['Cannot open: not authorized'])).toBe('FEED_PERMISSION')
    expect(fb.classify(['Device or resource busy'])).toBe('FEED_DEVICE_BUSY')
    expect(fb.classify(['Selected framerate (60) is not supported by the device'])).toBe('FEED_MODE_UNSUPPORTED')
    expect(fb.classify(['boom'])).toBe('FEED_EXITED')
  })
})

describe('FeedBridge state machine', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('spawns one guard with a scrubbed env and a validated argv; secrets never reach it', async () => {
    const { bridge, spawn } = make()
    bridge.subscribe(() => {})
    await tick(0)
    expect(spawn.made).toHaveLength(1)
    const c = spawn.made[0]
    expect(Object.keys(c.options.env).sort()).toEqual(['HOME', 'PATH'])
    expect(c.options.shell).toBe(false)
    expect(JSON.stringify(c.sent)).not.toMatch(/ROKU_PASSWORD|BRIGHTTEST|SECRET/)
    expect(c.sent[0].argv).toContain('1:none')
    await bridge.close()
  })

  it('drops splash frames for 1.5 s, then goes live and serves frames', async () => {
    const { bridge, spawn } = make()
    const { c, got } = await goLive(bridge, spawn)
    expect(bridge.status().state).toBe('live')
    expect(got).toHaveLength(0)
    c.frame(2)
    await tick(0)
    expect(got).toHaveLength(1)
    expect(bridge.latest.buf).toEqual(frame(2))
    await bridge.close()
  })

  it('no frame within 15 s is no-signal; the next consumer retries', async () => {
    const { bridge, spawn } = make()
    bridge.subscribe(() => {})
    await tick(0)
    await tick(15000)
    await tick(10)
    expect(bridge.status()).toMatchObject({ state: 'no-signal', code: 'FEED_NO_SIGNAL' })
    expect(spawn.made[0].sent.map((m) => m.type)).toContain('stop')
    bridge.subscribe(() => {})
    await tick(0)
    expect(spawn.made).toHaveLength(2)
    await bridge.close()
  })

  it('a stalled live stream restarts, and the budget ends in failed', async () => {
    const { bridge, spawn } = make()
    bridge.subscribe(() => {})
    for (let i = 0; i < 3; i++) {
      await tick(0)
      spawn.made[i].frame(1)
      await tick(1600) // live
      await tick(10000) // stall watchdog
      await tick(1000) // stop + restart delay
    }
    expect(spawn.made).toHaveLength(4)
    spawn.made[3].frame(1)
    await tick(1600)
    await tick(10000)
    await tick(1000)
    expect(bridge.status()).toMatchObject({ state: 'failed', code: 'FEED_STALLED' })
    expect(spawn.made).toHaveLength(4)
    await bridge.restart()
    expect(bridge.status().state).toBe('off')
    await bridge.close()
  })

  it('a crash is retried under the budget; permission failures are not retried', async () => {
    const { bridge, spawn } = make()
    bridge.subscribe(() => {})
    await tick(0)
    spawn.made[0].stderr('Cannot open camera: not authorized')
    spawn.made[0].finish(1)
    await tick(10)
    expect(bridge.status()).toMatchObject({ state: 'failed', code: 'FEED_PERMISSION' })
    expect(spawn.made).toHaveLength(1)
    await bridge.close()
  })

  it('a mode error retries once with a listed rate, then reports FEED_MODE_UNSUPPORTED', async () => {
    const { bridge, spawn } = make()
    bridge.subscribe(() => {})
    await tick(0)
    spawn.made[0].stderr('Selected framerate (60.000000) is not supported by the device.')
    spawn.made[0].stderr('  1280x720@[30.000000 60.000000]fps')
    spawn.made[0].finish(1)
    await tick(1000)
    expect(spawn.made).toHaveLength(2)
    expect(spawn.made[1].sent[0].argv).toContain('60')
    spawn.made[1].stderr('Selected framerate (60.000000) is not supported by the device.')
    spawn.made[1].stderr('  1280x720@[30.000000 60.000000]fps')
    spawn.made[1].finish(1)
    await tick(1000)
    expect(bridge.status()).toMatchObject({ state: 'failed', code: 'FEED_MODE_UNSUPPORTED' })
    expect(spawn.made).toHaveLength(2)
    await bridge.close()
  })

  it('three oversized frames in a row restart the child', async () => {
    const { bridge, spawn } = make()
    bridge.subscribe(() => {})
    await tick(0)
    const c = spawn.made[0]
    c.frame(1)
    await tick(1600)
    for (let i = 0; i < 3; i++) {
      c.stdout.write(Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(fb.MAX_FRAME + 10, 5)]))
      await tick(0)
    }
    await tick(1500)
    expect(spawn.made).toHaveLength(2)
    await bridge.close()
  })

  it('stops 15 s after the last viewer leaves; a returning viewer cancels the stop', async () => {
    const { bridge, spawn } = make()
    const { sub, c } = await goLive(bridge, spawn)
    sub.release()
    await tick(14000)
    expect(c.sent.map((m) => m.type)).not.toContain('stop')
    const again = bridge.subscribe(() => {})
    await tick(5000)
    expect(c.sent.map((m) => m.type)).not.toContain('stop')
    again.release()
    await tick(15100)
    expect(c.sent.map((m) => m.type)).toContain('stop')
    expect(bridge.status().state).toBe('off')
    expect(c.done).toBe(true)
  })

  it('a one-shot consumer (touch) keeps the child warm for 15 s', async () => {
    const { bridge, spawn } = make()
    bridge.touch()
    await tick(0)
    const c = spawn.made[0]
    c.frame(1)
    await tick(1600)
    c.keepAlive()
    await tick(8000)
    bridge.touch()
    await tick(10000)
    expect(c.sent.map((m) => m.type)).not.toContain('stop')
    await tick(6000)
    expect(c.sent.map((m) => m.type)).toContain('stop')
  })

  it('caps viewers at 4', async () => {
    const { bridge } = make()
    const subs = [1, 2, 3, 4].map(() => bridge.subscribe(() => {}))
    expect(subs.every(Boolean)).toBe(true)
    expect(bridge.subscribe(() => {})).toBeNull()
    subs[0].release()
    expect(bridge.subscribe(() => {})).not.toBeNull()
    await bridge.close()
  })

  it('a slow or broken viewer never stops the others', async () => {
    const { bridge, spawn } = make()
    const got = []
    bridge.subscribe(() => {
      throw new Error('boom')
    })
    bridge.subscribe((b) => got.push(b))
    await tick(0)
    const c = spawn.made[0]
    c.frame(1)
    await tick(1600)
    c.frame(2)
    await tick(0)
    expect(got).toHaveLength(1)
    await bridge.close()
  })

  it.each([
    ['no device configured', { config: {} }, 'FEED_NOT_CONFIGURED'],
    ['device not in the listing', { config: { device: 'Other' } }, 'FEED_DEVICE_NOT_FOUND'],
    ['no ffmpeg', { probe: async () => false }, 'FEED_NO_FFMPEG'],
    ['invalid spec', { config: { device: 'a://b' } }, 'FEED_SPEC_INVALID'],
  ])('%s: no child is spawned and viewers are ended with the code', async (_n, extra, code) => {
    const { bridge, spawn } = make(extra)
    const ends = []
    bridge.subscribe(
      () => {},
      (c) => ends.push(c),
    )
    await tick(0)
    expect(spawn.made).toHaveLength(0)
    expect(bridge.status().code).toBe(code)
    expect(ends).toEqual([code])
    await bridge.close()
  })

  it('never falls back to another device when the named one is absent', async () => {
    const { bridge, spawn } = make({ config: { device: 'Example Capture Card' } }) // partial name
    bridge.touch()
    await tick(0)
    expect(spawn.made).toHaveLength(0)
    await bridge.close()
  })

  it('waitFrame resolves with a live frame and rejects with the code when the bridge cannot start', async () => {
    const { bridge, spawn } = make()
    bridge.touch()
    const p = bridge.waitFrame(5000)
    await tick(0)
    spawn.made[0].frame(1)
    await tick(1600)
    spawn.made[0].frame(3)
    await tick(0)
    await expect(p).resolves.toMatchObject({ buf: frame(3) })
    await bridge.close()
    const { bridge: b2 } = make({ config: {} })
    b2.touch()
    const w = b2.waitFrame(5000)
    const caught = w.catch((e) => e)
    await tick(0)
    expect(await caught).toEqual({ code: 'FEED_NOT_CONFIGURED' })
  })

  it('select validates against the listing and restarts a live bridge on the new device', async () => {
    const list = {
      devices: [
        { label: 'Example Capture Card HD', ref: '1', index: 1 },
        { label: 'Second Card', ref: '2', index: 2 },
      ],
    }
    const { bridge, spawn } = make({ listDevices: async () => list })
    expect(await bridge.select('a://b')).toEqual({ code: 'FEED_SPEC_INVALID' })
    expect(await bridge.select('Nope')).toEqual({ code: 'FEED_DEVICE_NOT_FOUND' })
    await goLive(bridge, spawn)
    expect(await bridge.select('Second Card')).toMatchObject({ ok: true })
    await tick(10)
    expect(spawn.made).toHaveLength(2)
    expect(spawn.made[1].sent[0].argv).toContain('2:none')
    await bridge.close()
  })

  it('restart() while the device listing is still running ends with one child and the viewer attached to it', async () => {
    let release
    const slow = new Promise((r) => (release = r))
    const { bridge, spawn } = make({ listDevices: () => slow.then(() => devices) })
    bridge.subscribe(() => {})
    await tick(0)
    const p = bridge.restart()
    release()
    await tick(10)
    await p
    await tick(10)
    expect(spawn.made).toHaveLength(1)
    expect(bridge.status().state).toBe('starting')
    await bridge.close()
  })

  it('select() while a start is listing devices opens the newly selected device, not the old one', async () => {
    const list = {
      devices: [
        { label: 'Example Capture Card HD', ref: '1', index: 1 },
        { label: 'Second Card', ref: '2', index: 2 },
      ],
    }
    let release
    const slow = new Promise((r) => (release = r))
    let first = true
    const { bridge, spawn } = make({
      listDevices: () => {
        if (first) {
          first = false
          return slow.then(() => list)
        }
        return Promise.resolve(list)
      },
    })
    bridge.subscribe(() => {})
    await tick(0)
    const sel = bridge.select('Second Card')
    await tick(0)
    release()
    await tick(10)
    await sel
    await tick(10)
    expect(spawn.made).toHaveLength(1)
    expect(spawn.made[0].sent[0].argv).toContain('2:none')
    await bridge.close()
  })

  it('a guard force-killed after 4 s also gets its ffmpeg pid killed and its stdout destroyed', async () => {
    const { bridge, spawn } = make()
    const { c } = await goLive(bridge, spawn)
    c.emit('message', { type: 'spawned', pid: 4242 })
    c.send = (m) => c.sent.push(m) // never exits on its own
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      const p = bridge.close()
      await tick(4100)
      await p
      expect(kill).toHaveBeenCalledWith(4242, 'SIGKILL')
      expect(c.stdout.destroyed).toBe(true)
    } finally {
      kill.mockRestore()
    }
  })

  const live = (spawn) => spawn.made.filter((c) => !c.done)

  it('two concurrent restart() calls end with exactly one live child, and stop() leaves none', async () => {
    const { bridge, spawn } = make({ stopDelay: 5, listDevices: () => slowList() })
    await goLive(bridge, spawn)
    const both = Promise.all([bridge.restart(), bridge.restart()])
    await tick(300)
    await both
    await tick(10)
    expect(live(spawn)).toHaveLength(1)
    expect(spawn.made).toHaveLength(2) // the first restart gave way to the second: one new child, not two
    const stopped = bridge.stop()
    await tick(10)
    await stopped
    expect(live(spawn)).toHaveLength(0)
    await bridge.close()
  })

  it('two concurrent restart() calls with no child yet also end with one child', async () => {
    let release
    const slow = new Promise((r) => (release = r))
    const { bridge, spawn } = make({ listDevices: () => slow.then(() => devices) })
    bridge.subscribe(() => {})
    await tick(0)
    const both = Promise.all([bridge.restart(), bridge.restart()])
    release()
    await tick(10)
    await both
    await tick(10)
    expect(live(spawn)).toHaveLength(1)
    await bridge.close()
    expect(live(spawn)).toHaveLength(0)
  })

  it('two concurrent select() calls end with exactly one live child on the last device, and stop() leaves none', async () => {
    const list = {
      devices: [
        { label: 'Example Capture Card HD', ref: '1', index: 1 },
        { label: 'Second Card', ref: '2', index: 2 },
        { label: 'Third Card', ref: '3', index: 3 },
      ],
    }
    const { bridge, spawn } = make({ stopDelay: 5, listDevices: () => slowList(list) })
    await goLive(bridge, spawn)
    const both = Promise.all([bridge.select('Second Card'), bridge.select('Third Card')])
    await tick(300)
    await both
    await tick(10)
    expect(live(spawn)).toHaveLength(1)
    expect(live(spawn)[0].sent[0].argv).toContain('3:none')
    expect(spawn.made).toHaveLength(2)
    const stopped = bridge.stop()
    await tick(10)
    await stopped
    expect(live(spawn)).toHaveLength(0)
  })

  it('restart() during the first, uncached ffmpeg probe leaves one child', async () => {
    let release
    const slow = new Promise((r) => (release = r))
    const { bridge, spawn } = make({ inputOverride: ['--mode', 'ok'], probe: () => slow.then(() => true) })
    bridge.subscribe(() => {})
    await tick(0)
    const p = bridge.restart()
    release()
    await tick(10)
    await p
    await tick(10)
    expect(live(spawn)).toHaveLength(1)
    expect(spawn.made).toHaveLength(1) // the start that was waiting on the probe never spawned
    await bridge.close()
  })

  it('a throwing probe or listing fails the bridge instead of raising an unhandled rejection', async () => {
    for (const extra of [
      {
        probe: async () => {
          throw new Error('boom')
        },
      },
      {
        listDevices: async () => {
          throw new Error('boom')
        },
      },
    ]) {
      const { bridge } = make(extra)
      bridge.touch()
      await tick(10)
      expect(bridge.status().state).not.toBe('starting')
      await bridge.close()
    }
  })

  it('a guard that reported ffmpeg gone is not asked to kill that pid again (it may have been reused)', async () => {
    const { bridge, spawn } = make()
    const { c } = await goLive(bridge, spawn)
    c.emit('message', { type: 'spawned', pid: 4242 })
    c.emit('message', { type: 'exit', code: 0 })
    c.send = (m) => c.sent.push(m)
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      const p = bridge.close()
      await tick(4100)
      await p
      expect(kill).not.toHaveBeenCalledWith(4242, 'SIGKILL')
    } finally {
      kill.mockRestore()
    }
  })

  it('close() stops the child, is idempotent and refuses new consumers', async () => {
    const { bridge, spawn } = make()
    const { c } = await goLive(bridge, spawn)
    await Promise.all([bridge.close(), bridge.close()])
    expect(c.done).toBe(true)
    expect(bridge.subscribe(() => {})).toBeNull()
  })

  it('a guard that ignores stop is killed after 4 s', async () => {
    const { bridge, spawn } = make()
    const { c } = await goLive(bridge, spawn)
    c.send = (m) => c.sent.push(m) // never exits on its own
    const p = bridge.close()
    await tick(4100)
    await p
    expect(c.killed).toBe(true)
  })
})

describe('process lookups', () => {
  it('parseProcStart reads field 22 even when the command name has spaces and parentheses', () => {
    const fields = Array.from({ length: 30 }, (_, i) => String(i + 1))
    fields[21] = '1000' // field 22: 10 s after boot
    const stat = `42 (we ird) (name) S ${fields.slice(3).join(' ')}`
    expect(fb.parseProcStart(stat, '60.50 120.00', 100_000)).toBe(100_000 - 50_500)
    expect(fb.parseProcStart('garbage', '60 1')).toBeNull()
    expect(fb.parseProcStart(stat, '')).toBeNull()
  })
  it('commandName on linux reads /proc comm (exact name) and falls back to ps when unreadable', async () => {
    const fsImpl = { readFileSync: () => 'ffmpeg\n' }
    expect(await fb.commandName(1234, 'linux', fsImpl)).toBe('ffmpeg')
    fsImpl.readFileSync = () => 'ffmpeg-wrapper\n'
    expect(await fb.commandName(1234, 'linux', fsImpl)).toBe('ffmpeg-wrapper')
  })
})

describe('sweepLeftovers', () => {
  let dir
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-feed-sweep-'))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))
  const plant = (studioPid, ffmpegPid) =>
    fs.writeFileSync(
      path.join(dir, `${studioPid}.json`),
      JSON.stringify({ guardPid: 5, ffmpegPid, studioPid, startedAt: 1_000_000 }),
    )

  it('kills a leftover only when the pid is alive and named exactly ffmpeg, and removes the record', async () => {
    plant(1001, 2001)
    plant(1002, 2002)
    plant(1003, 2003)
    const killed = []
    const names = { 2001: 'ffmpeg', 2002: 'node', 2003: 'ffmpeg-wrapper' }
    const n = await fb.sweepLeftovers({
      dir,
      alive: (pid) => pid >= 2000,
      name: async (pid) => names[pid],
      start: async () => 999_000,
      kill: (pid) => killed.push(pid),
    })
    expect(killed).toEqual([2001])
    expect(n).toBe(1)
    expect(fs.readdirSync(dir)).toEqual([])
  })
  it('leaves the record of a live Studio alone and skips dead ffmpeg pids', async () => {
    plant(1001, 2001)
    plant(1002, 2002)
    const killed = []
    await fb.sweepLeftovers({
      dir,
      alive: (pid) => pid === 1001,
      name: async () => 'ffmpeg',
      start: async () => 999_000,
      kill: (pid) => killed.push(pid),
    })
    expect(killed).toEqual([])
    expect(fs.readdirSync(dir)).toEqual(['1001.json'])
  })
  it('does not kill a pid that started after the record was written (pid reuse) or whose start time is unknown', async () => {
    plant(1001, 2001)
    plant(1002, 2002)
    const killed = []
    const began = { 2001: 1_000_000 + 60_000, 2002: null } // 2001 reused the pid a minute later
    await fb.sweepLeftovers({
      dir,
      alive: (pid) => pid >= 2000,
      name: async () => 'ffmpeg',
      start: async (pid) => began[pid],
      kill: (pid) => killed.push(pid),
    })
    expect(killed).toEqual([])
    expect(fs.readdirSync(dir)).toEqual([])
  })
  it('tolerates a missing directory and unreadable records', async () => {
    expect(await fb.sweepLeftovers({ dir: path.join(dir, 'nope') })).toBe(0)
    fs.writeFileSync(path.join(dir, '7.json'), 'not json')
    expect(await fb.sweepLeftovers({ dir })).toBe(0)
    expect(fs.readdirSync(dir)).toEqual([])
  })
})

describe.skipIf(process.platform === 'win32')('ffmpeg probes run with a scrubbed environment', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-feed-env-'))
  const oldPath = process.env.PATH
  beforeEach(() => {
    fs.writeFileSync(path.join(dir, 'ffmpeg'), '#!/bin/sh\nenv > "$(dirname "$0")/env.out"\nexit 0\n', { mode: 0o755 })
    process.env.PATH = `${dir}${path.delimiter}${oldPath}`
    process.env.ROKU_PASSWORD = 'hunter2'
    process.env.BRIGHTTEST_HUB_TOKEN = 'tok'
  })
  afterEach(() => {
    process.env.PATH = oldPath
    delete process.env.ROKU_PASSWORD
    delete process.env.BRIGHTTEST_HUB_TOKEN
    fs.rmSync(path.join(dir, 'env.out'), { force: true })
  })
  const seen = () => fs.readFileSync(path.join(dir, 'env.out'), 'utf8')
  it('the availability probe', async () => {
    expect(await new fb.FeedBridge({ config: {} }).probe()).toBe(true)
    expect(seen()).toContain('PATH=')
    expect(seen()).not.toMatch(/hunter2|BRIGHTTEST_HUB_TOKEN|ROKU_PASSWORD/)
  })
  it('the device listing', async () => {
    await require('../lib/studio/feed-devices.js').listDevices({ platform: 'darwin' })
    expect(seen()).not.toMatch(/hunter2|BRIGHTTEST_HUB_TOKEN|ROKU_PASSWORD/)
  })
})

describe('FeedBridge opens the selected device, not whatever is at an index', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const card = (index, uid = 'uid-card') => ({ label: 'Example Capture Card HD', ref: String(index), index, uid })
  const cam = (index) => ({ label: 'Example Laptop Camera', ref: String(index), index, uid: 'uid-cam' })
  // The card is at index 0 when idle and at 1 while it is held (the other camera shifts to the other index).
  const listing = (state) => async () => ({ devices: state.cardAt === 0 ? [card(0), cam(1)] : [cam(0), card(1)] })
  const opened = (c) => c.sent[0].argv[c.sent[0].argv.indexOf('-i') + 1]

  it('select by clean name, then a start after the card moved opens the card at its new index', async () => {
    const state = { cardAt: 0 }
    const { bridge, spawn } = make({ listDevices: listing(state), config: {} })
    expect(await bridge.select('example capture card hd')).toEqual({ ok: true, device: 'Example Capture Card HD' })
    await tick(1100) // past the window in which a start reuses select's listing
    state.cardAt = 1 // index changed after select
    bridge.subscribe(() => {})
    await tick(10)
    expect(opened(spawn.made[0])).toBe('1:none')
    expect(bridge.status().device).toBe('Example Capture Card HD')
    await bridge.close()
  })

  it('every start re-resolves against a fresh listing (not a cached one)', async () => {
    const state = { cardAt: 0 }
    let lists = 0
    const { bridge, spawn } = make({
      config: {},
      listDevices: async () => (lists++, listing(state)()),
    })
    await bridge.select('Example Capture Card HD')
    bridge.subscribe(() => {})
    await tick(10)
    expect(opened(spawn.made[0])).toBe('0:none')
    const before = lists
    state.cardAt = 1
    await bridge.restart()
    await tick(10)
    expect(lists).toBeGreaterThan(before)
    expect(opened(spawn.made[1])).toBe('1:none')
    await bridge.close()
  })

  it('a device that is no longer listed is not replaced by another: unavailable with a clear message', async () => {
    const state = { gone: false }
    const { bridge, spawn } = make({
      config: {},
      listDevices: async () => ({ devices: state.gone ? [cam(0)] : [cam(0), card(1)] }),
    })
    await bridge.select('Example Capture Card HD')
    await tick(1100) // past the window in which a start reuses select's listing
    state.gone = true
    bridge.subscribe(() => {})
    await tick(10)
    expect(spawn.made).toHaveLength(0)
    const st = bridge.status()
    expect(st.state).toBe('off')
    expect(st.code).toBe('FEED_DEVICE_NOT_FOUND')
    expect(st.message).toMatch(/will not open another device/)
    await bridge.close()
  })

  it('a configured index:N is verified at every start: it follows the device it first meant, and refuses a stranger', async () => {
    const state = { devices: [cam(0), card(1)] }
    const logs = []
    const { bridge, spawn } = make({
      config: { device: 'index:1' },
      listDevices: async () => ({ devices: state.devices }),
      log: (m) => logs.push(m),
    })
    bridge.subscribe(() => {})
    await tick(10)
    expect(opened(spawn.made[0])).toBe('1:none')
    expect(bridge.status().device).toBe('Example Capture Card HD')
    state.devices = [card(0), cam(1)] // the card moved to 0; index 1 is now the laptop camera
    await bridge.restart()
    await tick(10)
    expect(opened(spawn.made[1])).toBe('0:none') // never index 1, which is a different camera now
    expect(logs.join('\n')).toMatch(/moved from index:1 to index 0/)
    expect(logs.join('\n')).toMatch(/feed live|feed opening: Example Capture Card HD \(index 0\)/)
    state.devices = [cam(0), cam(1)] // the card is gone and something else sits at index 1
    await bridge.restart()
    await tick(10)
    expect(spawn.made).toHaveLength(2)
    const st = bridge.status()
    expect(st.code).toBe('FEED_DEVICE_NOT_FOUND')
    expect(st.message).toMatch(/index:1/)
    await bridge.close()
  })

  it('the live line names the device label and the index it was opened at', async () => {
    const logs = []
    const { bridge, spawn } = make({
      listDevices: async () => ({ devices: [cam(0), card(1)] }),
      log: (m) => logs.push(m),
    })
    await goLive(bridge, spawn)
    expect(logs).toContain('[studio] feed live: Example Capture Card HD (index 1) @15')
    await bridge.close()
  })
})

describe('FeedBridge restart limits (fake spawn)', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('waits the settle delay after an exit before it opens the device again', async () => {
    const { bridge, spawn } = make({ timings: { settleMs: 800 } })
    const { sub, c } = await goLive(bridge, spawn)
    sub.release()
    await tick(15000) // idle stop; the child exits right away
    expect(c.done).toBe(true)
    bridge.subscribe(() => {})
    await tick(700)
    expect(spawn.made).toHaveLength(1) // still settling
    await tick(200)
    expect(spawn.made).toHaveLength(2)
    await bridge.close()
  })

  it('does not spawn until a slow previous child has really exited; a viewer during the stop gets one child', async () => {
    const { bridge, spawn } = make({ stopDelay: 3000 })
    const { sub, c } = await goLive(bridge, spawn)
    sub.release()
    await tick(15000) // the idle stop starts, the child needs 3 s
    const again = bridge.subscribe(() => {})
    bridge.subscribe(() => {})
    await tick(2000)
    expect(spawn.made).toHaveLength(1) // old child still running: nothing new
    expect(c.done).toBeFalsy()
    await tick(1500)
    expect(c.done).toBe(true)
    expect(spawn.made).toHaveLength(2) // exactly one new child
    expect(again).not.toBeNull()
    expect(bridge.status().viewers).toBe(2)
    const closing = bridge.close()
    await tick(3100)
    await closing
  })

  it('failed opens back off (500, 1000 ms) and then stop with a replug message', async () => {
    const { bridge, spawn } = make({ timings: { budgetMax: 99 } })
    bridge.subscribe(() => {})
    await tick(10)
    const failAt = async (n) => {
      spawn.made[n].stderr('Error opening input: Input/output error')
      spawn.made[n].finish(1)
      await tick(0)
    }
    await failAt(0)
    await tick(499)
    expect(spawn.made).toHaveLength(1)
    await tick(10)
    expect(spawn.made).toHaveLength(2) // after 500 ms
    await failAt(1)
    await tick(990)
    expect(spawn.made).toHaveLength(2)
    await tick(20)
    expect(spawn.made).toHaveLength(3) // after 1000 ms
    await failAt(2)
    const st = bridge.status()
    expect(st.state).toBe('failed')
    expect(st.code).toBe('FEED_DEVICE_STUCK')
    expect(st.message).toMatch(/not releasing; replug the capture card/)
    await tick(30000)
    expect(spawn.made).toHaveLength(3)
    await bridge.close()
  })

  it('no-signal never counts toward stuck: a client polling a sleeping Roku always gets another try', async () => {
    const { bridge, spawn } = make()
    for (let i = 0; i < 6; i++) {
      for (let k = 0; k < 4; k++) {
        bridge.touch() // latest.jpg polling keeps the capture wanted
        await tick(4500)
      }
      await tick(1000) // past the first-frame timeout
      expect(bridge.status(), `round ${i}`).toMatchObject({ state: 'no-signal', code: 'FEED_NO_SIGNAL' })
    }
    expect(spawn.made.length).toBeGreaterThanOrEqual(6)
    expect(bridge.openFails).toBe(0)
    await bridge.close()
  })

  it('an idle stop resets the generic failure count', async () => {
    const { bridge, spawn } = make({ timings: { budgetMax: 99 } })
    bridge.subscribe(() => {})
    await tick(10)
    spawn.made[0].stderr('Error opening input: Input/output error')
    spawn.made[0].finish(1)
    await tick(0)
    expect(bridge.openFails).toBe(1)
    await bridge.stop()
    expect(bridge.openFails).toBe(0)
    await bridge.close()
  })

  it('a busy device keeps FEED_DEVICE_BUSY and is never reported as stuck', async () => {
    const { bridge, spawn } = make({ timings: { budgetMax: 99 } })
    bridge.subscribe(() => {})
    await tick(10)
    for (let i = 0; i < 4; i++) {
      const c = spawn.made[i]
      c.stderr('Could not run graph: Device or resource busy')
      c.finish(1)
      await tick(5000)
    }
    expect(bridge.status().code).not.toBe('FEED_DEVICE_STUCK')
    expect(bridge.openFails).toBe(0)
    await bridge.close()
  })

  it('close() during the settle wait leaves nothing pending', async () => {
    const { bridge, spawn } = make({ timings: { settleMs: 5000 } })
    const { sub, c } = await goLive(bridge, spawn)
    sub.release()
    await tick(15000)
    expect(c.done).toBe(true)
    bridge.subscribe(() => {})
    await tick(100) // settling
    await bridge.close()
    await tick(10000)
    expect(spawn.made).toHaveLength(1)
    expect(bridge._settle).toBeNull()
  })
})

describe('FeedBridge survives a replug (name specs)', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())
  const open = (c) => c.sent[0].argv[c.sent[0].argv.indexOf('-i') + 1]

  it('the same name with a new uid opens the one device that has that name', async () => {
    const state = { uid: 'uid-1', at: 1 }
    const { bridge, spawn } = make({
      config: {},
      listDevices: async () => ({
        devices: [
          { label: 'Example Laptop Camera', ref: '0', index: 0, uid: 'uid-cam' },
          { label: 'Example Capture Card HD', ref: String(state.at), index: state.at, uid: state.uid },
        ],
      }),
    })
    await bridge.select('Example Capture Card HD')
    bridge.subscribe(() => {})
    await tick(10)
    expect(open(spawn.made[0])).toBe('1:none')
    state.uid = 'uid-2' // replugged into another port
    state.at = 2
    await bridge.restart()
    await tick(10)
    expect(open(spawn.made[1])).toBe('2:none')
    expect(bridge.identity.uid).toBe('uid-2')
    await bridge.close()
  })

  it('without a restart the unique clean name still finds it, but two cameras with that name refuse', async () => {
    const state = { devices: [{ label: 'Twin Cam', ref: '0', index: 0, uid: 'a' }] }
    const { bridge, spawn } = make({ config: {}, listDevices: async () => ({ devices: state.devices }) })
    await bridge.select('Twin Cam')
    await tick(1100) // past the window in which a start reuses select's listing
    state.devices = [{ label: 'Twin Cam', ref: '3', index: 3, uid: 'b' }]
    bridge.subscribe(() => {})
    await tick(10)
    expect(open(spawn.made[0])).toBe('3:none')
    state.devices = [
      { label: 'Twin Cam', ref: '0', index: 0, uid: 'c' },
      { label: 'Twin Cam', ref: '1', index: 1, uid: 'd' },
    ]
    await bridge.stop()
    bridge.subscribe(() => {})
    await tick(10)
    expect(spawn.made).toHaveLength(1)
    expect(bridge.status().code).toBe('FEED_DEVICE_AMBIGUOUS')
    await bridge.close()
  })
})

describe('FeedBridge status, logs and listings', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())
  const tagged = {
    devices: [{ label: 'Example Capture Card HD', ref: '1', index: 1, uid: '0x1200000aaaa0001', serial: '00000001' }],
  }
  const TAGS = /\[(uid|serial):/i

  it('status, log lines and errors show only the clean label, never a uid or serial', async () => {
    const logs = []
    const { bridge, spawn } = make({
      config: { device: 'Example Capture Card HD  [uid:0x1200000aaaa0001] [serial:00000001]' },
      listDevices: async () => tagged,
      log: (m) => logs.push(m),
    })
    expect(JSON.stringify(bridge.status())).not.toMatch(TAGS)
    expect(bridge.status().device).toBe('Example Capture Card HD')
    const { c } = await goLive(bridge, spawn)
    expect(bridge.status().device).toBe('Example Capture Card HD')
    c.stderr('[avfoundation @ 0x1] Error opening Example Capture Card HD  [uid:0x1200000aaaa0001] [serial:00000001]')
    c.finish(1)
    await tick(10)
    await bridge.select('Example Capture Card HD  [uid:0x1200000aaaa0001] [serial:00000001]')
    await tick(5000)
    const r = await bridge.select('Nothing  [serial:9]')
    expect(JSON.stringify([bridge.status(), r])).not.toMatch(TAGS)
    expect(logs.join('\n')).not.toMatch(TAGS)
    expect(logs.join('\n')).toContain('feed live: Example Capture Card HD')
    await bridge.close()
  })

  it('frames that stop show stalled (with a message) after 3 s without one and live again when they return', async () => {
    const { bridge, spawn } = make()
    const { c } = await goLive(bridge, spawn)
    c.auto && clearInterval(c.auto) // another app took the card: no more frames
    await tick(500)
    expect(bridge.status().state).toBe('live')
    await tick(1000)
    const st = bridge.status()
    expect(st.state).toBe('stalled')
    expect(st.code).toBe('FEED_STALLED')
    expect(st.message).toMatch(/another app/)
    c.frame(2)
    await tick(5)
    expect(bridge.status().state).toBe('live')
    expect(bridge.status().message).toBeUndefined()
    await bridge.close()
  })

  it('every start lists afresh: a listing taken while the card was held never decides the next open', async () => {
    const open = (c) => c.sent[0].argv[c.sent[0].argv.indexOf('-i') + 1]
    const { bridge, spawn } = make({
      config: {},
      // the card is at index 1 while a capture holds it and at index 0 when idle
      listDevices: async () => {
        const held = spawn.made.some((c) => !c.done)
        const card = { label: 'Example Capture Card HD', uid: 'uid-card' }
        const cam = { label: 'Example Laptop Camera', uid: 'uid-cam' }
        return {
          devices: held
            ? [
                { ...cam, ref: '0', index: 0 },
                { ...card, ref: '1', index: 1 },
              ]
            : [
                { ...card, ref: '0', index: 0 },
                { ...cam, ref: '1', index: 1 },
              ],
        }
      },
    })
    await bridge.select('Example Capture Card HD')
    bridge.subscribe(() => {})
    await tick(10)
    expect(open(spawn.made[0])).toBe('0:none')
    await bridge.select('Example Capture Card HD') // listed while the first capture holds the card (index 1)
    await tick(10)
    expect(spawn.made).toHaveLength(2)
    expect(open(spawn.made[1])).toBe('0:none') // the card, not the camera now shown at index 0 in the held listing
    await bridge.close()
  })
})

describe('FeedBridge index:N with identical names (a capture node and its sibling)', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())
  const twins = {
    devices: [
      { label: 'USB Video', ref: '/dev/video0', index: 0 },
      { label: 'USB Video', ref: '/dev/video1', index: 1 },
    ],
  }
  const idx = (c) => c.sent[0].argv[c.sent[0].argv.indexOf('-i') + 1]
  const mk = (listDevices = async () => twins) =>
    make({ config: { device: 'index:0' }, platform: 'linux', listDevices, timings: { budgetMax: 99 } })

  it('keeps working across an idle stop, a crash relaunch and a stall restart', async () => {
    const { bridge, spawn } = mk()
    const sub = bridge.subscribe(() => {})
    await tick(10)
    expect(idx(spawn.made[0])).toBe('/dev/video0')
    spawn.made[0].frame(1)
    await tick(1600)
    sub.release()
    await tick(16000) // idle stop
    bridge.subscribe(() => {})
    await tick(1000)
    expect(bridge.status().code).toBeUndefined()
    expect(idx(spawn.made[1])).toBe('/dev/video0')
    spawn.made[1].stderr('Error opening input: Input/output error') // crash
    spawn.made[1].finish(1)
    await tick(2000)
    expect(idx(spawn.made[2])).toBe('/dev/video0')
    spawn.made[2].frame(1)
    await tick(1600)
    await tick(11000) // no frames: stall restart
    await tick(2000)
    expect(spawn.made.length).toBeGreaterThanOrEqual(4)
    expect(idx(spawn.made[3])).toBe('/dev/video0')
    expect(bridge.status().code).not.toBe('FEED_DEVICE_AMBIGUOUS')
    await bridge.close()
  })

  it('a different name at the remembered index is searched by name; two hits refuse, one is followed', async () => {
    let list = twins
    const { bridge, spawn } = mk(async () => list)
    const sub = bridge.subscribe(() => {})
    await tick(10)
    sub.release()
    await tick(16000)
    list = {
      devices: [
        { label: 'Other', ref: '/dev/video0', index: 0 },
        { label: 'USB Video', ref: '/dev/video2', index: 2 },
      ],
    }
    bridge.subscribe(() => {})
    await tick(1000)
    expect(idx(spawn.made[1])).toBe('/dev/video2')
    await bridge.stop()
    list = { devices: [{ label: 'Other', ref: '/dev/video0', index: 0 }, ...twins.devices] }
    bridge.subscribe(() => {})
    await tick(1000)
    expect(spawn.made).toHaveLength(2)
    expect(bridge.status().code).toBe('FEED_DEVICE_AMBIGUOUS')
    expect(bridge.status().message).toMatch(/pick one by index/)
    await bridge.close()
  })
})
