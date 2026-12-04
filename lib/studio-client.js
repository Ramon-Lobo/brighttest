'use strict'
// A read-only client for a Studio running on this machine, used by `state get --studio` and `net list --studio`.
// It finds the Studio that already holds the device (lease record, then a port probe, confirmed through
// GET /api/lease) and reads JSON from it. It takes no lease, sends only GET requests, and never sends an Origin or
// Sec-Fetch-Site header, a cookie or raw=1: Studio treats such a request as a trusted local client and masks the
// values. This module exports no other HTTP verb.

const http = require('http')

const PROBE_PORTS = [8700, 8701, 8702, 8703, 8704, 8705, 8706, 8707, 8708, 8709]
const CONNECT_TIMEOUT_MS = 500
const CONFIRM_TIMEOUT_MS = 2000
const DEFAULT_READ_TIMEOUT_MS = 15000
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024
const LOOPBACK = { '127.0.0.1': '127.0.0.1', localhost: '127.0.0.1', '[::1]': '[::1]' }

// Codes: USAGE (exit 2), LEASE_DIR (78), DEVICE_BUSY (75), STUDIO_NOT_FOUND (69), STUDIO_UNREACHABLE and
// STUDIO_NO_HUB (1).
function clientError(code, message, data) {
  const e = Object.assign(new Error(message), { code })
  if (data !== undefined) e.data = data
  return e
}

/** A Studio URL: http, a loopback host, an explicit port, nothing else. Returns { base, port }; throws USAGE. */
function parseStudioUrl(raw) {
  const refuse = () =>
    clientError(
      'USAGE',
      '--studio reads only a Studio on this machine: --studio-url must look like http://127.0.0.1:8700 ' +
        '(http, 127.0.0.1, localhost or [::1], a port, no user, path, query or fragment)',
    )
  const m = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})\/?$/i.exec(String(raw == null ? '' : raw).trim())
  if (!m) throw refuse()
  const port = Number(m[2])
  if (!(port >= 1 && port <= 65535)) throw refuse()
  return { base: `http://${LOOPBACK[m[1].toLowerCase()]}:${port}`, port }
}

// One GET. Resolves { status, text }. Rejects with STUDIO_UNREACHABLE (refused, reset, timeout, oversized).
function httpGet(base, pathAndQuery, { timeoutMs, connectMs }) {
  return new Promise((resolve, reject) => {
    let done = false
    const timers = []
    const finish = (fn, v) => {
      if (done) return
      done = true
      for (const t of timers) clearTimeout(t)
      fn(v)
    }
    const fail = (why) => finish(reject, clientError('STUDIO_UNREACHABLE', `Studio at ${base} ${why}`))
    let req
    try {
      req = http.get(
        base + pathAndQuery,
        {
          agent: false,
          headers: {
            Accept: 'application/json',
            'User-Agent': `brighttest-cli/${require('../package.json').version}`,
            Connection: 'close',
          },
        },
        (res) => {
          const chunks = []
          let size = 0
          res.on('data', (c) => {
            size += c.length
            if (size > MAX_RESPONSE_BYTES) {
              fail(`sent more than ${MAX_RESPONSE_BYTES / 1024 / 1024} MB`)
              req.destroy()
              return
            }
            chunks.push(c)
          })
          res.on('end', () => finish(resolve, { status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }))
          res.on('error', () => fail('closed the connection'))
        },
      )
    } catch (e) {
      return fail(`could not be reached (${e.message})`)
    }
    timers.push(
      setTimeout(
        () => {
          fail(`did not answer within ${Math.round(timeoutMs / 100) / 10}s`)
          req.destroy()
        },
        Math.max(1, timeoutMs),
      ),
    )
    if (connectMs) {
      const t = setTimeout(() => {
        fail('did not accept a connection')
        req.destroy()
      }, connectMs)
      timers.push(t)
      req.on('socket', (s) => {
        if (s.connecting) s.once('connect', () => clearTimeout(t))
        else clearTimeout(t)
      })
    }
    req.on('error', (e) => fail(e && e.code === 'ECONNREFUSED' ? 'refused the connection' : `could not be reached`))
  })
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * GET a JSON document from a Studio. Resolves the parsed body on 200. Throws DEVICE_BUSY (423: Studio does not hold
 * the device), STUDIO_NO_HUB (503 NO_HUB), STUDIO_UNREACHABLE (connection failure, timeout, any other status, a
 * body that is not JSON).
 * @param {string} base `http://127.0.0.1:<port>` from parseStudioUrl or findStudio
 * @param {string} pathAndQuery e.g. `/api/state?fresh=1`
 * @param {{ timeoutMs?: number, connectMs?: number }} [o]
 */
async function getJson(
  base,
  pathAndQuery,
  { timeoutMs = DEFAULT_READ_TIMEOUT_MS, connectMs = CONNECT_TIMEOUT_MS } = {},
) {
  const r = await httpGet(base, pathAndQuery, { timeoutMs, connectMs })
  const body = parseJson(r.text)
  const msg = body && typeof body === 'object' && typeof body.error === 'string' ? body.error : null
  if (r.status === 423) throw clientError('DEVICE_BUSY', msg || 'Studio no longer holds the device', { studio: base })
  if (r.status === 503 && body && body.code === 'NO_HUB')
    throw clientError('STUDIO_NO_HUB', msg || 'Studio has no instrument hub running')
  if (r.status !== 200)
    throw clientError('STUDIO_UNREACHABLE', `Studio at ${base} answered ${r.status}${msg ? `: ${msg}` : ''}`)
  if (body === undefined || body === null || typeof body !== 'object')
    throw clientError('STUDIO_UNREACHABLE', `Studio at ${base} did not answer with JSON`)
  return body
}

const bareHost = (h) =>
  String(h == null ? '' : h)
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')

// Does the Studio at `base` hold `host` right now? Returns null when yes, else the reason. host may be empty (a
// --studio-url without a device): then any held device counts.
async function confirmHolding(base, host) {
  let info
  try {
    info = await getJson(base, '/api/lease', { timeoutMs: CONFIRM_TIMEOUT_MS })
  } catch (e) {
    return e.code === 'STUDIO_UNREACHABLE' ? e.message.replace(/^Studio at \S+ /, 'nothing answers: ') : e.message
  }
  if (typeof info.holding !== 'boolean' || !('host' in info)) return 'it is not a brighttest Studio'
  if (info.pool) {
    const mine = info.poolState && Array.isArray(info.poolState.holders) ? info.poolState.holders : []
    const hit = mine.find((h) => h && h.mine === true && (!host || bareHost(h.host) === bareHost(host)))
    return hit ? null : `the Studio does not hold ${host || 'a device'}`
  }
  if (info.yielded) return 'the Studio yielded the device'
  if (!info.holding) return 'the Studio does not hold the device'
  if (!info.host) return 'the Studio has no device (a simulator Studio)'
  if (host && bareHost(info.host) !== bareHost(host)) return `the Studio holds another device (${info.host})`
  return null
}

/**
 * Find the Studio that holds a device and confirm it. No lease is taken and no device is contacted.
 * With `url` that Studio is confirmed (and must hold `host` when a host is given). Without it the lease record of
 * `host` names the Studio (purpose `studio :<port>`); a plain `studio` purpose probes 8700-8709.
 * Resolves { base, port, via: 'url'|'lease'|'probe', host }.
 * Throws USAGE (bad URL), LEASE_DIR, DEVICE_BUSY (a non-Studio holds the device), STUDIO_NOT_FOUND.
 * @param {{ host?: string, ecpPort?: number|string, url?: string, env?: object, deps?: object }} o
 */
async function findStudio({ host, ecpPort, url, env = process.env, deps = {} } = {}) {
  const confirm = deps.confirm || confirmHolding
  const ports = deps.probePorts || PROBE_PORTS
  const notFound = (why) =>
    clientError(
      'STUDIO_NOT_FOUND',
      host
        ? `no Studio holds ${host}: ${why}; run without --studio, or start \`brighttest studio\` on it`
        : `no Studio answers there: ${why}`,
    )
  if (url !== undefined && url !== null) {
    const u = parseStudioUrl(url)
    const why = await confirm(u.base, host || '')
    if (why) throw notFound(why)
    return { base: u.base, port: u.port, via: 'url', host: host || null }
  }
  if (!host) throw clientError('USAGE', 'no device host: pass --host or set ROKU_HOST, or pass --studio-url')

  const L = deps.lease || require('./device-lease')
  let holder = null
  try {
    const keys = [await L.normalizeKey(host, { port: ecpPort })]
    const ident = deps.recalledKey || require('./device-identity').recalledKey
    const recalled = ident(L.defaultDir(env), host, ecpPort)
    if (recalled) keys.unshift(recalled)
    for (const key of keys) {
      const s = (L.status({ env, key }) || [])[0]
      if (s && s.holder && !s.stale) {
        holder = s.holder.holder || {}
        break
      }
    }
  } catch (e) {
    throw clientError('LEASE_DIR', `the device lease directory is not usable: ${e && e.message ? e.message : e}`)
  }
  if (!holder) throw notFound('the device is free')
  const purpose = String(holder.purpose || '')
  const m = /^studio(?: :(\d{1,5}))?$/.exec(purpose)
  if (!m)
    throw clientError(
      'DEVICE_BUSY',
      `${host} is held by ${holder.agent || 'another agent'} (${purpose || 'no purpose'}), not by a Studio`,
      { agent: holder.agent || null, purpose },
    )
  if (m[1]) {
    if (!(Number(m[1]) >= 1 && Number(m[1]) <= 65535))
      throw notFound(`the lease record names an invalid Studio port (${m[1]})`)
    const u = parseStudioUrl(`http://127.0.0.1:${m[1]}`)
    const why = await confirm(u.base, host)
    if (why) throw notFound(why)
    return { base: u.base, port: u.port, via: 'lease', host }
  }
  const why = []
  for (const port of ports) {
    const base = `http://127.0.0.1:${port}`
    const r = await confirm(base, host)
    if (!r) return { base, port, via: 'probe', host }
    why.push(`:${port} ${r}`)
  }
  throw notFound(`probed ports ${ports[0]}-${ports[ports.length - 1]}, none holds it (${why[0]})`)
}

module.exports = { parseStudioUrl, findStudio, getJson, PROBE_PORTS }
