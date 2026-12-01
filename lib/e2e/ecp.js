'use strict'
const crypto = require('crypto')
const { defaultQueue } = require('./ecpq')

// ECP device driver for the e2e lane. Everything the runner does TO a device goes through here:
// launch/deep-link, keypresses (incl. text via Lit_), device-info, and dev screenshots. Uses only the
// global fetch + node:crypto (the dev screenshot endpoint needs HTTP Digest auth, which fetch has no
// built-in support for), matching brighttest's zero-dependency ethos.
//
// Two HTTP surfaces are involved:
//   • ECP    — http://<host>:<ecp-port, default 8060>/…  (no auth) — launch, keypress, query/*
//   • Dev UI — http://<host>/…       (Digest auth as rokudev:<password>) — plugin_inspect + /pkgs/*.jpg

const { resolveEcpPort, parseDeviceInfo } = require('../devices')

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Build one field of a Digest `Authorization` header from a parsed challenge.
function buildDigestHeader({ user, password, method, uri, challenge }) {
  const realm = challenge.realm || ''
  const nonce = challenge.nonce || ''
  const qop = challenge.qop // e.g. "auth"
  const opaque = challenge.opaque
  const ha1 = md5(`${user}:${realm}:${password}`)
  const ha2 = md5(`${method}:${uri}`)
  const parts = [`username="${user}"`, `realm="${realm}"`, `nonce="${nonce}"`, `uri="${uri}"`]
  let response
  if (qop) {
    const nc = '00000001'
    const cnonce = crypto.randomBytes(8).toString('hex')
    response = md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
    parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`)
  } else {
    response = md5(`${ha1}:${nonce}:${ha2}`)
  }
  parts.push(`response="${response}"`)
  if (opaque) parts.push(`opaque="${opaque}"`)
  return 'Digest ' + parts.join(', ')
}

// Parse a `WWW-Authenticate: Digest …` header into a key/value map.
function parseChallenge(header) {
  const out = {}
  const body = String(header || '').replace(/^Digest\s+/i, '')
  for (const m of body.matchAll(/(\w+)=(?:"([^"]*)"|([^,]*))/g)) {
    out[m[1]] = m[2] !== undefined ? m[2] : (m[3] || '').trim()
  }
  return out
}

// fetch() that transparently answers an HTTP Digest 401 challenge (one retry). `uri` is the request
// path used in the digest computation (must match exactly what the server expects).
async function digestFetch(
  url,
  uri,
  { user, password, method = 'GET', body, headers = {}, signal, fetchFn = fetch } = {},
) {
  // The Roku installer closes the socket after its 401, and a reused keep-alive socket then fails the real request
  // with EPIPE. So both requests send `Connection: close`. Failures name the step and the error code, never the URL or password.
  const step = async (name, init) => {
    try {
      return await fetchFn(url, { ...init, signal })
    } catch (e) {
      const code =
        (e && e.cause && (e.cause.code || e.cause.message)) || (e && e.code) || (e && e.message) || 'unknown error'
      // A timeout/abort keeps its name so the queue treats it as transient.
      const kept = e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? { name: e.name } : {}
      throw Object.assign(
        new Error(`${method} ${uri} (${name}) failed: ${code}`),
        { code: e && e.cause && e.cause.code, step: name },
        kept,
      )
    }
  }
  // A big body (a package) is not sent twice: the challenge is a bodyless request. A small one rides on the first request.
  const probeBare = body !== undefined && Buffer.byteLength(body) > 65536
  const first = await step('challenge', {
    method,
    body: probeBare ? undefined : body,
    headers: { ...headers, Connection: 'close' },
  })
  if (first.status !== 401)
    return probeBare ? step('request', { method, body, headers: { ...headers, Connection: 'close' } }) : first
  await Promise.resolve(first.text && first.text()).catch(() => {})
  const challenge = parseChallenge(first.headers.get('www-authenticate'))
  const auth = buildDigestHeader({ user, password, method, uri, challenge })
  return step('authenticated', { method, body, headers: { ...headers, Authorization: auth, Connection: 'close' } })
}

// Minimal multipart/form-data body builder. `fields` is an array of {name, value} (string parts) and
// {name, filename, contentType, data} (file parts). Returns { body: Buffer, contentType }.
function multipart(fields) {
  const boundary = '----brighttest' + crypto.randomBytes(12).toString('hex')
  const chunks = []
  for (const f of fields) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"`
    if (f.filename !== undefined) head += `; filename="${f.filename}"`
    head += '\r\n'
    if (f.contentType) head += `Content-Type: ${f.contentType}\r\n`
    head += '\r\n'
    chunks.push(Buffer.from(head, 'utf8'))
    chunks.push(Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.value ?? ''), 'utf8'))
    chunks.push(Buffer.from('\r\n', 'utf8'))
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'))
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` }
}

// 'png' | 'jpg' from magic bytes, else null. Pure (testable).
function sniffImageExt(buf) {
  if (buf && buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png'
  if (buf && buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg'
  return null
}

// Queue lane for a host's ECP endpoint. Every ECP-ish call to a device (e2e, Studio pollers, perfetto, bsprof)
// uses this key so they all share one serialized lane (ROB-01b).
function queueKey(host, ecpPort) {
  const port = resolveEcpPort(ecpPort)
  return port === 8060 ? host : `${host}:${port}`
}

// Abort timeout for each screenshot installer call (generate, then fetch). A stalled installer fails the call
// instead of hanging. Worst case for one screenshot: the queue retries a timeout once, so about two queue caps
// (ecpq MAX_JOB_MS) plus the retry gap; a stalled fetch alone fails in about SCREENSHOT_FETCH_TIMEOUT_MS.
const SCREENSHOT_FETCH_TIMEOUT_MS = 8000

// Short-lived cache of the parsed device-info record, keyed by the ECP endpoint. Startup preflights, the doctor,
// the run header and Studio each read it within moments of each other; the record only changes on a reboot or a
// settings change, so a few seconds of reuse removes the repeat GETs. A failed read is never kept.
const DEVICE_INFO_TTL_MS = 3000
const deviceInfoCache = new Map() // queueKey -> { at, promise }

// A device handle bound to a host (+ optional dev password for screenshots).
/** @param {{ host: string, password?: string, ecpPort?: number | string, installerPort?: number | string, hubToken?: string, now?: () => number }} opts */
function createDevice({ host, password, ecpPort, installerPort, hubToken, now = Date.now }) {
  if (!host) throw new Error('createDevice requires a host')
  const port = resolveEcpPort(ecpPort) // explicit option, else ROKU_ECP_PORT, else 8060
  const base = `http://${host}:${port}`
  const installerBase = `http://${host}${installerPort && Number(installerPort) !== 80 ? ':' + Number(installerPort) : ''}` // port 80 on a real device; other ports are local fakes
  const qkey = queueKey(host, port) // distinct queue lane per ECP endpoint

  // Every call goes through the per-host queue (lib/e2e/ecpq.js): one at a time per device, per-endpoint
  // spacing, one retry on a transient failure. Each request is time-bound: without it a sgnodes query can hang
  // indefinitely while the render thread is busy (e.g. decoding fullscreen video), stalling the whole run.
  const queued = (path, fn, qopts) => defaultQueue.run(qkey, defaultQueue.endpointKind(path), fn, qopts)
  const ecpGet = (path, timeoutMs = 6000) =>
    queued(path, async () => {
      const r = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(timeoutMs) })
      return { status: r.status, text: await r.text() }
    })
  const ecpPost = (path, timeoutMs = 6000, idempotent = false) =>
    queued(
      path,
      async () => {
        const r = await fetch(`${base}${path}`, { method: 'POST', signal: AbortSignal.timeout(timeoutMs) })
        return { status: r.status, text: await r.text().catch(() => '') }
      },
      { idempotent },
    ) // keypress/launch act on the device: retry only when provably undelivered

  // One screenshot attempt (two Digest-authed steps on port 80):
  //   1) POST /plugin_inspect  mysubmit=Screenshot  → generates /pkgs/dev.{jpg,png}
  //   2) GET  that path                              → the image bytes
  async function captureScreenshot() {
    const user = 'rokudev'
    const dev = installerBase
    const { body, contentType } = multipart([
      { name: 'mysubmit', value: 'Screenshot' },
      { name: 'archive', filename: '', contentType: 'application/octet-stream', data: Buffer.alloc(0) },
    ])
    const gen = await digestFetch(`${dev}/plugin_inspect`, '/plugin_inspect', {
      user,
      password,
      method: 'POST',
      body,
      headers: { 'Content-Type': contentType },
      signal: AbortSignal.timeout(SCREENSHOT_FETCH_TIMEOUT_MS),
    })
    const html = await gen.text()
    if (gen.status >= 400) throw new Error(`screenshot generate failed (HTTP ${gen.status})`)
    // Deterministic, not transient: the installer only screenshots while a sideloaded app is in front. No retry.
    if (/screenshot not ok/i.test(html)) {
      throw Object.assign(
        new Error('screenshot not ok: no sideloaded app is in the foreground (launch the dev channel first)'),
        { code: 'SCREENSHOT_NOT_FOREGROUND' },
      )
    }
    const m = html.match(/["']([^"']*\/pkgs\/dev\.(?:jpg|png))["']/i) || html.match(/(\/pkgs\/dev\.(?:jpg|png))/i)
    const imgPath = m ? m[1] : '/pkgs/dev.jpg'
    const img = await digestFetch(`${dev}${imgPath}`, imgPath, {
      user,
      password,
      method: 'GET',
      signal: AbortSignal.timeout(SCREENSHOT_FETCH_TIMEOUT_MS),
    })
    if (img.status >= 400) throw new Error(`screenshot fetch failed (HTTP ${img.status})`)
    const buf = Buffer.from(await img.arrayBuffer())
    // The bytes decide the extension, not the URL; fall back to the URL only for unrecognised data.
    const ext = sniffImageExt(buf) || (imgPath.toLowerCase().endsWith('.png') ? 'png' : 'jpg')
    return { buffer: buf, ext }
  }

  // keydown / keyup: POST /keydown/<Key> or /keyup/<Key>; throws on a non-2xx like keypress().
  async function keyEdge(kind, key) {
    // A repeated keyup is harmless, so it keeps the queue's default retry; keydown is retried only when undelivered.
    const { status } = await ecpPost(`/${kind}/${encodeURIComponent(key)}`, 6000, kind === 'keyup')
    if (status === 403)
      throw new Error(
        `${kind} refused (HTTP 403). Set the device to Permissive (Settings > System > Advanced > Control by mobile apps > Network access).`,
      )
    if (status >= 400) throw new Error(`${kind} ${key} failed (HTTP ${status})`)
    return status
  }

  return {
    host,
    ecpPort: port,
    hasPassword: !!password,

    // The full capability record (the shared parser in lib/devices.js, serial included: callers must not
    // print `serial` unless the user opted in). Throws when the device does not answer 200 (error.httpStatus set) or cannot be reached (no httpStatus).
    async deviceCapabilities() {
      const hit = deviceInfoCache.get(qkey)
      if (hit && now() - hit.at < DEVICE_INFO_TTL_MS) return { ...(await hit.promise) }
      const entry = { at: now(), promise: null }
      entry.promise = (async () => {
        const { status, text } = await ecpGet('/query/device-info')
        if (status !== 200)
          throw Object.assign(new Error(`device-info HTTP ${status} (is ${host} a Roku on the LAN?)`), {
            httpStatus: status,
          })
        return {
          ...parseDeviceInfo(text),
          model: (text.match(/<model-name>([^<]*)/) || [])[1] || null,
          name: (text.match(/<user-device-name>([^<]*)/) || [])[1] || null,
        }
      })()
      deviceInfoCache.set(qkey, entry)
      try {
        return { ...(await entry.promise) }
      } catch (e) {
        if (deviceInfoCache.get(qkey) === entry) deviceInfoCache.delete(qkey)
        throw e
      }
    },

    async deviceInfo() {
      const caps = await this.deviceCapabilities()
      return {
        model: caps.model,
        firmware: caps.softwareVersion,
        developerEnabled: caps.developerEnabled === true,
        // true only when the device said so (a missing tag is unknown, not disabled): the preflight uses it.
        developerDisabled: caps.developerEnabled === false,
        ecpSettingMode: caps.ecpSettingMode,
        name: caps.name,
        // The UI coordinate space node bounds are expressed in ("1080p" / "720p"). The studio overlay
        // needs it to size its viewBox — a Scene's own bounds are the union of its descendants, so the
        // tree cannot be trusted for this.
        uiResolution: caps.uiResolution,
        // For flow `requires:` (ROB-09): read from the same device-info record, no extra request.
        videoMode: caps.videoMode,
        isTv: caps.isTv,
        isStick: caps.isStick,
      }
    },

    // Launch appId (default 'dev'); optional deep-link params (contentId/mediaType, plus any extras).
    // opts.maybeLaunched: a 404/5xx right after a sideload is "maybe launched" (returned, not thrown); the
    // readiness gate decides from active-app + sgnodes (ADR 0005). Other statuses >= 400 still throw.
    async launch(appId = 'dev', params = {}, opts = {}) {
      const qs = Object.entries(params)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&')
      const { status } = await ecpPost(`/launch/${encodeURIComponent(appId)}${qs ? `?${qs}` : ''}`)
      if (status >= 400 && !(opts.maybeLaunched && (status === 404 || status >= 500)))
        throw new Error(`launch ${appId} failed (HTTP ${status})`)
      return status
    },

    // Press one remote key. Throws on the Limited-mode 403 with actionable guidance.
    async keypress(key) {
      const { status } = await ecpPost(`/keypress/${encodeURIComponent(key)}`)
      if (status === 403) {
        throw new Error(
          'keypress refused (HTTP 403). Set the device to Permissive: ' +
            'Settings → System → Advanced → Control by mobile apps → Network access → Permissive.',
        )
      }
      if (status >= 400) throw new Error(`keypress ${key} failed (HTTP ${status})`)
      return status
    },

    // Low-level key edges for holdKey. Same status handling as keypress().
    async keydown(key) {
      return keyEdge('keydown', key)
    },
    async keyup(key) {
      return keyEdge('keyup', key)
    },

    // Hold `key` for `ms`: keydown, wait, keyup. The keyup is ALWAYS attempted (in `finally`), also when the
    // keydown or the wait throws; it uses the closure helpers, not `this`, so an aborted-run guard around the
    // device cannot skip it (a key left down would keep repeating on the device). When the hold itself failed,
    // that error wins and a failing keyup is appended to it; otherwise a failing keyup is the step's error.
    // Limits: Ctrl-C / SIGTERM mid-hold can leave the key down (the lease handler re-raises the signal before this
    // finally can finish), and a Studio abort still sends the keyup, up to `ms` later.
    async holdKey(key, ms) {
      let primary = null
      try {
        await keyEdge('keydown', key)
        await sleep(ms)
      } catch (e) {
        primary = e
      }
      try {
        await keyEdge('keyup', key)
      } catch (e) {
        if (!primary) primary = e
        else primary.message += ` (keyup also failed: ${e.message})`
      }
      if (primary) throw primary
    },

    // Press a key N times, settling briefly between presses.
    async keypressSeq(key, count = 1, gapMs = 120) {
      for (let i = 0; i < count; i++) {
        await this.keypress(key)
        if (i < count - 1) await sleep(gapMs)
      }
    },

    // Type text on an on-screen keyboard via Lit_ keypresses (one per character). The raw char is passed
    // through — keypress() URL-encodes exactly once (double-encoding turns a space into Lit_%2520 → 400).
    async text(str, gapMs = 60) {
      for (const ch of String(str)) {
        await this.keypress(`Lit_${ch}`)
        await sleep(gapMs)
      }
    },

    // STA-S-T13: send one command to the app's roInput receiver through POST /input, as chunks (see buildInputChunks).
    // opts.token is the per-build hub token (the value baked at build time; the e2e run's hub holds the same one) and is
    // required: the agent drops chunks without it. Never sends a body (the device ignores it). Chunks go one at a time,
    // in seq order, through the per-host queue with a 220 ms gap. Resolves { id, chunks }. A chunk that fails throws, and
    // the receiver drops the incomplete sequence after its wait. The agent accepts mailbox commands only while no hub
    // session is live.
    async input(command, opts = {}) {
      const { id, chunks } = buildInputChunks(command, { token: opts.token || hubToken, id: opts.id, max: opts.max })
      for (const q of chunks) {
        const { status } = await ecpPost(`/input?${q}`)
        if (status === 403)
          throw new Error(
            'input refused (HTTP 403). Set the device to Permissive (Settings > System > Advanced > Control by mobile apps > Network access).',
          )
        if (status >= 400) throw new Error(`input failed (HTTP ${status})`)
      }
      return { id, chunks: chunks.length }
    },

    // Query the media player state via ECP (no auth, no render-thread contention) — reliable during
    // fullscreen video where sgnodes stalls. Returns { state, position, duration } (ms, when present).
    async mediaPlayer() {
      const { text } = await ecpGet('/query/media-player')
      return parseMediaPlayer(text)
    },

    // Capture a dev screenshot to a PNG/JPG buffer (queued with a 500 ms end-to-start gap).
    screenshot() {
      if (!password) return Promise.reject(new Error('screenshot requires the device dev --password'))
      return defaultQueue.run(qkey, 'screenshot', captureScreenshot)
    },

    // Installer `Delete` of the sideloaded app (POST /plugin_install, mysubmit=Delete; Digest auth). Frees the
    // device from a halted app or a stuck installer page. Resolves { ok, message } and throws only when the
    // installer cannot be reached or refuses the credentials. Queued, and never retried after a response.
    deleteApp() {
      if (!password) return Promise.reject(new Error('installer Delete requires the device dev --password'))
      return defaultQueue.run(
        qkey,
        'other',
        async () => {
          const { body, contentType } = multipart([
            { name: 'mysubmit', value: 'Delete' },
            { name: 'archive', filename: '', contentType: 'application/octet-stream', data: Buffer.alloc(0) },
          ])
          const r = await digestFetch(`${installerBase}/plugin_install`, '/plugin_install', {
            user: 'rokudev',
            password,
            method: 'POST',
            body,
            headers: { 'Content-Type': contentType },
            signal: AbortSignal.timeout(10000),
          })
          const html = await r.text().catch(() => '')
          if (r.status === 401)
            throw Object.assign(new Error('installer Delete refused: wrong dev password (HTTP 401)'), {
              code: 'INSTALLER_AUTH',
            })
          if (r.status >= 400)
            return { status: r.status, ok: false, message: `installer Delete failed (HTTP ${r.status})` }
          const fail = html.match(/Delete Failure:?\s*([^<\r\n]*)/i)
          return {
            status: r.status,
            ok: !fail,
            message: fail ? `installer Delete failed: ${fail[0].trim()}` : 'deleted',
          }
        },
        { idempotent: false },
      )
    },

    // What is in front right now: { id, name, type, version, uiLocation, home }. See parseActiveApp.
    async activeApp() {
      const { status, text } = await ecpGet('/query/active-app')
      if (status !== 200) throw new Error(`active-app HTTP ${status}`)
      return parseActiveApp(text)
    },

    // True on any Home shape (never keyed on firmware version).
    async isHome() {
      return (await this.activeApp()).home
    },

    // Low-level escape hatches (used by sgnodes.js for the query endpoints).
    ecpGet,
    ecpPost,
    base,
  }
}

// ECP /input limits (measured on a device, DQ-C54 D): a request line of 4,082 characters is accepted and 4,083 gives
// HTTP 400. Each chunk's query string stays at or under INPUT_CHUNK_MAX, which keeps margin below that.
const INPUT_CHUNK_MAX = 3500

// Split a command (a string, or an object sent as JSON) into /input query strings
// `bt=<id>&tk=<token>&s=<seq>&n=<total>&d=<data>`. `d` is a slice of the command text. Each character is encoded with
// encodeURIComponent, so `:` and `/` (and every reserved character) are percent-encoded; `-_.` and alphanumerics stay as
// they are. An escape is never split across chunks. The whole query, token included, is at most `max` characters. The
// receiver checks tk, then joins the slices in seq order. Pure.
function buildInputChunks(command, { token, id, max = INPUT_CHUNK_MAX } = {}) {
  const text = typeof command === 'string' ? command : JSON.stringify(command)
  if (typeof text !== 'string') throw new Error('input: command must be a string or JSON-serializable')
  if (text === '') throw new Error('input: command is empty')
  if (!text.isWellFormed()) throw new Error('input: command contains a lone surrogate (not valid text)')
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(token)) {
    throw new Error(
      'input: a hub token is required (the per-build token, 16-64 chars of [A-Za-z0-9_-]); pass { token } or createDevice({ hubToken })',
    )
  }
  const cid = id || crypto.randomBytes(6).toString('hex')
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(cid)) throw new Error('input: id must be 1-32 chars of [A-Za-z0-9_-]')
  const room = max - `bt=${cid}&tk=${token}&s=9999&n=9999&d=`.length
  const enc = (ch) =>
    encodeURIComponent(ch).replace(/[!'()*~]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  const parts = []
  let cur = ''
  for (const ch of text) {
    const e = enc(ch)
    if (e.length > room) throw new Error('input: chunk size too small')
    if (cur.length + e.length > room) {
      parts.push(cur)
      cur = ''
    }
    cur += e
  }
  if (cur) parts.push(cur)
  if (parts.length > 64)
    throw new Error(`input: command needs ${parts.length} chunks (the receiver accepts at most 64)`)
  return { id: cid, chunks: parts.map((d, i) => `bt=${cid}&tk=${token}&s=${i}&n=${parts.length}&d=${d}`) }
}

// Parse a /query/media-player XML response → { state, position, duration }. Pure (testable).
// Roku states include: close, startup, buffer, play, pause, finished, error.
function parseMediaPlayer(xml) {
  const text = String(xml || '')
  const state = (text.match(/<player\b[^>]*\bstate="([^"]*)"/i) || [])[1] || 'none'
  const position = (text.match(/<position>\s*(\d+)/i) || [])[1]
  const duration = (text.match(/<duration>\s*(\d+)/i) || [])[1]
  return { state, position: position ? Number(position) : null, duration: duration ? Number(duration) : null }
}

// Parse a /query/active-app XML response → { id, name, type, version, uiLocation, home }. Pure (testable).
// Home is recognised by shape, never by firmware: a bare `<app>Roku</app>` (idle), the transient
// `id="native-ui"` seen right after a Home press, and the Dynamic Menu (`type="home"`). All three occur on one
// firmware. Anything else (dev channel, an installed channel) is not Home.
function parseActiveApp(xml) {
  const m = String(xml || '').match(/<app\b([^>]*?)(?:\/>|>([^<]*)<\/app>)/i)
  if (!m) return { id: null, name: null, type: null, version: null, uiLocation: null, home: false }
  const attr = (n) => (m[1].match(new RegExp(`\\b${n}="([^"]*)"`, 'i')) || [])[1] || null
  const id = attr('id')
  const type = attr('type')
  const name = (m[2] || '').trim() || null
  const home = type === 'home' || id === 'native-ui' || (id === null && name === 'Roku')
  return { id, name, type, version: attr('version'), uiLocation: attr('ui-location'), home }
}

// /query/apps -> [{ id, type, version, name }] (attributes may be missing: null). The dev channel is id="dev".
function parseApps(xml) {
  const out = []
  const re = /<app\b([^>]*?)(?:\/>|>([^<]*)<\/app>)/gi
  let m
  while ((m = re.exec(String(xml || '')))) {
    const attr = (n) => (m[1].match(new RegExp(`\\b${n}="([^"]*)"`, 'i')) || [])[1] || null
    out.push({ id: attr('id'), type: attr('type'), version: attr('version'), name: (m[2] || '').trim() || null })
  }
  return out
}

module.exports = {
  DEVICE_INFO_TTL_MS,
  deviceInfoCache,
  SCREENSHOT_FETCH_TIMEOUT_MS,
  digestFetch,
  createDevice,
  queueKey,
  parseActiveApp,
  parseApps,
  sniffImageExt,
  buildDigestHeader,
  parseChallenge,
  multipart,
  parseMediaPlayer,
  buildInputChunks,
  INPUT_CHUNK_MAX,
}
