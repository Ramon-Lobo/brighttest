'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const dgram = require('dgram')

// Device resolution, credential cache, and SSDP discovery — shared by the CLI and the studio.
//
// Credentials resolve with precedence: explicit flag → environment (process env + a project .env) →
// cache (the last device connected). The cache lives at ~/.brighttest/devices.json (0600) and maps a
// host to its dev password + name, plus the last host used, so you don't have to pass --host/--password
// every time. Roku dev passwords are low-sensitivity local-network secrets; they're stored in plaintext
// in your home dir with owner-only permissions.

// Cache path is overridable via BRIGHTTEST_CACHE (used by tests); defaults to ~/.brighttest/devices.json.
const cacheFile = () => process.env.BRIGHTTEST_CACHE || path.join(os.homedir(), '.brighttest', 'devices.json')

// ---- project .env (KEY=value lines; quotes optional) ------------------------------------------
function loadDotEnv(dir) {
  const out = {}
  try {
    for (const line of fs.readFileSync(path.join(dir || process.cwd(), '.env'), 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
      if (!m) continue
      let v = m[2]
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
      out[m[1]] = v
    }
  } catch {
    /* no .env */
  }
  return out
}

// ---- credential cache -------------------------------------------------------------------------
function loadCache() {
  try {
    return JSON.parse(fs.readFileSync(cacheFile(), 'utf8'))
  } catch {
    return { devices: {}, lastHost: null }
  }
}
function saveCache(cache) {
  try {
    const f = cacheFile()
    fs.mkdirSync(path.dirname(f), { recursive: true })
    // Atomic: write a private tmp file (unique per process+call) then rename over the target, so a
    // concurrent reader or writer never sees a torn file. Note: read-modify-write can still lose an update.
    const tmp = `${f}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    try {
      fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), { mode: 0o600 })
      fs.chmodSync(tmp, 0o600)
      fs.renameSync(tmp, f)
    } catch (e) {
      try {
        fs.unlinkSync(tmp)
      } catch {
        /* already gone */
      }
      throw e
    }
  } catch {
    /* best-effort */
  }
}
function rememberDevice(host, password, name) {
  if (!host) return
  const c = loadCache()
  const prev = c.devices[host] || {}
  c.devices[host] = {
    name: name || prev.name || null,
    password: password ?? prev.password ?? null,
    lastUsed: Date.now(),
  }
  c.lastHost = host
  saveCache(c)
}
function cachedPassword(host) {
  return (loadCache().devices[host] || {}).password || null
}
function cachedDevices() {
  const c = loadCache()
  return Object.entries(c.devices).map(([host, d]) => ({
    host,
    name: d.name,
    hasPassword: !!d.password,
    lastUsed: d.lastUsed,
    last: host === c.lastHost,
  }))
}

// ---- ECP port ---------------------------------------------------------------------------------
// The ECP port is separate from --host (which keeps its `ip[:pw]` syntax): --ecp-port / ROKU_ECP_PORT,
// flag wins over env, default 8060. Returns an integer 1..65535; throws on an invalid value.
const DEFAULT_ECP_PORT = 8060
function resolveEcpPort(flag, env = process.env) {
  const raw = flag !== undefined && flag !== null && flag !== '' ? flag : env.ROKU_ECP_PORT
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_ECP_PORT
  const s = String(raw).trim()
  const n = Number(s)
  if (!/^\d+$/.test(s) || n < 1 || n > 65535) throw new Error(`invalid ECP port "${s}" (expected 1-65535)`)
  return n
}

// ---- resolution -------------------------------------------------------------------------------
// Returns { host, password, source, dotenvPath? } where source ∈ flag | env | dotenv | cache | none.
// `env` is the process environment, `dotenv` a ROKU_HOST line in the project .env (the process env wins).
function resolveDevice({ host, password, cwd } = {}) {
  const dot = loadDotEnv(cwd)
  const env = { ...dot, ...process.env }
  const cache = loadCache()
  const h = host || env.ROKU_HOST || cache.lastHost || null
  let p = password || env.ROKU_PASSWORD || null
  if (!p && h) p = cachedPassword(h)
  const source = host
    ? 'flag'
    : process.env.ROKU_HOST
      ? 'env'
      : dot.ROKU_HOST
        ? 'dotenv'
        : cache.lastHost
          ? 'cache'
          : 'none'
  const out = { host: h, password: p, source }
  if (source === 'dotenv') out.dotenvPath = path.join(cwd || process.cwd(), '.env')
  return out
}

// ---- SSDP discovery ---------------------------------------------------------------------------
// Roku devices answer an SSDP M-SEARCH for `roku:ecp`. Collect responders, then enrich each with its
// device-info (name + model). Pure Node (dgram + fetch); no dependencies.
function ssdpSearch({ timeoutMs = 3000 } = {}) {
  return new Promise((resolve) => {
    const found = new Map()
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    const probe = Buffer.from(
      [
        'M-SEARCH * HTTP/1.1',
        'HOST: 239.255.255.250:1900',
        'MAN: "ssdp:discover"',
        'ST: roku:ecp',
        'MX: 3',
        '',
        '',
      ].join('\r\n'),
    )
    sock.on('message', (buf) => {
      const m = /LOCATION:\s*http:\/\/(\d+\.\d+\.\d+\.\d+):8060/i.exec(buf.toString())
      if (m && !found.has(m[1])) found.set(m[1], { host: m[1] })
    })
    sock.on('error', () => {})
    sock.bind(() => {
      try {
        sock.setBroadcast(true)
      } catch {}
      const send = () => {
        try {
          sock.send(probe, 0, probe.length, 1900, '239.255.255.250')
        } catch {}
      }
      send()
      setTimeout(send, 250)
    })
    setTimeout(() => {
      try {
        sock.close()
      } catch {}
      resolve([...found.values()])
    }, timeoutMs)
  })
}

// ---- device capability parser -----------------------------------------------------------------
// Pure: device-info XML text -> capability record. Missing/empty tags -> null; never throws.
function parseDeviceInfo(xml) {
  const text = typeof xml === 'string' ? xml : ''
  const raw = (tag) => {
    const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`, 'i').exec(text)
    const v = m ? m[1].trim() : ''
    return v === '' ? null : v
  }
  const bool = (tag) => {
    const v = raw(tag)
    return v === null ? null : v.toLowerCase() === 'true'
  }
  return {
    developerEnabled: bool('developer-enabled'),
    ecpSettingMode: raw('ecp-setting-mode'),
    softwareVersion: raw('software-version'),
    softwareBuild: raw('software-build'),
    brightscriptDebuggerVersion: raw('brightscript-debugger-version'),
    videoMode: raw('video-mode') ?? raw('ui-resolution'),
    videoModeSource: raw('video-mode') !== null ? 'video-mode' : raw('ui-resolution') !== null ? 'ui-resolution' : null,
    uiResolution: raw('ui-resolution'),
    isTv: bool('is-tv'),
    isStick: bool('is-stick'),
    serial: raw('serial-number'),
  }
}

async function deviceInfo(host, timeoutMs = 1500, ecpPort = resolveEcpPort()) {
  try {
    const r = await fetch(`http://${host}:${ecpPort}/query/device-info`, { signal: AbortSignal.timeout(timeoutMs) })
    const t = await r.text()
    const g = (tag) => ((new RegExp(`<${tag}>([^<]*)</${tag}>`, 'i').exec(t) || [])[1] || '').trim()
    return {
      name: g('user-device-name') || g('friendly-device-name') || g('default-device-name') || 'Roku',
      model: g('friendly-model-name') || g('model-name') || '',
      id: g('serial-number') || host,
    }
  } catch {
    return { name: 'Roku', model: '', id: host }
  }
}

async function discover(opts) {
  const list = await ssdpSearch(opts)
  await Promise.all(
    list.map(async (d) => Object.assign(d, await deviceInfo(d.host), { hasPassword: !!cachedPassword(d.host) })),
  )
  return list.sort((a, b) => a.host.localeCompare(b.host))
}

module.exports = {
  cacheFile,
  loadDotEnv,
  loadCache,
  saveCache,
  rememberDevice,
  cachedPassword,
  cachedDevices,
  resolveDevice,
  resolveEcpPort,
  DEFAULT_ECP_PORT,
  discover,
  deviceInfo,
  parseDeviceInfo,
}
