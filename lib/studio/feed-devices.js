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

// Newer ffmpeg appends machine tags to each avfoundation name: ` [uid:<id>]`, ` [serial:<n>]`, in any number and
// order. The label is what a user types back into --feed (':' is refused there), so every trailing `[key:value]` tag is
// dropped and kept apart; a bracket in the middle of a name, or without a `key:`, is part of the name. Names without a
// tag (older ffmpeg) pass through unchanged.
const TAG_RE = /\s*\[([A-Za-z][\w-]*):([^\]]*)\]\s*$/
function splitTags(text) {
  let name = String(text)
  const tags = {}
  for (;;) {
    const m = TAG_RE.exec(name)
    if (!m || m.index === 0) break // a name that is only a tag keeps it
    tags[m[1].toLowerCase()] = m[2]
    name = name.slice(0, m.index)
  }
  return { name: name.trim(), tags }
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
    if (m) {
      const { name, tags } = splitTags(m[2])
      const d = { label: name || m[2], ref: m[1], index: Number(m[1]) }
      if (tags.uid) d.uid = tags.uid
      if (tags.serial) d.serial = tags.serial
      out.push(d)
    }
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

// A device spec from config or a flag: `<name>` or `index:<n>`. Refuses URLs, quotes, ':' (avfoundation separator) and
// control characters. A name copied from an older listing (with its `[uid:...]` / `[serial:...]` tags) is accepted: the
// tags are split off, `name` is the clean label and `uid` (when the tags carry one) is used to match.
function validateSpec(spec) {
  const bad = { ok: false, code: 'FEED_SPEC_INVALID' }
  if (typeof spec !== 'string') return bad
  if (spec.includes('://')) return bad
  const idx = /^index:(\d{1,2})$/.exec(spec)
  if (idx) return Number(idx[1]) <= 63 ? { ok: true, spec, index: Number(idx[1]) } : bad
  const { name, tags } = splitTags(spec)
  if (name.length < 1 || name.length > MAX_NAME) return bad
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f"'`:]/.test(name)) return bad
  const out = { ok: true, spec: name, name }
  if (tags.uid) out.uid = tags.uid
  return out
}

const sameName = (a, b) => String(a).toLowerCase() === String(b).toLowerCase()

// The stable identity of a listed device: its uid when the listing has one, else its exact clean name. For a device
// found through `index:N` without a uid the index is kept too: identical names (a capture node and its sibling) are
// then told apart by the index they had, while the name still has to match.
function identityOf(d, viaIndex = false) {
  if (d.uid) return { uid: d.uid, name: d.label }
  return viaIndex ? { name: d.label, index: d.index } : { name: d.label }
}

// Match an identity against a fresh listing: the uid when there is one, else the clean name (case-insensitive). Never a
// fallback to another device: none listed is NOT_FOUND, several are AMBIGUOUS.
function resolveIdentity(identity, list) {
  const devices = Array.isArray(list) ? list : []
  let hits = []
  const viaIndex = !!identity && !identity.uid && identity.index !== undefined
  if (identity && identity.uid) hits = devices.filter((d) => d.uid === identity.uid)
  else if (identity && identity.name !== undefined) {
    // an index identity: the device still at its remembered index with the same name is the one; only when that name
    // moved is the name searched, and it must then be unique
    const same = viaIndex ? devices.filter((d) => d.index === identity.index && sameName(d.label, identity.name)) : []
    hits = same.length ? same : devices.filter((d) => sameName(d.label, identity.name))
  }
  if (hits.length === 0) return { code: 'FEED_DEVICE_NOT_FOUND' }
  if (hits.length > 1) return { code: 'FEED_DEVICE_AMBIGUOUS' }
  return { ref: hits[0].ref, label: hits[0].label, index: hits[0].index, identity: identityOf(hits[0], viaIndex) }
}

// Resolve a spec against a fresh listing: a clean name (case-insensitive), a uid-tagged name, or an exact index; never a
// fallback to another device. The answer carries the identity of what was found, for later starts.
function resolveDevice(spec, list) {
  const v = validateSpec(spec)
  if (!v.ok) return { code: v.code }
  const devices = Array.isArray(list) ? list : []
  if (v.name === undefined) {
    const d = devices.find((x) => x.index === v.index)
    if (!d) return { code: 'FEED_DEVICE_NOT_FOUND' }
    return { ref: d.ref, label: d.label, index: d.index, identity: identityOf(d, true) }
  }
  if (v.uid) {
    const byUid = resolveIdentity({ uid: v.uid }, devices)
    if (!byUid.code) return byUid // an old tagged label: its uid wins; when that uid is gone the clean name is tried
  }
  return resolveIdentity({ name: v.name }, devices)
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
  resolveIdentity,
  splitTags,
  scrubEnv,
  defaultRun,
  NO_FFMPEG_NOTE,
  TIMEOUT_NOTE,
}
