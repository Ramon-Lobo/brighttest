'use strict'
// Capture-device listing for the Studio capture bridge: which local cameras and capture cards ffmpeg could read.
// Nothing here opens a device or touches a Roku. ffmpeg is optional: when it is not on PATH the listing carries a note.
const fs = require('fs')
const { execFile } = require('child_process')

const LIST_TIMEOUT_MS = 5000
const NO_FFMPEG_NOTE = 'ffmpeg not found on PATH'
const TIMEOUT_NOTE = 'ffmpeg did not answer in time'
const MAX_NAME = 128
const ENV_ALLOW = ['PATH', 'HOME', 'TMPDIR', 'SystemRoot', 'PATHEXT', 'LANG']

// Every ffmpeg Studio starts gets an allow-list of variables, never Studio's own environment (passwords, tokens).
function scrubEnv(env) {
  const out = {}
  for (const k of ENV_ALLOW) if (env && env[k] !== undefined) out[k] = env[k]
  return out
}

// Newer ffmpeg appends ` [uid:<id>]` to each avfoundation name. The label is what a user types back into --feed (':'
// is refused there), so the suffix is dropped; names without a suffix (older ffmpeg) pass through unchanged.
function stripUid(name) {
  return name.replace(/\s*\[uid:[^\]]*\]\s*$/i, '') || name
}

// macOS: the "video devices" block of `ffmpeg -f avfoundation -list_devices true -i ""` (stderr), `[<n>] <name>`.
function parseAvfoundation(stderr) {
  const out = []
  let inVideo = false
  for (const raw of String(stderr || '').split(/\r?\n/)) {
    const line = raw.replace(/^\[[^\]]*@[^\]]*\]\s*/, '')
    if (/AVFoundation video devices/i.test(line)) {
      inVideo = true
      continue
    }
    if (/AVFoundation audio devices/i.test(line)) {
      inVideo = false
      continue
    }
    const m = inVideo && /^\[(\d+)\]\s+(.+?)\s*$/.exec(line)
    if (m) out.push({ label: stripUid(m[2]), ref: m[1], index: Number(m[1]) })
  }
  return out
}

// Windows: `ffmpeg -list_devices true -f dshow -i dummy` (stderr). Older builds group by a "video devices" heading,
// newer ones tag each name with (video), (audio) or (none). "Alternative name" lines are skipped.
function parseDshow(stderr) {
  const out = []
  let section = null
  for (const raw of String(stderr || '').split(/\r?\n/)) {
    const line = raw.replace(/^\[dshow\s*@[^\]]*\]\s*/, '')
    if (/DirectShow video devices/i.test(line)) {
      section = 'video'
      continue
    }
    if (/DirectShow audio devices/i.test(line)) {
      section = 'audio'
      continue
    }
    if (/^\s*Alternative name/i.test(line)) continue
    const m = /^\s*"(.+)"(?:\s+\((video|audio|none)\))?\s*$/.exec(line)
    if (!m) continue
    const kind = m[2] || section
    if (kind === 'video') out.push({ label: m[1], ref: m[1], index: out.length })
  }
  return out
}

// Linux: entries are { file: 'video<N>', name } read from /sys/class/video4linux (no ffmpeg needed).
function parseV4l2(entries) {
  const out = []
  for (const e of entries || []) {
    const m = /^video(\d{1,2})$/.exec(String(e && e.file))
    const label = String((e && e.name) || '').trim()
    if (m && label) out.push({ label, ref: `/dev/video${m[1]}`, index: Number(m[1]) })
  }
  return out.sort((a, b) => a.index - b.index)
}

// Parse the v4l2 fixture/dump shape: one `video<N>\t<name>` per line.
function v4l2FromText(text) {
  return parseV4l2(
    String(text || '')
      .split(/\r?\n/)
      .map((l) => {
        const i = l.indexOf('\t')
        return i < 0 ? null : { file: l.slice(0, i), name: l.slice(i + 1) }
      })
      .filter(Boolean),
  )
}

// A device spec from config or a flag: `<name>` or `index:<n>`. Refuses URLs, quotes, ':' (avfoundation separator) and control characters.
function validateSpec(spec) {
  const bad = { ok: false, code: 'FEED_SPEC_INVALID' }
  if (typeof spec !== 'string') return bad
  if (spec.includes('://')) return bad
  const idx = /^index:(\d{1,2})$/.exec(spec)
  if (idx) return Number(idx[1]) <= 63 ? { ok: true, spec, index: Number(idx[1]) } : bad
  if (spec.length < 1 || spec.length > MAX_NAME) return bad
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f"'`:]/.test(spec)) return bad
  if (!spec.trim()) return bad
  return { ok: true, spec, name: spec }
}

// Resolve a spec against a fresh listing: exact label (or exact index) only, never a fallback to another device.
function resolveDevice(spec, list) {
  const v = validateSpec(spec)
  if (!v.ok) return { code: v.code }
  const devices = Array.isArray(list) ? list : []
  const hits =
    v.name !== undefined ? devices.filter((d) => d.label === v.name) : devices.filter((d) => d.index === v.index)
  if (hits.length === 0) return { code: 'FEED_DEVICE_NOT_FOUND' }
  if (hits.length > 1) return { code: 'FEED_DEVICE_AMBIGUOUS' }
  return { ref: hits[0].ref, label: hits[0].label }
}

// Default runner: ffmpeg's listing goes to stderr and exits non-zero, so stderr is returned either way. A missing
// binary rejects with code ENOENT. On the timeout the child gets SIGKILL (SIGTERM can be ignored by an ffmpeg stuck in
// device enumeration) and the call rejects with code ETIMEDOUT, so the listing always returns in bounded time.
function defaultRun(args, { bin = 'ffmpeg', timeoutMs = LIST_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      {
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 1 << 20,
        env: scrubEnv(process.env),
      },
      (err, _out, stderr) => {
        if (err && err.code === 'ENOENT') return reject(err)
        if (err && err.killed) return reject(Object.assign(new Error(TIMEOUT_NOTE), { code: 'ETIMEDOUT' }))
        resolve(String(stderr || ''))
      },
    )
  })
}

function readSysfs(fsImpl) {
  const base = '/sys/class/video4linux'
  let names
  try {
    names = fsImpl.readdirSync(base)
  } catch {
    return []
  }
  return names.map((file) => {
    let name = ''
    try {
      name = String(fsImpl.readFileSync(`${base}/${file}/name`, 'utf8'))
    } catch {
      /* unreadable entry: skipped by the parser */
    }
    return { file, name }
  })
}

// List capture devices: `{ devices: [{ label, ref, index }], note? }`. Never throws; a missing ffmpeg or a failed
// listing gives an empty list and a note.
async function listDevices({ platform = process.platform, run = defaultRun, fsImpl = fs } = {}) {
  try {
    if (platform === 'linux') return { devices: parseV4l2(readSysfs(fsImpl)) }
    if (platform === 'darwin')
      return {
        devices: parseAvfoundation(
          await run(['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', '']),
        ),
      }
    if (platform === 'win32')
      return { devices: parseDshow(await run(['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'])) }
    return { devices: [], note: `capture device listing is not supported on ${platform}` }
  } catch (e) {
    if (e && e.code === 'ENOENT') return { devices: [], note: NO_FFMPEG_NOTE }
    if (e && e.code === 'ETIMEDOUT') return { devices: [], note: TIMEOUT_NOTE }
    return { devices: [], note: 'could not list capture devices' }
  }
}

module.exports = {
  listDevices,
  parseAvfoundation,
  parseDshow,
  parseV4l2,
  v4l2FromText,
  validateSpec,
  resolveDevice,
  scrubEnv,
  defaultRun,
  NO_FFMPEG_NOTE,
  TIMEOUT_NOTE,
}
