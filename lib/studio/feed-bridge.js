'use strict'
// Studio capture bridge: one supervised, bounded ffmpeg child that reads a local capture device and serves its frames.
// ffmpeg writes JPEG frames to stdout (through feed-guard.js, which stops it when Studio dies); Node splits them, keeps
// the latest one and fans it out. No device lease, no Roku call, no secret in the child's environment.
const { spawn: nodeSpawn, execFile } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const {
  listDevices: defaultListDevices,
  resolveDevice,
  resolveIdentity,
  validateSpec,
  scrubEnv,
} = require('./feed-devices')

// Small deviations from the design: the bridge runs its own `ffmpeg -version` probe (async, scrubbed environment,
// honours the injected ffmpeg path) instead of lib/e2e/video.js ffmpegAvailable() (sync, inherits the environment); and
// select() only records the session choice and restarts a bridge that is running or waiting, it never starts one from
// off (the next viewer or latest.jpg request does).
const GUARD_PATH = path.join(__dirname, 'feed-guard.js')
const MAX_FRAME = 4 * 1024 * 1024
const MAX_VIEWERS = 4
const DEFAULTS = { fps: 15, width: 1280, quality: 5 }
const TIMINGS = {
  splashMs: 1500, // frames this long after the first one are the card's splash and are dropped
  stallMs: 10000, // no frame while live
  firstFrameMs: 15000, // no frame after spawn
  graceMs: 15000, // stop this long after the last consumer
  restartDelayMs: 500,
  budgetWindowMs: 60000,
  budgetMax: 3,
  stopWaitMs: 4000,
  settleMs: 750, // after a child exits, wait this long before the device is opened again
  maxBackoffMs: 8000, // restart delay doubles per consecutive failed open, up to this
  quietMs: 3000, // no frame this long while live: the state says stalled (the child is restarted at stallMs)
  openFailMax: 3, // consecutive failed opens before the bridge stops and asks for a replug
}
const MESSAGES = {
  FEED_DEVICE_AMBIGUOUS: 'Two devices have the same name; pick one by index (index:<n>).',
  FEED_STALLED: 'No frames from the capture card; another app may be using it. Studio restarts the capture.',
  FEED_DEVICE_STUCK: 'The capture device is not releasing; replug the capture card, then retry.',
  FEED_DEVICE_NOT_FOUND:
    'The selected capture device is not listed any more. Studio will not open another device; check the cable and pick it again.',
}
// Machine tags ffmpeg prints after a device name; they never go to a log line, status or error.
const TAG_RE_G = /\s*\[(?:uid|serial):[^\]]*\]/gi
const RING_LINES = 64
const RING_CHARS = 512
// Splits a byte stream of concatenated JPEGs. 0xFF in entropy data is stuffed (FF 00), so FF D9 only ends an image.
class JpegSplitter {
  constructor({ onFrame, onOversize, max = MAX_FRAME } = {}) {
    this.onFrame = onFrame || (() => {})
    this.onOversize = onOversize || (() => {})
    this.max = max
    this.buf = Buffer.alloc(0)
    this.scan = 0 // where the end-marker search resumes
  }
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    for (;;) {
      const start = this.buf.indexOf(Buffer.from([0xff, 0xd8]))
      if (start < 0) {
        this.buf = this.buf.length ? this.buf.subarray(this.buf.length - 1) : this.buf // keep a possible lone 0xFF
        this.scan = 0
        return
      }
      if (start > 0) {
        this.buf = this.buf.subarray(start)
        this.scan = 0
      }
      const from = Math.max(2, this.scan)
      const end = this.buf.indexOf(Buffer.from([0xff, 0xd9]), from)
      if (end < 0) {
        if (this.buf.length > this.max) {
          this.buf = Buffer.alloc(0)
          this.scan = 0
          this.onOversize()
        } else this.scan = Math.max(2, this.buf.length - 1)
        return
      }
      const frame = Buffer.from(this.buf.subarray(0, end + 2))
      this.buf = this.buf.subarray(end + 2)
      this.scan = 0
      if (frame.length > this.max) this.onOversize()
      else this.onFrame(frame)
    }
  }
}

function classify(lines) {
  const text = lines.join('\n')
  if (/not authorized|authori[sz]ation|permission denied/i.test(text)) return 'FEED_PERMISSION'
  if (/busy|could not run graph|ebusy|in use by/i.test(text)) return 'FEED_DEVICE_BUSY'
  if (/is not supported by the device|unsupported|supported modes|requested.*size|framerate.*not supported/i.test(text))
    return 'FEED_MODE_UNSUPPORTED'
  if (/no such (file|device)|could not find (video )?device|not found/i.test(text)) return 'FEED_DEVICE_NOT_FOUND'
  return 'FEED_EXITED'
}

// avfoundation lists supported modes as `1280x720@[15.000000 30.000000]fps`; the first mode that reaches `fps`.
function pickModeFps(lines, fps) {
  for (const l of lines) {
    const m = /\d+x\d+@\[([\d.]+)\s+([\d.]+)\]fps/.exec(l)
    if (m && Number(m[2]) >= fps) return Math.min(60, Math.max(1, Math.round(Number(m[2]))))
  }
  return null
}

// ffmpeg arguments from validated parts only. `ref` is the resolved device reference from a fresh listing.
function buildArgs({ platform, ref, fps, width, quality, inFps = 30, inputOverride = null }) {
  let input
  if (inputOverride) input = inputOverride.map(String)
  else if (platform === 'darwin') input = ['-f', 'avfoundation', '-framerate', String(inFps), '-i', `${ref}:none`]
  else if (platform === 'win32') input = ['-f', 'dshow', '-framerate', String(inFps), '-i', `video=${ref}`]
  else if (platform === 'linux' && /^\/dev\/video\d{1,2}$/.test(String(ref)))
    input = ['-f', 'v4l2', '-framerate', String(inFps), '-i', ref]
  else return null
  return [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'warning',
    ...input,
    '-an',
    '-vf',
    `fps=${fps},scale=${width}:-2`,
    '-c:v',
    'mjpeg',
    '-q:v',
    String(quality),
    '-f',
    'image2pipe',
    'pipe:1',
  ]
}

function defaultProbe(ffmpegPath) {
  return new Promise((resolve) => {
    execFile(ffmpegPath, ['-version'], { timeout: 5000, windowsHide: true, env: scrubEnv(process.env) }, (err) =>
      resolve(!err),
    )
  })
}

class FeedBridge {
  constructor(opts = {}) {
    const cfg = opts.config || {}
    this.config = {
      device: cfg.device || null,
      fps: cfg.fps || DEFAULTS.fps,
      width: cfg.width || DEFAULTS.width,
      quality: cfg.quality || DEFAULTS.quality,
    }
    this.ffmpegPath = opts.ffmpegPath || 'ffmpeg'
    this.inputOverride = opts.inputOverride || null
    this.spawn = opts.spawn || nodeSpawn
    this.listDevices = opts.listDevices || (() => defaultListDevices())
    this.probeFn = opts.probe || (() => defaultProbe(this.ffmpegPath))
    this.platform = opts.platform || process.platform
    this.log = opts.log || (() => {})
    this.dir = opts.dir || defaultFeedDir()
    this.guardPath = opts.guardPath || GUARD_PATH
    this.env = opts.env || process.env
    this.t = { ...TIMINGS, ...(opts.timings || {}) }

    this.state = 'off'
    this.code = null
    this.since = Date.now()
    this.session = null // device chosen from the UI for this run
    this.label = null
    this.index = null // index the current child was opened at (it can change between starts)
    this.identity = null // { uid?, name }: what `identitySpec` meant when it was resolved; every start re-resolves it
    this.identitySpec = null
    this.message = null
    this.killing = null // the stop of the current child, while it is in flight
    this.stopping = null
    this.lastExitAt = 0
    this.openFails = 0 // generic failed opens inside the budget window (see _countOpenFail)
    this.openFailAt = []
    this.closed = false
    this.available = null // ffmpeg probe, cached
    this.viewers = new Set()
    this.waiters = new Set()
    this.keepUntil = 0
    this.latest = null // { buf, at }
    this.child = null
    this.gen = 0
    this.ring = []
    this.restarts = []
    this.modeFps = null
    this.modeRetried = false
    this.oversizeRun = 0
    this.timers = {}
    this.starting = null
  }

  // ---- state helpers
  _set(state, code, message) {
    const changed = state !== this.state || (code || null) !== this.code
    this.state = state
    this.code = code || null
    this.message = message || (code && MESSAGES[code]) || null
    this.since = Date.now()
    if (changed)
      this.log(
        `[studio] feed ${state}${code ? ` (${code})` : ''}${this.label && state === 'live' ? `: ${this.label}${this.index === null ? '' : ` (index ${this.index})`} @${this.config.fps}` : ''}`,
      )
  }
  _timer(name, ms, fn) {
    this._clear(name)
    const t = setTimeout(() => {
      delete this.timers[name]
      fn()
    }, ms)
    if (t && t.unref) t.unref()
    this.timers[name] = t
  }
  _clear(name) {
    if (this.timers[name]) clearTimeout(this.timers[name])
    delete this.timers[name]
  }

  async probe() {
    if (this.available === null) this.available = !!(await this.probeFn())
    return this.available
  }

  status() {
    const s = {
      enabled: this.available !== false,
      state: this.state,
      device: this.label || (this.session || this.config.device ? this._specLabel() : null),
      viewers: this.viewers.size,
      since: this.since,
    }
    if (this.available === false) s.code = 'FEED_NO_FFMPEG'
    else if (this.code) s.code = this.code
    if (this.message && s.code) s.message = this.message
    if (this.state === 'live') {
      s.width = this.config.width
      s.fps = this.config.fps
    }
    return s
  }
  _specLabel() {
    const spec = this.session || this.config.device
    const v = validateSpec(spec)
    return v.ok && v.name !== undefined ? v.name : null
  }

  // ---- consumers
  // A viewer; `onFrame(buf)` per live frame, `onEnd(code)` when the stream cannot continue. Returns null past the cap.
  subscribe(onFrame, onEnd) {
    if (this.closed || this.viewers.size >= MAX_VIEWERS) return null
    const sub = { onFrame, onEnd: onEnd || (() => {}) }
    this.viewers.add(sub)
    this._clear('idle')
    this.ensure()
    return {
      latest: () => this.latest,
      release: () => {
        if (!this.viewers.delete(sub)) return
        this._idleCheck()
      },
    }
  }
  // A one-shot consumer (latest.jpg): keeps the child warm for the grace period.
  touch() {
    if (this.closed) return
    this.keepUntil = Date.now() + this.t.graceMs
    this.ensure()
    this._idleCheck()
  }
  _idleCheck() {
    if (this.viewers.size > 0 || this.closed) return
    const wait = Math.max(this.t.graceMs, this.keepUntil - Date.now())
    this._timer('idle', wait, () => {
      if (this.viewers.size === 0) this.stop()
    })
  }

  // Resolves with a live frame, or rejects with { code }.
  waitFrame(ms = 5000) {
    if (this.state === 'live' && this.latest) return Promise.resolve(this.latest)
    return new Promise((resolve, reject) => {
      const w = { resolve, reject }
      w.timer = setTimeout(() => {
        this.waiters.delete(w)
        reject({ code: this.code || 'FEED_NO_SIGNAL' })
      }, ms)
      if (w.timer.unref) w.timer.unref()
      this.waiters.add(w)
      if (this._dead()) this._failWaiters()
    })
  }
  _dead() {
    return (this.state === 'off' && this.code) || this.state === 'failed' || this.state === 'no-signal'
  }
  _failWaiters(only = null) {
    for (const w of [...this.waiters]) {
      if (only && !only.has(w)) continue
      clearTimeout(w.timer)
      this.waiters.delete(w)
      w.reject({ code: this.code || 'FEED_EXITED' })
    }
  }
  _endViewers(only = null) {
    for (const v of [...this.viewers]) {
      if (only && !only.has(v)) continue
      this.viewers.delete(v)
      try {
        v.onEnd(this.code)
      } catch {
        /* a broken viewer never stops the bridge */
      }
    }
  }

  // ---- lifecycle
  // Start the child when off or in no-signal; resolves once it is spawned or the attempt failed (see status()).
  ensure() {
    if (this.closed) return Promise.resolve()
    if (this.stopping) return this.stopping.then(() => this.ensure()) // a viewer during a stop waits for it, then one start
    if (this.starting) return this.starting
    if (this.state !== 'off' && this.state !== 'no-signal') return Promise.resolve()
    this.starting = this._start()
      .catch(() => this._fail('FEED_EXITED')) // a throwing probe or listing must not become an unhandled rejection
      .finally(() => {
        this.starting = null
      })
    return this.starting
  }

  async _start() {
    const gen = this.gen // callers that change the plan (restart, select, stop, relaunch) bump it
    this._set('starting')
    const stale = () => gen !== this.gen || this.closed // restart, select or stop ran meanwhile: they own what happens next
    const ok = await this.probe()
    if (stale()) return
    if (!ok) return this._giveUp('FEED_NO_FFMPEG', 'off')
    const spec = this.session || this.config.device
    if (!spec) return this._giveUp('FEED_NOT_CONFIGURED', 'off')
    // The previous child must be gone (and the device given a moment to settle) before it is opened again; the device
    // listing comes after that wait so the index used is the one the device has right now.
    await this._quiesce()
    if (stale()) return
    let ref = null
    let label = spec
    let index = null
    if (!this.inputOverride) {
      const v = validateSpec(spec)
      if (!v.ok) return this._giveUp(v.code, 'off')
      let listing // always fresh, after the previous child is gone: select() may have listed while the card was held
      try {
        listing = await this.listDevices()
      } catch {
        listing = { devices: [] }
      }
      if (stale()) return
      const known = this.identity && this.identitySpec === spec
      let r = known ? resolveIdentity(this.identity, listing.devices) : resolveDevice(spec, listing.devices)
      if (known && r.code === 'FEED_DEVICE_NOT_FOUND' && v.name !== undefined && this.identity.uid) {
        // replugged into another port: the uid changed; the clean name finds it again when exactly one device has it
        r = resolveIdentity({ name: this.identity.name }, listing.devices)
        if (!r.code) this.identity = r.identity
      }
      if (r.code) {
        const message =
          known && v.name === undefined && r.code === 'FEED_DEVICE_NOT_FOUND'
            ? `The device first seen as ${spec} is no longer listed; Studio will not open whatever is at that index now. Replug it or pick it again.`
            : undefined
        return this._giveUp(r.code, 'off', message)
      }
      if (known && v.name === undefined && r.index !== v.index)
        this.log(`[studio] feed: ${r.label} moved from ${spec} to index ${r.index}; following the device`)
      if (!known || v.name === undefined) {
        this.identity = r.identity // for index:N this also keeps the index the device has now
        this.identitySpec = spec
      }
      ref = r.ref
      label = r.label
      index = r.index
    }
    this.label = label
    this.index = index
    this._spawnChild(ref)
  }

  // Wait until no child is running and the settle delay since the last exit has passed.
  async _quiesce() {
    if (this.killing) await this.killing
    if (this.child && !this.child.done) await this._killChild()
    const wait = this.lastExitAt ? this.t.settleMs - (Date.now() - this.lastExitAt) : 0
    if (wait > 0)
      await new Promise((resolve) => {
        const t = setTimeout(done, wait)
        if (t.unref) t.unref()
        const self = this
        function done() {
          clearTimeout(t)
          if (self._settle === done) self._settle = null
          resolve()
        }
        this._settle = done
      })
  }

  _giveUp(code, state, message) {
    this._set(state, code, message)
    this._failWaiters()
    this._endViewers()
  }

  _spawnChild(ref) {
    const argv = buildArgs({
      platform: this.platform,
      ref,
      fps: this.config.fps,
      width: this.config.width,
      quality: this.config.quality,
      inFps: this.modeFps || 30,
      inputOverride: this.inputOverride,
    })
    if (!argv) return this._giveUp('FEED_SPEC_INVALID', 'off')
    if (this.child && !this.child.done) return this._giveUp('FEED_EXITED', 'failed') // never two children
    this.ring = []
    this.oversizeRun = 0
    this.firstAt = 0
    this.log(`[studio] feed opening: ${this.label}${this.index === null ? '' : ` (index ${this.index})`}`)
    const myGen = this.gen
    const splitter = new JpegSplitter({
      onFrame: (buf) => this._onFrame(myGen, buf),
      onOversize: () => this._onOversize(myGen),
    })
    let child
    try {
      child = this.spawn(process.execPath, [this.guardPath], {
        stdio: ['ignore', 'pipe', 'ignore', 'ipc'],
        env: scrubEnv(this.env),
        shell: false,
        windowsHide: true,
      })
    } catch {
      return this._giveUp('FEED_EXITED', 'failed')
    }
    const rec = { child, expected: false, done: false, argv, waiters: [] }
    this.child = rec
    child.stdout.on('data', (d) => {
      if (this.child === rec) splitter.push(d)
    })
    child.stdout.on('error', () => {})
    child.on('message', (m) => {
      if (!m || this.child !== rec) return
      if (m.type === 'stderr' && typeof m.line === 'string') {
        this.ring.push(m.line.slice(0, RING_CHARS))
        if (this.ring.length > RING_LINES) this.ring.shift()
      } else if (m.type === 'spawned') {
        rec.ffmpegPid = m.pid
      } else if (m.type === 'exit') {
        rec.exitCode = m.code
      }
    })
    child.on('error', () => this._onExit(rec))
    child.on('exit', (code) => {
      if (rec.exitCode === undefined) rec.exitCode = code
      this._onExit(rec)
    })
    try {
      child.send({ type: 'start', argv, ffmpegPath: this.ffmpegPath, dir: this.dir, studioPid: process.pid })
    } catch {
      /* the exit handler reports it */
    }
    this._timer('first', this.t.firstFrameMs, () => this._noSignal(myGen))
  }

  _onFrame(gen, buf) {
    if (gen !== this.gen || !this.child) return
    this.oversizeRun = 0
    this._timer('stall', this.t.stallMs, () => this._stalled(gen))
    this._timer('quiet', this.t.quietMs, () => this._quiet(gen))
    if (this.state === 'stalled') this._set('live') // frames are back
    if (this.state === 'starting') {
      if (!this.firstAt) {
        this.firstAt = Date.now()
        this._clear('first')
        this._timer('splash', this.t.splashMs, () => {
          if (gen !== this.gen || this.state !== 'starting') return
          this.modeRetried = false
          this._resetOpenFails()
          this._set('live')
        })
      }
      return // splash window: frames are dropped
    }
    if (this.state !== 'live') return
    this.latest = { buf, at: Date.now() }
    for (const w of [...this.waiters]) {
      clearTimeout(w.timer)
      this.waiters.delete(w)
      w.resolve(this.latest)
    }
    for (const v of this.viewers) {
      try {
        v.onFrame(buf)
      } catch {
        /* a broken viewer never stops the bridge */
      }
    }
  }

  _onOversize(gen) {
    if (gen !== this.gen) return
    if (++this.oversizeRun >= 3) this._restart('FEED_OVERSIZED')
  }

  _quiet(gen) {
    if (gen === this.gen && this.state === 'live') this._set('stalled', 'FEED_STALLED')
  }

  _stalled(gen) {
    if (gen !== this.gen) return
    this._restart('FEED_STALLED')
  }

  _noSignal(gen) {
    if (gen !== this.gen || this.state !== 'starting') return
    this._killChild().then(() => {
      if (gen !== this.gen) return
      this.latest = null
      this._set('no-signal', 'FEED_NO_SIGNAL')
      this._failWaiters()
      this._endViewers()
    })
  }

  _onExit(rec) {
    if (rec.done) return
    rec.done = true
    this.lastExitAt = Date.now()
    if (this.child === rec) this.child = null
    const waiters = rec.waiters.splice(0)
    for (const w of waiters) w()
    if (rec.expected || this.closed) return
    this._clearRun()
    const lines = this.ring.slice()
    if (rec.exitCode === 'ENOENT') return this._fail('FEED_NO_FFMPEG')
    const code = classify(lines)
    const line = lines[lines.length - 1]
    if (line) this.log(`[studio] feed ffmpeg: ${line.replace(os.homedir(), '~').replace(TAG_RE_G, '').slice(0, 200)}`)
    if (code === 'FEED_PERMISSION') return this._fail(code)
    if (code === 'FEED_MODE_UNSUPPORTED') {
      const alt = this.modeRetried ? null : pickModeFps(lines, this.config.fps)
      if (!alt) return this._fail(code)
      this.modeRetried = true
      this.modeFps = alt
      return this._relaunch(code)
    }
    this._budgeted(code)
  }

  _clearRun() {
    for (const n of ['first', 'stall', 'splash', 'quiet']) this._clear(n)
  }

  _fail(code) {
    this.latest = null
    this._set('failed', code)
    this._failWaiters()
    this._endViewers()
  }

  _resetOpenFails() {
    this.openFails = 0
    this.openFailAt = []
  }
  // Failed opens only count while they are rapid: those older than the budget window are forgotten.
  _countOpenFail() {
    const now = Date.now()
    this.openFailAt = this.openFailAt.filter((t) => now - t < this.t.budgetWindowMs)
    this.openFailAt.push(now)
    this.openFails = this.openFailAt.length
    return this.openFails
  }

  // Repeated opens that never produced a frame: stop retrying until someone presses restart.
  _stuck() {
    this.log('[studio] feed: the capture device did not open after repeated tries; replug the capture card')
    this._fail('FEED_DEVICE_STUCK')
  }

  // Count a retryable failure against the budget, then restart or give up.
  _budgeted(code) {
    const now = Date.now()
    this.restarts = this.restarts.filter((t) => now - t < this.t.budgetWindowMs)
    // A busy, missing or refused device keeps its own code and message; only a generic exit counts toward "replug".
    const own = code === 'FEED_DEVICE_BUSY' || code === 'FEED_DEVICE_NOT_FOUND' || code === 'FEED_PERMISSION'
    if (this.state === 'starting' && !own && this._countOpenFail() >= this.t.openFailMax) return this._stuck()
    if (this.restarts.length >= this.t.budgetMax) return this._fail(code)
    this.restarts.push(now)
    this._relaunch(code)
  }

  _relaunch(code) {
    this.latest = null
    this.gen++
    this._set('off', code) // visible while waiting; ensure() starts again
    if (this.viewers.size === 0 && Date.now() >= this.keepUntil) return
    const gen = this.gen
    const delay = Math.min(this.t.maxBackoffMs, this.t.restartDelayMs * 2 ** Math.max(0, this.openFails - 1))
    this._timer('restart', delay, () => {
      if (gen === this.gen && !this.closed) this.ensure()
    })
  }

  // Stop the child (stall, oversize) and restart under the budget.
  _restart(code) {
    const gen = this.gen
    this._clearRun()
    this._killChild().then(() => {
      if (gen !== this.gen || this.closed) return
      this._budgeted(code)
    })
  }

  _killChild() {
    const rec = this.child
    if (!rec || rec.done) return this.killing || Promise.resolve()
    if (rec.killing) return rec.killing
    rec.expected = true
    const p = new Promise((resolve) => {
      let timer = null
      const done = () => {
        clearTimeout(timer)
        resolve()
      }
      rec.waiters.push(done)
      try {
        rec.child.send({ type: 'stop' })
      } catch {
        /* disconnected: the guard is already stopping ffmpeg */
      }
      timer = setTimeout(() => {
        const ffmpegUnreported = rec.exitCode === undefined // read before the guard's own exit can set it
        try {
          rec.child.kill('SIGKILL')
        } catch {
          /* already gone */
        }
        try {
          // Only while the guard has not reported ffmpeg's exit: after that the pid may belong to someone else.
          if (ffmpegUnreported && Number.isInteger(rec.ffmpegPid) && rec.ffmpegPid > 1 && rec.ffmpegPid < 2 ** 22)
            process.kill(rec.ffmpegPid, 'SIGKILL')
        } catch {
          /* already gone */
        }
        try {
          rec.child.stdout.destroy()
        } catch {
          /* already closed */
        }
        setTimeout(() => {
          this._onExit(rec) // gone, or given up on: the device is treated as released from here
          done()
        }, 200).unref?.()
      }, this.t.stopWaitMs)
      if (timer.unref) timer.unref()
    })
    rec.killing = p
    this.killing = p
    p.then(() => {
      if (this.killing === p) this.killing = null
    })
    return p
  }

  // Stop the child and return to off. Idempotent. A viewer or request that arrives while the child is stopping is not
  // dropped: it waits for the stop to finish and then gets one new child.
  async stop() {
    this.gen++
    this._clearRun()
    this._clear('idle')
    this._clear('restart')
    this._resetOpenFails() // an idle stop resets the budget: a Roku asleep for hours recovers on the next request
    if (this._settle) this._settle() // a start waiting out the settle delay gives up (it is stale now)
    const viewers = new Set(this.viewers)
    const waiters = new Set(this.waiters)
    const p = this._killChild()
    this.stopping = p
    await p
    if (this.stopping === p) this.stopping = null
    this.latest = null
    if (this.state !== 'failed') this._set('off', null)
    this._failWaiters(this.closed ? null : waiters)
    this._endViewers(this.closed ? null : viewers)
    if (!this.closed && (this.viewers.size > 0 || Date.now() < this.keepUntil)) this.ensure()
  }

  // Studio is closing: no new consumers, child stopped.
  close() {
    this.closed = true
    return this.stop()
  }

  // Clear `failed` and start again when someone is waiting.
  async restart() {
    const g = ++this.gen // a later restart, select or stop bumps it and then owns what happens next
    const superseded = () => g !== this.gen || this.closed
    this.restarts = []
    this._resetOpenFails()
    // A device chosen by name is looked up again by name: a replug can give it a new uid. An index keeps its identity.
    if (!/^index:/.test(String(this.session || this.config.device || ''))) {
      this.identity = null
      this.identitySpec = null
    }
    this.modeFps = null
    this.modeRetried = false
    this._clearRun()
    this._clear('restart')
    await this._killChild()
    if (superseded()) return
    if (this.starting) await this.starting // the stale start returns without spawning
    if (superseded()) return
    this._set('off', null)
    if (this.viewers.size > 0 || Date.now() < this.keepUntil) await this.ensure()
  }

  // The UI picks a device for this session (never written to config); `FEED_SPEC_INVALID` or `FEED_DEVICE_NOT_FOUND`.
  async select(label) {
    const v = validateSpec(label)
    if (!v.ok) return { code: v.code }
    let listing
    try {
      listing = await this.listDevices()
    } catch {
      listing = { devices: [] }
    }
    const r = resolveDevice(label, listing.devices)
    if (r.code) return { code: r.code }
    this.session = label
    this.label = r.label
    this.index = r.index
    this.identity = r.identity // what was selected, pinned now; each start re-resolves it to the current index
    this.identitySpec = label
    this._resetOpenFails()
    this.restarts = []
    this.modeFps = null
    this.modeRetried = false
    if (this.child || this.starting || this.state === 'failed' || this.state === 'no-signal') {
      const wanted = this.viewers.size > 0 || Date.now() < this.keepUntil
      const g = ++this.gen
      this._clearRun()
      await this._killChild()
      if (g !== this.gen || this.closed) return { ok: true, device: r.label }
      if (this.starting) await this.starting // a start that was still listing devices returns without spawning
      if (g !== this.gen || this.closed) return { ok: true, device: r.label }
      this._set('off', null)
      if (wanted) this.ensure()
    }
    return { ok: true, device: r.label }
  }
}

function defaultFeedDir() {
  return path.join(os.homedir(), '.brighttest', 'studio-feed')
}

// Command name of a pid, never its arguments or environment; null when the pid is gone.
function commandName(pid, platform = process.platform, fsImpl = fs) {
  if (platform === 'linux') {
    // /proc/<pid>/comm is the kernel's executable name (no arguments, no environment); no dependency on ps.
    try {
      const name = String(fsImpl.readFileSync(`/proc/${pid}/comm`, 'utf8')).trim()
      if (name) return Promise.resolve(name)
    } catch {
      /* gone, or /proc unavailable: ask ps */
    }
  }
  return new Promise((resolve) => {
    const done = (out) => resolve(out ? out : null)
    if (platform === 'win32')
      execFile(
        'tasklist',
        ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
        { timeout: 5000, windowsHide: true },
        (e, o) => {
          const m = !e && /^"([^"]+)"/.exec(String(o || '').trim())
          done(m ? m[1].replace(/\.exe$/i, '') : null)
        },
      )
    else
      execFile('ps', ['-o', 'comm=', '-p', String(pid)], { timeout: 5000 }, (e, o) => {
        const name = e ? '' : path.basename(String(o || '').trim())
        done(name || null)
      })
  })
}

// Start time (ms since the epoch) of a pid from `ps -o etime=` ([[dd-]hh:]mm:ss); null when unknown. Not available on
// Windows, where the sweep leaves the process alone.
// Start time of a Linux process from /proc: field 22 of /proc/<pid>/stat (clock ticks since boot, 100 per second) and
// /proc/uptime. `stat` is `<pid> (<comm>) <state> ...`; the comm may hold spaces and parentheses, so split after the
// last `)`.
function parseProcStart(stat, uptimeText, now = Date.now()) {
  const rest = String(stat || '')
    .slice(String(stat || '').lastIndexOf(')') + 2)
    .split(' ')
  const ticks = Number(rest[19]) // field 22 overall; `rest` starts at field 3
  const up = Number(String(uptimeText || '').split(' ')[0])
  if (!Number.isFinite(ticks) || !Number.isFinite(up) || up <= 0) return null
  return now - Math.max(0, up - ticks / 100) * 1000
}

function startTime(pid, platform = process.platform, fsImpl = fs) {
  if (platform === 'linux') {
    try {
      const t = parseProcStart(
        fsImpl.readFileSync(`/proc/${pid}/stat`, 'utf8'),
        fsImpl.readFileSync('/proc/uptime', 'utf8'),
      )
      if (t !== null) return Promise.resolve(t)
    } catch {
      /* gone, or /proc unavailable: ask ps */
    }
  }
  return new Promise((resolve) => {
    if (platform === 'win32') return resolve(null)
    execFile('ps', ['-o', 'etime=', '-p', String(pid)], { timeout: 5000 }, (e, o) => {
      const m = !e && /^\s*(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s*$/.exec(String(o || ''))
      if (!m) return resolve(null)
      const secs = ((Number(m[1] || 0) * 24 + Number(m[2] || 0)) * 60 + Number(m[3])) * 60 + Number(m[4])
      resolve(Date.now() - secs * 1000)
    })
  })
}
const START_SLACK_MS = 5000

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

// At Studio start: for each record left by a dead Studio, kill its ffmpeg when (and only when) that pid is still
// running a command named exactly `ffmpeg`; then delete the record. Returns the number of processes killed.
/** @param {{ dir?: string, alive?: *, name?: *, start?: *, kill?: (pid: number) => *, log?: (m: string) => void }} [o] */
async function sweepLeftovers({
  dir = defaultFeedDir(),
  alive = pidAlive,
  name = commandName,
  start = startTime,
  kill = (pid) => process.kill(pid, 'SIGKILL'),
  log = () => {},
} = {}) {
  let files
  try {
    files = fs.readdirSync(dir).filter((f) => /^\d+\.json$/.test(f))
  } catch {
    return 0
  }
  let killed = 0
  for (const f of files) {
    const file = path.join(dir, f)
    let rec
    try {
      rec = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      rec = null
    }
    if (rec && Number.isInteger(rec.studioPid) && (rec.studioPid === process.pid || alive(rec.studioPid))) continue
    const pid = rec && rec.ffmpegPid
    // A pid that started after the record was written is a different process that reused the number.
    const began =
      Number.isInteger(pid) && pid > 1 && alive(pid) && (await name(pid)) === 'ffmpeg' ? await start(pid) : null
    if (began !== null && Number.isFinite(rec.startedAt) && began <= rec.startedAt + START_SLACK_MS) {
      try {
        kill(pid)
        killed++
        log(`[studio] feed: stopped a leftover ffmpeg from an earlier Studio (pid ${pid})`)
      } catch {
        /* gone meanwhile */
      }
    }
    try {
      fs.unlinkSync(file)
    } catch {
      /* gone */
    }
  }
  return killed
}

module.exports = {
  FeedBridge,
  JpegSplitter,
  buildArgs,
  classify,
  scrubEnv,
  startTime,
  commandName,
  parseProcStart,
  sweepLeftovers,
  defaultFeedDir,
  MAX_VIEWERS,
  MAX_FRAME,
}
