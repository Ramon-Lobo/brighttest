import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import { spawn, execFileSync } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Capture bridge with a fake ffmpeg (test/fixtures/fake-ffmpeg): frames reach several viewers and the latest-frame
// route, and no ffmpeg or guard process outlives its viewers, Studio's close, or a SIGKILL of Studio. POSIX only
// (the fake ffmpeg is a shell shim); no Roku and no capture card are involved.
const require = createRequire(import.meta.url)
const repo = path.resolve(__dirname, '../..')
const studio = require('../../lib/studio/server.js')
const fb = require('../../lib/studio/feed-bridge.js')
const d = process.platform === 'win32' ? describe.skip : describe
const FAKE = path.join(repo, 'test/fixtures/fake-ffmpeg/ffmpeg')
const FAST = { splashMs: 200, graceMs: 600, stallMs: 3000, firstFrameMs: 3000, restartDelayMs: 100 }

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}
const until = async (fn, ms) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return false
}
const records = (dir) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))

let tmp
const servers = []
const stray = []
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-feed-int-'))
})
afterEach(async () => {
  for (const s of servers.splice(0)) await closeServer(s)
  for (const p of stray.splice(0)) {
    try {
      process.kill(p, 'SIGKILL')
    } catch {
      /* gone */
    }
  }
})
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

const closeServer = (s) =>
  new Promise((r) => {
    s.close(() => r())
    if (s.closeAllConnections) s.closeAllConnections()
  })

async function boot(mode = 'ok', extra = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, 'case-'))
  const server = await studio.start({
    port: 0,
    rootDir: dir,
    processGuards: false,
    cfg: { studio: { feed: { device: 'Fake Cam', fps: 30, width: 320, quality: 5 } } },
    leaseOpts: { acquireOpts: { dir: path.join(dir, 'lease'), timers: false, identity: {} } },
    feedFfmpegPath: FAKE,
    feedInputOverride: ['--mode', mode],
    feedDir: path.join(dir, 'feed'),
    feedTimings: FAST,
    ...extra,
  })
  servers.push(server)
  return { server, port: server.address().port, feedDir: path.join(dir, 'feed') }
}

// A streaming client: counts multipart parts and can be closed.
function viewer(port) {
  const v = { parts: 0, status: 0, ended: false }
  v.ready = new Promise((resolve) => {
    v.req = http.get({ host: '127.0.0.1', port, path: '/api/feed.mjpg' }, (res) => {
      v.status = res.statusCode
      v.type = res.headers['content-type']
      let text = ''
      res.on('data', (c) => {
        text += c.toString('latin1')
        v.parts = (text.match(/--btframe/g) || []).length
      })
      res.on('end', () => (v.ended = true))
      res.on('error', () => {})
      resolve(v)
    })
    v.req.on('error', () => resolve(v))
  })
  v.close = () => v.req.destroy()
  return v
}
const getJson = (port, p, method = 'GET', body) =>
  new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: p, method, headers: body ? { 'content-type': 'application/json' } : {} },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
      },
    )
    req.on('error', reject)
    req.end(body ? JSON.stringify(body) : undefined)
  })

d('capture bridge with a fake ffmpeg', () => {
  it('serves two viewers and the latest frame, then leaves no child after the last viewer goes', async () => {
    const { port, feedDir } = await boot()
    const a = viewer(port)
    const b = viewer(port)
    await Promise.all([a.ready, b.ready])
    expect(a.status).toBe(200)
    expect(a.type).toContain('multipart/x-mixed-replace')
    expect(await until(() => a.parts >= 3 && b.parts >= 3, 5000)).toBe(true)
    const rec = records(feedDir)
    expect(rec).toHaveLength(1)
    expect(alive(rec[0].ffmpegPid)).toBe(true)

    const latest = await getJson(port, '/api/feed/latest.jpg')
    expect(latest.status).toBe(200)
    expect(latest.headers['content-type']).toBe('image/jpeg')
    expect([...latest.body.subarray(0, 2)]).toEqual([0xff, 0xd8])
    expect(Number(latest.headers['x-frame-age-ms'])).toBeGreaterThanOrEqual(0)

    const st = JSON.parse((await getJson(port, '/api/feed/status')).body)
    expect(st).toMatchObject({ state: 'live', viewers: 2, device: 'Fake Cam' })
    expect(JSON.stringify(st)).not.toMatch(/ffmpeg|argv|\/dev\//)

    a.close()
    b.close()
    // The latest.jpg call above keeps it warm for the grace period; then guard and ffmpeg are gone (well under 15 s + 4 s).
    expect(await until(() => !alive(rec[0].ffmpegPid) && !alive(rec[0].guardPid), 4000)).toBe(true)
    expect(records(feedDir)).toEqual([])
    expect(JSON.parse((await getJson(port, '/api/feed/status')).body).state).toBe('off')
  }, 30000)

  it('refuses a fifth viewer with 429 FEED_BUSY', async () => {
    const { port } = await boot()
    const vs = [1, 2, 3, 4].map(() => viewer(port))
    await Promise.all(vs.map((v) => v.ready))
    expect(vs.every((v) => v.status === 200)).toBe(true)
    const r = await getJson(port, '/api/feed.mjpg')
    expect(r.status).toBe(429)
    expect(JSON.parse(r.body)).toEqual({ code: 'FEED_BUSY' })
    vs.forEach((v) => v.close())
  }, 30000)

  it('Studio close leaves no child', async () => {
    const { server, port, feedDir } = await boot()
    const v = viewer(port)
    await v.ready
    expect(await until(() => v.parts >= 2, 5000)).toBe(true)
    const [rec] = records(feedDir)
    servers.splice(servers.indexOf(server), 1)
    await closeServer(server)
    expect(await until(() => !alive(rec.ffmpegPid) && !alive(rec.guardPid), 5000)).toBe(true)
  }, 30000)

  it('reports no-signal as 503 with a code and a crash-looping device as failed', async () => {
    const quiet = await boot('no-signal', { feedTimings: { ...FAST, firstFrameMs: 400 } })
    const r = await getJson(quiet.port, '/api/feed/latest.jpg')
    expect(r.status).toBe(503)
    expect(JSON.parse(r.body)).toEqual({ code: 'FEED_NO_SIGNAL' })
    expect(await until(async () => records(quiet.feedDir).length === 0, 3000)).toBe(true)

    const busy = await boot('busy')
    const v = viewer(busy.port)
    await v.ready
    const status = async () => JSON.parse((await getJson(busy.port, '/api/feed/status')).body)
    let st = await status()
    for (let i = 0; i < 100 && st.state !== 'failed'; i++) {
      await new Promise((r) => setTimeout(r, 100))
      st = await status()
    }
    expect(st).toMatchObject({ state: 'failed', code: 'FEED_DEVICE_BUSY' })
    expect(await until(() => v.ended, 2000)).toBe(true)
    const rb = await getJson(busy.port, '/api/feed.mjpg')
    expect(rb.status).toBe(503)
    expect(JSON.parse(rb.body)).toEqual({ code: 'FEED_DEVICE_BUSY' })
  }, 30000)

  it('answers 503 with a code, not an empty 200, when the device is not configured', async () => {
    const { port } = await boot('ok', { cfg: {} })
    const r = await getJson(port, '/api/feed.mjpg')
    expect(r.status).toBe(503)
    expect(JSON.parse(r.body)).toEqual({ code: 'FEED_NOT_CONFIGURED' })
  }, 30000)

  it('keeps the newest stderr lines of a chatty ffmpeg (no lifetime cap that drops the final error)', async () => {
    const child = spawn(process.execPath, [path.join(repo, 'lib/studio/feed-guard.js')], {
      stdio: ['ignore', 'pipe', 'ignore', 'ipc'],
      env: { PATH: process.env.PATH },
    })
    stray.push(child.pid)
    const lines = []
    child.on('message', (m) => m.type === 'stderr' && lines.push(m.line))
    const exited = new Promise((r) => child.on('exit', r))
    child.send({ type: 'start', argv: ['--mode', 'chatty'], ffmpegPath: FAKE })
    await exited
    expect(lines[lines.length - 1]).toBe('last-line')
    expect(lines.length).toBeLessThanOrEqual(64)
  }, 30000)

  it('relays a final stderr line that has no trailing newline', async () => {
    const child = spawn(process.execPath, [path.join(repo, 'lib/studio/feed-guard.js')], {
      stdio: ['ignore', 'pipe', 'ignore', 'ipc'],
      env: { PATH: process.env.PATH },
    })
    stray.push(child.pid)
    const lines = []
    child.on('message', (m) => m.type === 'stderr' && lines.push(m.line))
    const exited = new Promise((r) => child.on('exit', r))
    child.send({ type: 'start', argv: ['--mode', 'partial'], ffmpegPath: FAKE })
    await exited
    expect(lines).toEqual(['no newline at the end'])
  }, 30000)

  it('selects a listed device and refuses a bad or unknown one', async () => {
    const { port } = await boot('ok', {
      feedList: async () => ({ devices: [{ label: 'Fake Cam', ref: '0', index: 0 }] }),
    })
    expect((await getJson(port, '/api/feed/select', 'POST', { device: 'a://b' })).status).toBe(400)
    expect((await getJson(port, '/api/feed/select', 'POST', { device: 'Nope' })).status).toBe(404)
    expect((await getJson(port, '/api/feed/select', 'POST', { device: 'Fake Cam' })).status).toBe(200)
    expect((await getJson(port, '/api/feed/restart', 'POST', {})).status).toBe(200)
  }, 30000)

  it('startup sweep kills a planted leftover only when its command name is exactly ffmpeg', async () => {
    const bin = fs.mkdtempSync(path.join(tmp, 'bin-'))
    const sleepBin = execFileSync('which', ['sleep'], { encoding: 'utf8' }).trim()
    fs.copyFileSync(sleepBin, path.join(bin, 'ffmpeg'))
    fs.chmodSync(path.join(bin, 'ffmpeg'), 0o755)
    const named = spawn(path.join(bin, 'ffmpeg'), ['60'], { stdio: 'ignore' })
    const other = spawn(sleepBin, ['60'], { stdio: 'ignore' })
    stray.push(named.pid, other.pid)
    const feedDir = fs.mkdtempSync(path.join(tmp, 'feed-'))
    const plant = (studioPid, pid) =>
      fs.writeFileSync(
        path.join(feedDir, `${studioPid}.json`),
        JSON.stringify({ guardPid: 1, ffmpegPid: pid, studioPid, startedAt: Date.now() }),
      )
    plant(2147483001, named.pid) // a Studio pid that is not running
    plant(2147483002, other.pid)
    // The two lookups the sweep relies on, asserted first so a platform difference shows up precisely.
    expect(await fb.commandName(named.pid)).toBe('ffmpeg')
    expect(await fb.commandName(other.pid)).toBe('sleep')
    expect(Math.abs((await fb.startTime(named.pid)) - Date.now())).toBeLessThan(5000)
    expect(await fb.sweepLeftovers({ dir: feedDir })).toBe(1)
    expect(await until(() => !alive(named.pid), 3000)).toBe(true)
    expect(alive(other.pid)).toBe(true)
    expect(fs.readdirSync(feedDir)).toEqual([])
  }, 30000)

  it('SIGKILL of Studio leaves no ffmpeg within 5 s', async () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'kill-'))
    const feedDir = path.join(dir, 'feed')
    const script = `
const studio = require(${JSON.stringify(path.join(repo, 'lib/studio/server.js'))})
studio.start({ port: 0, rootDir: ${JSON.stringify(dir)}, processGuards: false,
  cfg: { studio: { feed: { device: 'Fake Cam', fps: 30, width: 320, quality: 5 } } },
  leaseOpts: { acquireOpts: { dir: ${JSON.stringify(path.join(dir, 'lease'))}, timers: false, identity: {} } },
  feedFfmpegPath: ${JSON.stringify(FAKE)}, feedInputOverride: ['--mode', 'ok'], feedDir: ${JSON.stringify(feedDir)},
  feedTimings: ${JSON.stringify(FAST)} }).then((s) => console.log('PORT ' + s.address().port))
`
    const child = spawn(process.execPath, ['-e', script], {
      env: { PATH: process.env.PATH, HOME: dir, BRIGHTTEST_CACHE: path.join(dir, 'devices.json') },
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    stray.push(child.pid)
    const port = await new Promise((resolve, reject) => {
      let out = ''
      child.stdout.on('data', (b) => {
        out += b
        const m = /PORT (\d+)/.exec(out)
        if (m) resolve(Number(m[1]))
      })
      setTimeout(() => reject(new Error('studio did not start')), 15000)
    })
    const v = viewer(port)
    await v.ready
    expect(await until(() => v.parts >= 2, 5000)).toBe(true)
    const [rec] = records(feedDir)
    stray.push(rec.ffmpegPid, rec.guardPid)
    expect(alive(rec.ffmpegPid)).toBe(true)
    process.kill(child.pid, 'SIGKILL')
    expect(await until(() => !alive(rec.ffmpegPid) && !alive(rec.guardPid), 5000)).toBe(true)
    v.close()
  }, 40000)
})
