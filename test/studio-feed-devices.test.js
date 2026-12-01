import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createRequire } from 'node:module'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
process.env.BRIGHTTEST_CACHE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-feed-cache-')), 'devices.json')
const fd = require('../lib/studio/feed-devices.js')
const studio = require('../lib/studio/server.js')
const { loadConfig } = require('../lib/config.js')

const fx = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', 'feed', n), 'utf8')

describe('parsers', () => {
  it('avfoundation: video block only, with indexes', () => {
    expect(fd.parseAvfoundation(fx('avfoundation.txt'))).toEqual([
      { label: 'FaceTime HD Camera', ref: '0', index: 0 },
      { label: 'Example Capture Card HD', ref: '1', index: 1 },
      { label: 'Capture screen 0', ref: '2', index: 2 },
    ])
  })
  it('avfoundation: non-ASCII names and inner spaces', () => {
    expect(fd.parseAvfoundation(fx('avfoundation-nonascii.txt')).map((d) => d.label)).toEqual([
      'Caméra intégrée',
      '采集卡 Pro  2',
    ])
  })
  it('avfoundation: a trailing [uid:...] suffix is dropped, video block only', () => {
    expect(fd.parseAvfoundation(fx('avfoundation-uid.txt'))).toEqual([
      { label: 'FaceTime HD Camera', ref: '0', index: 0 },
      { label: 'Example Phone Camera', ref: '1', index: 1 },
      { label: 'Example Phone Desk View Camera', ref: '2', index: 2 },
      { label: 'Example Capture Card HD', ref: '3', index: 3 },
      { label: 'Capture screen 0', ref: '4', index: 4 },
    ])
  })
  it('dshow: heading style, alternative names skipped, audio excluded', () => {
    expect(fd.parseDshow(fx('dshow.txt')).map((d) => d.label)).toEqual(['Integrated Camera', 'Example Capture Card HD'])
  })
  it('dshow: typed style keeps video only', () => {
    expect(fd.parseDshow(fx('dshow-typed.txt')).map((d) => d.label)).toEqual(['Example Capture Card HD'])
  })
  it('v4l2 sysfs: only video<1-2 digits>, sorted by number, spaces kept', () => {
    expect(fd.v4l2FromText(fx('v4l2-sysfs.txt'))).toEqual([
      { label: 'Integrated Camera', ref: '/dev/video0', index: 0 },
      { label: 'Integrated Camera', ref: '/dev/video1', index: 1 },
      { label: 'Example Capture Card HD', ref: '/dev/video2', index: 2 },
      { label: 'Capture Card  with spaces', ref: '/dev/video10', index: 10 },
    ])
  })
  it('empty listings give empty lists', () => {
    expect(fd.parseAvfoundation(fx('empty.txt'))).toEqual([])
    expect(fd.parseDshow('')).toEqual([])
    expect(fd.parseV4l2([])).toEqual([])
    expect(fd.parseAvfoundation(undefined)).toEqual([])
  })
})

describe('validateSpec', () => {
  it.each(['Example Capture Card HD', 'Caméra', 'index:0', 'index:63'])('accepts %s', (s) =>
    expect(fd.validateSpec(s).ok).toBe(true),
  )
  it.each([
    ['URL', 'rtsp://user:pw@10.0.0.1/x'],
    ['http', 'a://b'],
    ['double quote', 'a"b'],
    ['single quote', "a'b"],
    ['backtick', 'a`b'],
    ['colon', '0:none'],
    ['newline', 'a\nb'],
    ['NUL', 'a\u0000b'],
    ['DEL', 'a\u007fb'],
    ['empty', ''],
    ['blank', '   '],
    ['too long', 'x'.repeat(129)],
    ['index 64', 'index:64'],
    ['index 100', 'index:100'],
    ['non-string', 7],
    ['null', null],
  ])('refuses %s', (_n, s) => expect(fd.validateSpec(s)).toEqual({ ok: false, code: 'FEED_SPEC_INVALID' }))
  it('accepts a 128-character name', () => expect(fd.validateSpec('x'.repeat(128)).ok).toBe(true))
})

describe('resolveDevice', () => {
  const list = fd.parseAvfoundation(fx('avfoundation.txt'))
  it('exact name', () =>
    expect(fd.resolveDevice('Example Capture Card HD', list)).toEqual({ ref: '1', label: 'Example Capture Card HD' }))
  it('index', () => expect(fd.resolveDevice('index:2', list).ref).toBe('2'))
  it('no fallback: partial, case-different or missing names are not found', () => {
    for (const s of ['Example Capture', 'example capture card hd', 'Other', 'index:9'])
      expect(fd.resolveDevice(s, list)).toEqual({ code: 'FEED_DEVICE_NOT_FOUND' })
  })
  it('duplicate names are ambiguous, not guessed', () => {
    expect(fd.resolveDevice('Integrated Camera', fd.v4l2FromText(fx('v4l2-sysfs.txt')))).toEqual({
      code: 'FEED_DEVICE_AMBIGUOUS',
    })
  })
  it('a clean label from a uid-suffixed listing resolves; the printed suffix form does not', () => {
    const l = fd.parseAvfoundation(fx('avfoundation-uid.txt'))
    expect(fd.resolveDevice('FaceTime HD Camera', l)).toEqual({ ref: '0', label: 'FaceTime HD Camera' })
    expect(fd.resolveDevice('FaceTime', l)).toEqual({ code: 'FEED_DEVICE_NOT_FOUND' })
    expect(fd.resolveDevice('FaceTime HD Camera  [uid:1FD4B3A2-0000-4C11-9E55-AAAAAAAAAAAA]', l)).toEqual({
      code: 'FEED_SPEC_INVALID',
    })
  })
  it('duplicate clean labels stay ambiguous (index still works)', () => {
    const l = fd.parseAvfoundation(fx('avfoundation-uid-dup.txt'))
    expect(l.map((d) => d.label)).toEqual(['Example Capture Card HD', 'Example Capture Card HD'])
    expect(fd.resolveDevice('Example Capture Card HD', l)).toEqual({ code: 'FEED_DEVICE_AMBIGUOUS' })
    expect(fd.resolveDevice('index:1', l).ref).toBe('1')
  })
  it('invalid spec and empty list', () => {
    expect(fd.resolveDevice('a://b', list)).toEqual({ code: 'FEED_SPEC_INVALID' })
    expect(fd.resolveDevice('x', [])).toEqual({ code: 'FEED_DEVICE_NOT_FOUND' })
  })
})

describe('listDevices', () => {
  it('uses the platform command and parses stderr', async () => {
    const calls = []
    const r = await fd.listDevices({
      platform: 'darwin',
      run: async (a) => {
        calls.push(a)
        return fx('avfoundation.txt')
      },
    })
    expect(r.devices).toHaveLength(3)
    expect(calls[0]).toContain('avfoundation')
    const w = await fd.listDevices({
      platform: 'win32',
      run: async (a) => {
        calls.push(a)
        return fx('dshow.txt')
      },
    })
    expect(w.devices).toHaveLength(2)
    expect(calls[1]).toContain('dshow')
  })
  // The fake ffmpeg is a shell shim and Windows cannot ignore a termination request, so this is a POSIX-only check.
  it.skipIf(process.platform === 'win32')(
    'an ffmpeg that ignores SIGTERM is killed and the listing returns with a note',
    async () => {
      const bin = path.join(__dirname, 'fixtures', 'fake-ffmpeg', 'ffmpeg')
      const t0 = Date.now()
      const r = await fd.listDevices({
        platform: 'darwin',
        run: (a) => fd.defaultRun([...a, '--mode', 'hang'], { bin, timeoutMs: 800 }),
      })
      expect(r).toEqual({ devices: [], note: 'ffmpeg did not answer in time' })
      expect(Date.now() - t0).toBeLessThan(4000)
    },
    8000,
  )
  it('linux reads sysfs and does not run ffmpeg', async () => {
    const fsImpl = {
      readdirSync: () => ['video0', 'video2', 'v4l-subdev0'],
      readFileSync: (p) => (p.includes('video2') ? 'Example Capture Card HD\n' : 'Cam\n'),
    }
    const r = await fd.listDevices({
      platform: 'linux',
      run: () => {
        throw new Error('must not run')
      },
      fsImpl,
    })
    expect(r.devices.map((d) => d.ref)).toEqual(['/dev/video0', '/dev/video2'])
    expect(r.devices[1].label).toBe('Example Capture Card HD')
  })
  it('missing ffmpeg is a note, not an error', async () => {
    const r = await fd.listDevices({
      platform: 'darwin',
      run: async () => {
        throw Object.assign(new Error('x'), { code: 'ENOENT' })
      },
    })
    expect(r).toEqual({ devices: [], note: 'ffmpeg not found on PATH' })
  })
  it('other failures and unsupported platforms give a note', async () => {
    expect(
      (
        await fd.listDevices({
          platform: 'darwin',
          run: async () => {
            throw new Error('boom')
          },
        })
      ).note,
    ).toMatch(/could not list/)
    expect((await fd.listDevices({ platform: 'freebsd' })).note).toMatch(/not supported/)
  })
  it('missing sysfs gives an empty list', async () => {
    const fsImpl = {
      readdirSync: () => {
        throw new Error('ENOENT')
      },
      readFileSync: () => '',
    }
    expect(await fd.listDevices({ platform: 'linux', fsImpl })).toEqual({ devices: [] })
  })
})

describe('config studio.feed', () => {
  let dir
  const load = (feed, extra = {}) => {
    fs.writeFileSync(
      path.join(dir, 'brighttest.json'),
      JSON.stringify({ studio: feed === undefined ? undefined : { feed }, ...extra }),
    )
    return loadConfig(dir)
  }
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-feed-cfg-'))
  })
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))
  it('absent key changes nothing', () => expect(load(undefined).studio).toBeUndefined())
  it('applies defaults', () =>
    expect(load({ device: 'Example Capture Card HD' }).studio.feed).toEqual({
      device: 'Example Capture Card HD',
      fps: 15,
      width: 1280,
      quality: 5,
    }))
  it('keeps valid values', () =>
    expect(load({ device: 'index:1', fps: 30, width: 1920, quality: 2 }).studio.feed).toEqual({
      device: 'index:1',
      fps: 30,
      width: 1920,
      quality: 2,
    }))
  it.each([
    [{ device: 'rtsp://h/x' }],
    [{ device: 'a"b' }],
    [{ device: 'a\nb' }],
    [{ device: 5 }],
    [{ fps: 0 }],
    [{ fps: 31 }],
    [{ fps: 1.5 }],
    [{ width: 100 }],
    [{ width: 4000 }],
    [{ quality: 1 }],
    [{ quality: 16 }],
    [{ quality: '5' }],
    ['text'],
    [[1]],
  ])('bad block %j warns and disables, no throw', (feed) => {
    const c = load(feed)
    expect(c.studio.feed).toBeUndefined()
    expect(c.studio.feedWarning).toMatch(/studio\.feed .*disabled/)
  })
})

describe('GET /api/feed/devices', () => {
  let server,
    port,
    root,
    calls = 0,
    release
  const gate = () =>
    new Promise((r) => {
      release = r
    })
  const get = (host) =>
    new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: '/api/feed/devices', headers: host ? { Host: host } : {} }, (res) => {
          let b = ''
          res.on('data', (c) => (b += c))
          res.on('end', () => resolve({ status: res.statusCode, body: b }))
        })
        .on('error', reject)
    })
  const closeServer = (s) =>
    new Promise((r) => {
      s.close(() => r())
      if (s.closeAllConnections) s.closeAllConnections()
    })
  const lines = []
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-feed-srv-'))
    server = await studio.start({
      port: 0,
      rootDir: root,
      processGuards: false,
      cfg: {
        studio: { feedWarning: 'studio.feed fps must be an integer from 1 to 30; the capture bridge is disabled' },
      },
      leaseOpts: {
        log: (l) => lines.push(l),
        acquireOpts: { dir: path.join(root, 'lease'), timers: false, identity: {} },
      },
      feedList: async () => {
        calls++
        await gate()
        return { devices: fd.parseAvfoundation(fx('avfoundation.txt')) }
      },
    })
    port = server.address().port
  })
  afterAll(async () => {
    await closeServer(server)
    fs.rmSync(root, { recursive: true, force: true })
  })
  it('prints studio.feedWarning once at startup', () => {
    expect(lines.filter((l) => l.includes('capture bridge is disabled'))).toHaveLength(1)
  })
  it('concurrent cold requests share one listing run; labels only; later requests hit the cache', async () => {
    const a = get()
    const b = get()
    await new Promise((r) => setTimeout(r, 50))
    expect(calls).toBe(1)
    release()
    const [ra, rb] = await Promise.all([a, b])
    for (const r of [ra, rb]) {
      expect(r.status).toBe(200)
      expect(JSON.parse(r.body)).toEqual({
        devices: [{ label: 'FaceTime HD Camera' }, { label: 'Example Capture Card HD' }, { label: 'Capture screen 0' }],
      })
    }
    await get()
    expect(calls).toBe(1)
  })
  it('makes no Roku request: Studio here has no device target', async () => {
    // No --host and no cached device: there is no Roku the route could reach (the route code imports no device module).
    expect(server.sim).toBeUndefined()
    expect(
      JSON.parse(
        (
          await new Promise((resolve) =>
            http.get({ host: '127.0.0.1', port, path: '/api/device' }, (res) => {
              let b = ''
              res.on('data', (c) => (b += c))
              res.on('end', () => resolve({ body: b }))
            }),
          )
        ).body,
      ).connected,
    ).toBeFalsy()
  })
  it('refuses a non-loopback Host', async () => {
    expect((await get('rebind.example:1')).status).toBe(403)
  })
})
