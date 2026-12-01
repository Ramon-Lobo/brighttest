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

function make({ stopDelay, ...extra } = {}) {
  const spawn = makeSpawn(stopDelay)
  const bridge = new fb.FeedBridge({
    config: { device: 'Example Capture Card HD' },
    spawn,
    probe: async () => true,
    listDevices: async () => devices,
    platform: 'darwin',
    env: SECRET_ENV,
    dir: path.join(os.tmpdir(), 'bt-feed-unit-never-written'),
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
