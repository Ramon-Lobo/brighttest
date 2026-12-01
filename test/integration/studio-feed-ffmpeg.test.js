import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Real ffmpeg, synthetic source (the internal input override; not reachable from config, CLI or HTTP): 1280x720 at
// 15 fps reaches the bridge as separate JPEGs. Skipped when ffmpeg is not on PATH.
const require = createRequire(import.meta.url)
const { FeedBridge } = require('../../lib/studio/feed-bridge.js')
const { ffmpegAvailable } = require('../../lib/e2e/video.js')
const d = ffmpegAvailable() ? describe : describe.skip
if (!ffmpegAvailable()) console.log('studio-feed-ffmpeg integration skipped: ffmpeg not found on PATH')

d('capture bridge with real ffmpeg', () => {
  it('delivers 10 live frames of a testsrc 1280x720 @15 within 3 s of going live', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-feed-real-'))
    const bridge = new FeedBridge({
      config: { device: 'testsrc', fps: 15, width: 1280, quality: 5 },
      inputOverride: ['-re', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=15'],
      dir,
    })
    const frames = []
    let t0 = 0
    const sub = bridge.subscribe((buf) => {
      if (!t0) t0 = Date.now()
      frames.push(buf)
    })
    try {
      const end = Date.now() + 15000
      while (frames.length < 10 && Date.now() < end) await new Promise((r) => setTimeout(r, 20))
      expect(frames.length).toBeGreaterThanOrEqual(10)
      expect(Date.now() - t0).toBeLessThan(3000)
      for (const f of frames) {
        expect([...f.subarray(0, 2)]).toEqual([0xff, 0xd8])
        expect([...f.subarray(-2)]).toEqual([0xff, 0xd9])
      }
    } finally {
      sub.release()
      await bridge.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 30000)
})
