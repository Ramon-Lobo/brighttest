import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { PerfettoCapture } = require('../lib/studio/perfetto.js')

// Fake WebSocket the test opens by hand, so open timing is deterministic.
class FakeWS {
  static instances = []
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.closed = false
    FakeWS.instances.push(this)
  }
  open() {
    this.readyState = 1
    this.onopen && this.onopen()
  }
  close() {
    this.closed = true
    this.readyState = 3
    this.onclose && this.onclose()
  }
  drop() {
    this.readyState = 3
    this.onclose && this.onclose()
  }
}
FakeWS.OPEN = 1

describe('Perfetto generation counter', () => {
  let dir, savedWS, cap, posts, streams, realCreate
  beforeEach(() => {
    vi.useFakeTimers()
    FakeWS.instances = []
    savedWS = globalThis.WebSocket
    globalThis.WebSocket = FakeWS
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-pf-gen-'))
    streams = []
    realCreate = fs.createWriteStream
    fs.createWriteStream = (...a) => {
      const s = realCreate.apply(fs, a)
      streams.push(s)
      return s
    }
    posts = []
    cap = new PerfettoCapture({
      host: '127.0.0.1',
      dir,
      autoRestart: true,
      restartAttempts: 3,
      restartDelayMs: 2000,
      restartDeadlineMs: 60000,
    })
    cap._post = async (p) => {
      posts.push(p)
      return { ok: true, status: 200, text: '<channel>dev</channel>' }
    }
  })
  afterEach(async () => {
    await cap.stop()
    fs.createWriteStream = realCreate
    globalThis.WebSocket = savedWS
    vi.useRealTimers()
    await Promise.all(
      streams.map((s) =>
        s.closed || s.destroyed
          ? null
          : new Promise((r) => {
              s.once('close', r)
              s.destroy()
            }),
      ),
    )
    fs.rmSync(dir, { recursive: true, force: true })
  })

  async function startAndDrop() {
    const p = cap.start()
    FakeWS.instances[0].open()
    await p
    FakeWS.instances[0].drop()
    expect(cap.restarting).toBe(true)
  }

  it('stop during the restart delay makes no device call', async () => {
    await startAndDrop()
    await cap.stop()
    await vi.advanceTimersByTimeAsync(10000)
    expect(posts).toEqual([])
    expect(FakeWS.instances.length).toBe(1)
    expect(cap.restarting).toBe(false)
  })

  it('lease release during the restart delay makes no device call', async () => {
    await startAndDrop()
    cap.onLeaseReleased()
    await vi.advanceTimersByTimeAsync(10000)
    expect(posts).toEqual([])
    expect(FakeWS.instances.length).toBe(1)
    expect(cap.restarting).toBe(false)
  })

  it('stop while the restart enable is in flight does not reopen the stream', async () => {
    let release
    cap._post = (p) => {
      posts.push(p)
      return new Promise((r) => {
        release = () => r({ ok: true, status: 200, text: '<channel>dev</channel>' })
      })
    }
    await startAndDrop()
    await vi.advanceTimersByTimeAsync(2000)
    expect(posts.length).toBe(1)
    await cap.stop()
    release()
    await vi.advanceTimersByTimeAsync(10000)
    expect(posts.length).toBe(1)
    expect(FakeWS.instances.length).toBe(1)
  })

  it('stop while the socket is still opening closes the late socket and ends the file stream', async () => {
    const p = cap.start()
    const ws = FakeWS.instances[0]
    await cap.stop()
    ws.open()
    await p
    expect(ws.closed).toBe(true)
    expect(cap.socket).toBe(null)
    expect(streams[0].writableEnded).toBe(true)
  })

  it('stop ends the file stream', async () => {
    const p = cap.start()
    FakeWS.instances[0].open()
    await p
    expect(streams[0].writableEnded).toBe(false)
    await cap.stop()
    expect(streams[0].writableEnded).toBe(true)
    expect(FakeWS.instances[0].closed).toBe(true)
  })

  it('a restart that completes still reopens the stream', async () => {
    await startAndDrop()
    await vi.advanceTimersByTimeAsync(2000)
    expect(posts.length).toBe(1)
    FakeWS.instances[1].open()
    await vi.advanceTimersByTimeAsync(0)
    expect(cap.tracing).toBe(true)
  })
})
