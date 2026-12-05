'use strict'
// `brighttest net capture`: a bounded, foreground owner of the instrument hub. It takes a command lease, serves the
// hub with a net proxy for as long as it runs, prints one line per exchange, and on stop writes a redacted NDJSON log
// (and optionally a redacted HAR). Bodies are never written to the NDJSON; values are always masked.
//
// Exit codes: 0 normal end (duration, Ctrl-C), the child's code with `-- <command>`, 1 hub or file failure,
// 2 usage / config / preflight, 75 device busy, 77 lease lost, 78 lease dir unusable.

const fs = require('fs')
const os = require('os')
const path = require('path')
const { sanitizeLines, jsonSafe } = require('./tui')
const { parseDurationMs, formatDuration } = require('./common/duration')
const { EXPIRE_MARGIN_MS } = require('./lease/core')

const DEFAULT_DURATION_MS = 120 * 1000
const NO_HELLO_HINT_MS = 35 * 1000
const START_ALLOWANCE_MS = 5000 // time from lease acquire to the first timer, kept clear of the lease deadline
const CHILD_GRACE_MS = 5000
const LEASE_CODES = { 2: 'USAGE', 75: 'LEASE_BUSY', 77: 'LEASE_LOST', 78: 'LEASE_DIR' }

const pad2 = (n) => String(n).padStart(2, '0')
function stamp(d) {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
}

function scrub(text, secrets) {
  let s = String(text)
  for (const x of secrets) if (x) s = s.split(x).join('<hidden>')
  return s
}

function humanBytes(n) {
  if (n == null) return '-'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/**
 * Display filters (--method, --url, --status): a row is shown when it matches every filter given. The file keeps
 * everything. Throws an Error with .code USAGE on a bad value.
 */
function makeFilter(opts, rules) {
  const method = opts.method == null ? null : String(opts.method).toUpperCase()
  let status = null
  if (opts.status != null) {
    if (!/^\d{3}$/.test(String(opts.status)))
      throw Object.assign(new Error('--status needs a 3-digit HTTP status'), { code: 'USAGE' })
    status = Number(opts.status)
  }
  let urlOk = null
  if (opts.url != null) {
    try {
      urlOk = rules.compileUrlPattern(String(opts.url))
    } catch (e) {
      throw Object.assign(new Error(`--url: ${e.message}`), { code: 'USAGE' })
    }
  }
  const active = method !== null || status !== null || urlOk !== null
  const test = (row) =>
    (method === null || row.method === method) &&
    (status === null || row.status === status) &&
    (urlOk === null || urlOk(row.url))
  return { active, test }
}

// What follows the method and URL on a printed line: source and size, or the error; shared by the live and file printers.
function rowTail(row) {
  return row.error ? `  ${row.source || 'error'}: ${row.error}` : `  ${row.source || '-'} ${humanBytes(row.bytes)}`
}

function humanLine(row, at) {
  const t = `${pad2(at.getHours())}:${pad2(at.getMinutes())}:${pad2(at.getSeconds())}`
  const st = row.status == null ? '---' : String(row.status)
  return `${t} ${st} ${row.method} ${row.url}${rowTail(row)}${row.ms == null ? '' : `  ${row.ms}ms`}`
}

async function run(opts = {}, cfg = {}, deps = {}) {
  const out = deps.stdout || ((s) => process.stdout.write(s))
  const err = deps.stderr || ((s) => process.stderr.write(sanitizeLines(s)))
  const env = deps.env || process.env
  const proc = deps.process || process
  const dc = deps.deviceCommand || require('./device-command')
  const hubMod = deps.hub || require('./instrument/hub')
  const rulesMod = deps.rules || require('./instrument/net-rules')
  const json = !!opts.json
  const quiet = !!opts.quiet
  const cmd = Array.isArray(opts.cmd) ? opts.cmd : []
  const token = hubMod.hubTokenFromEnv(env)
  const secrets = [token]
  const say = (s) => err(`[brighttest net capture] ${scrub(s, secrets)}\n`)
  const fail = (code, name, message) => {
    say(`${name}: ${message}`)
    return code
  }

  // ---- preflight: no device contact, no lease ----------------------------------------------------------------
  let filter
  try {
    filter = makeFilter(opts, rulesMod)
  } catch (e) {
    return fail(2, 'USAGE', e.message)
  }
  for (const k of ['out', 'har']) {
    if (opts[k] != null && String(opts[k]) === '') return fail(2, 'USAGE', `--${k} needs a file name`)
    if (
      opts[k] != null &&
      fs.existsSync(path.resolve(String(opts[k]))) &&
      fs.statSync(path.resolve(String(opts[k]))).isDirectory()
    )
      return fail(2, 'USAGE', `--${k} must be a file, not a directory`)
  }
  let durationMs = null
  if (opts.duration != null) {
    if (/^\s*\d+(?:\.\d+)?\s*$/.test(String(opts.duration)))
      return fail(
        2,
        'USAGE',
        `--duration needs a unit: write 60s, 2m or 500ms (got "${opts.duration}", a bare number is not accepted)`,
      )
    durationMs = parseDurationMs(String(opts.duration))
    if (durationMs === null || durationMs <= 0)
      return fail(2, 'USAGE', `--duration needs a positive duration such as 90s or 5m (got "${opts.duration}")`)
  }
  if (!token)
    return fail(
      2,
      'NO_HUB_TOKEN',
      'BRIGHTTEST_HUB_TOKEN is not set (or is not a 32-character hex token). Use the value the app was built with; ' +
        '`brighttest net token --ensure` prints how to export it',
    )
  const netMod = deps.netHeadless || require('./instrument/net-headless')
  let po
  try {
    po = netMod.netProxyOptions(cfg)
  } catch (e) {
    return fail(2, 'NET_CONFIG', `net config: ${e.message}`)
  }
  if (!po.upstreamHosts.length)
    return fail(
      2,
      'NO_UPSTREAM_HOSTS',
      'instrument.net.upstreamHosts is empty: every request the app makes through the hub would fail. ' +
        'List the hosts the app talks to in brighttest.json (instrument.net.upstreamHosts), then run again',
    )
  let addr
  try {
    addr = hubMod.hubAddress(cfg)
  } catch (e) {
    return fail(2, 'HUB_CONFIG', e && e.message ? e.message : String(e))
  }
  let amb
  let t
  try {
    amb = dc.ambiguousHostMessage(opts)
    if (!amb) t = dc.resolveTarget(opts)
  } catch (e) {
    return fail(2, 'USAGE', e && e.message ? e.message : String(e))
  }
  if (amb) return fail(2, 'USAGE', amb)
  if (!t.host) return fail(2, 'USAGE', 'no device host: pass --host or set ROKU_HOST')
  dc.announceCachedHost(t)

  // The capture is bounded by the lease it holds: the session cap, and the one-hold cap.
  const lease = deps.lease || require('./device-lease')
  let capMs
  try {
    const s = lease.resolveSettings({ cfg, env, flags: {} })
    // The lease expires itself EXPIRE_MARGIN_MS before its deadline: stay clear of that so a normal stop is not a loss.
    capMs = Math.min(s.sessionMaxMs, Math.max(1000, s.maxHoldMs - EXPIRE_MARGIN_MS - START_ALLOWANCE_MS))
  } catch (e) {
    return fail(2, 'USAGE', e && e.message ? e.message : String(e))
  }
  const wanted = durationMs !== null ? durationMs : cmd.length ? capMs : DEFAULT_DURATION_MS
  const runMs = Math.min(wanted, capMs)
  if (wanted > capMs) say(`--duration capped at ${formatDuration(capMs)} (deviceLease.sessionMax / maxHold)`)

  // ---- lease ---------------------------------------------------------------------------------------------------
  const got = await (deps.acquireForLane || dc.acquireForLane)({
    cfg,
    opts: { ...opts, wait: opts.wait == null ? '0' : opts.wait, purpose: opts.purpose || 'net capture' },
    command: ['brighttest', 'net', 'capture', ...(cmd.length ? ['--', ...cmd] : [])],
    verb: 'net-capture',
    host: t.host,
    ecpPort: t.ecpPort,
    password: t.password,
    hygiene: false,
    allowBypass: false,
    hostSource: t.source,
  })
  if (got.code != null) {
    // The lease helper already wrote the holder line / reason on stderr.
    return got.code
  }
  const l = got.lease
  // Ctrl-C is handled here (stop the command, the hub, write the files, then release); the registry must not
  // release the lease first.
  const undefer = (deps.deferSigint || require('./lease/registry').deferSigint)(l)

  // ---- state ---------------------------------------------------------------------------------------------------
  const startedAt = (deps.now || (() => new Date()))()
  const outFile = path.resolve(
    opts.out != null
      ? String(opts.out)
      : path.join((cfg && cfg.stagingDir) || path.resolve('.brighttest'), 'net', `capture-${stamp(startedAt)}.ndjson`),
  )
  const harFile = opts.har != null ? path.resolve(String(opts.har)) : null
  const tmpRoot = path.join(deps.tmpdir || os.tmpdir(), `brighttest-capture-${proc.pid}`)
  const rmTmp = () => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
  proc.once('exit', rmTmp)
  const release = () => {
    try {
      undefer()
    } catch {
      /* best-effort */
    }
    if (l && l.release) l.release()
  }

  // The NDJSON is written as exchanges complete, so it keeps every request however long the capture runs (the
  // proxy's own ring is bounded). A write failure is remembered and ends in exit 1.
  let outFd = null
  let outError = null
  try {
    fs.mkdirSync(path.dirname(outFile), { recursive: true })
    outFd = fs.openSync(outFile, 'w')
  } catch (e) {
    say(`could not write ${outFile}: ${e.message}`)
    rmTmp()
    proc.removeListener('exit', rmTmp)
    release()
    return 1
  }
  const closeOut = () => {
    if (outFd === null) return
    try {
      fs.closeSync(outFd)
    } catch {
      /* best-effort */
    }
    outFd = null
  }

  const pending = new Map() // id -> { method, url, headers, rule, t0 }
  const done = new Set()
  let seen = 0
  let stopReason = null
  let stopResolve = () => {}
  const stopped = new Promise((r) => {
    stopResolve = r
  })
  const stop = (why, detail) => {
    if (stopReason) return
    stopReason = { why, detail }
    stopResolve()
  }

  const { requestRow } = require('./instrument/net-rows')
  const redactor = rulesMod.makeRedactor({ ...po.redact, enabled: true, warn: () => {} })
  const onProxyEvent = (kind, data) => {
    if (kind === 'net.request') {
      pending.set(data.id, {
        method: data.method,
        url: data.url,
        headers: data.headers,
        rule: data.rule,
        t0: Date.now(),
      })
      return
    }
    if (kind !== 'net.response' && kind !== 'net.error') return
    if (done.has(data.id)) return // a net.error that follows a net.response is the same exchange
    done.add(data.id)
    const p = pending.get(data.id) || { method: '?', url: '', headers: {}, rule: null, t0: Date.now() }
    pending.delete(data.id)
    seen++
    const isErr = kind === 'net.error'
    const sizes = new Map()
    if (data.bytes !== undefined) sizes.set(data.id, data.bytes)
    const row = requestRow(
      {
        id: data.id,
        method: p.method,
        url: p.url,
        status: data.status === undefined ? null : data.status,
        ms: Date.now() - p.t0,
        source: data.refused ? 'refused' : data.source || (isErr ? 'error' : null),
        rule: p.rule,
        error: isErr ? data.detail || data.kind || 'error' : null,
        headers: p.headers,
      },
      { redactor, sizes, split: true },
    )
    if (outFd !== null && !outError) {
      try {
        fs.writeSync(outFd, JSON.stringify(row) + '\n')
      } catch (e) {
        outError = e
      }
    }
    if (quiet || !filter.test(row)) return
    const shown = displayRow(row, redactor)
    out(json ? jsonSafe(JSON.stringify(shown)) + '\n' : sanitizeLines(humanLine(shown, new Date())) + '\n')
  }

  const bodyDir = path.join(tmpRoot, 'net-bodies')
  let proxy
  let hub = null
  let failure = null
  try {
    proxy = (deps.createNetProxy || require('./instrument/net-proxy').createNetProxy)({
      root: (cfg && cfg.rootDir) || process.cwd(),
      redact: { ...po.redact, enabled: true },
      bodyDir,
      upstreamHosts: po.upstreamHosts,
      unmatched: 'passthrough', // no mocks are loaded: everything that is allowed goes upstream and is observed
      record: !!harFile,
      emit: onProxyEvent,
    })
    hub = await (deps.startLanHub || hubMod.startLanHub)({
      deviceHost: t.host,
      lease: l,
      tokens: [token],
      port: addr.port,
      netProxy: proxy,
      redactPaths: (deps.appstate || require('./e2e/appstate')).stateMasks(cfg),
      env,
      log: (m) => say(m),
      ...(deps.hubExtra || {}),
    })
  } catch (e) {
    if (proxy) proxy.close()
    const inUse = e && e.code === 'EADDRINUSE'
    failure = inUse
      ? `port ${addr.port} is already in use; free it or set instrument.hub.port in brighttest.json`
      : `cannot start the instrument hub: ${e && e.message ? e.message : String(e)}`
  }
  if (failure) {
    say(failure)
    closeOut()
    rmTmp()
    proc.removeListener('exit', rmTmp)
    release()
    return 1
  }

  // A lost or expired lease stops the capture instead of the default abort of the process.
  l.onLost = (reason) => stop('lease-lost', String(reason || 'lost'))
  l.onExpire = () => stop('lease-lost', 'the lease reached its deadline')

  say(`capturing on hub port ${hub.port} for up to ${formatDuration(runMs)}; Ctrl-C ends it early`)
  if (harFile && !hasBodyRules(po.redact))
    say(
      'warning: the HAR keeps request and response bodies, and no instrument.net.redact.bodyKeys or jsonPaths are set, ' +
        'so body values are written as they are (headers, query values and URL userinfo are still masked). ' +
        'Set body rules, or leave --har off, before sharing the file',
    )

  // A signal stops the capture; a second one while it is stopping ends the process now, with the command's
  // process group killed and the spilled bodies removed.
  const exit = deps.exit || ((c) => process.exit(c))
  const onSig = (sig) => () => {
    if (!stopReason) return stop('signal', sig)
    killGroup(childPid, 'SIGKILL')
    rmTmp()
    exit(128 + (os.constants.signals[sig] || 0))
  }
  const onInt = onSig('SIGINT')
  const onTerm = onSig('SIGTERM')
  proc.on('SIGINT', onInt)
  proc.on('SIGTERM', onTerm)
  const timers = []
  timers.push(
    setTimeout(() => stop('duration'), runMs),
    setInterval(() => {
      if ((hub.hellos || 0) + (hub.netHellos || 0) === 0)
        say(
          'no app has dialed this hub yet: is the app a --net build made with this token and port, and is it running? ' +
            'It reaches the hub within a few seconds of its next request',
        )
    }, deps.hintMs || NO_HELLO_HINT_MS),
  )
  for (const x of timers) x.unref()

  // ---- optional child ------------------------------------------------------------------------------------------
  // The command leads its own process group (like `device with`), so every stop path can end the whole group.
  let child = null
  let childPid = null
  let childCode = null
  let childDone = Promise.resolve()
  if (cmd.length) {
    const cenv = { ...env, BRIGHTTEST_LEASE: l.leaseId, ROKU_HOST: t.host, BRIGHTTEST_NET_CAPTURE: String(addr.port) }
    if (t.password) cenv.ROKU_PASSWORD = t.password
    if (opts.ecpPort) cenv.ROKU_ECP_PORT = String(t.ecpPort)
    childDone = new Promise((resolve) => {
      try {
        child = (deps.spawn || require('child_process').spawn)(cmd[0], cmd.slice(1), {
          stdio: 'inherit',
          env: cenv,
          detached: process.platform !== 'win32',
        })
      } catch (e) {
        say(`could not start ${cmd[0]}: ${e.message}`)
        childCode = 127
        stop('child')
        return resolve()
      }
      childPid = child.pid || null
      if (childPid && l.addChild) l.addChild(childPid)
      child.on('error', (e) => {
        say(`could not start ${cmd[0]}: ${e.message}`)
        childCode = 127
        stop('child')
        resolve()
      })
      child.on('close', (code, signal) => {
        if (childPid && l.removeChild) l.removeChild(childPid)
        if (childCode === 127) return resolve() // 'error' already reported a failed start
        childCode = code != null ? code : 128 + (signal ? os.constants.signals[signal] || 0 : 0)
        child = null
        stop('child')
        resolve()
      })
    })
  }

  await stopped

  // ---- stop: command group, hub, files, then the lease ----------------------------------------------------------
  for (const x of timers) {
    clearTimeout(x)
    clearInterval(x)
  }
  if (childPid) await reapGroup(childPid, child ? childDone : null, deps.graceMs || CHILD_GRACE_MS)
  const helloCount = { agent: hub.hellos || 0, net: hub.netHellos || 0 }
  try {
    await hub.stop()
  } catch {
    /* best-effort */
  }
  try {
    if (proxy.settled) await proxy.settled()
  } catch {
    /* best-effort */
  }

  let code = 0
  const wrote = []
  closeOut()
  if (outError) {
    say(`could not write ${outFile}: ${outError.message}`)
    code = 1
  } else wrote.push(outFile)
  if (harFile) {
    if (proxy.recordedOverflow > 0) {
      say(
        `the HAR was not written: more exchanges passed through than the recording cap holds (${proxy.recordedOverflow} not recorded). ` +
          'Capture a shorter window',
      )
      code = 1
    } else {
      try {
        proxy.writeHar(harFile)
        wrote.push(harFile)
      } catch (e) {
        say(`could not write ${harFile}: ${e.message}`)
        code = 1
      }
    }
  }
  const refused = (() => {
    try {
      return proxy.refusedHosts().reduce((n, h) => n + h.count, 0)
    } catch {
      return 0
    }
  })()
  proxy.close()
  rmTmp()
  proc.removeListener('exit', rmTmp)
  release() // before the summary: the device is not held while we print
  proc.removeListener('SIGINT', onInt)
  proc.removeListener('SIGTERM', onTerm)

  const parts = [`${seen} request${seen === 1 ? '' : 's'}`, `${refused} refused`]
  parts.push(`hellos agent ${helloCount.agent} / net ${helloCount.net}`)
  say(`stopped (${describe(stopReason)}): ${parts.join(', ')}${wrote.length ? `; wrote ${wrote.join(', ')}` : ''}`)
  if (refused) say('refused requests were blocked: add their hosts to instrument.net.upstreamHosts to let them through')
  if (helloCount.net > 0)
    say(
      'relaunch the app: it may keep its capture settings (the stopped hub address) until it is relaunched, so relaunch it before relying on its normal network path',
    )

  if (stopReason.why === 'lease-lost') {
    say(`the device lease was lost (${stopReason.detail}); the capture ended`)
    return 77
  }
  if (cmd.length && stopReason.why === 'duration') {
    say('the time limit stopped the command before it finished; exit 1')
    return 1
  }
  if (cmd.length && (stopReason.why === 'child' || stopReason.why === 'signal'))
    return childCode == null ? 1 : childCode || code
  return code
}

// ---- offline readers: `net list <file>` and `net show <file> <row>` ----------------------------------------------
// They read the NDJSON that `net capture --out` writes or a HAR (`net capture --har`, `recordHttp`, `--net-record`).
// A row is shown masked again (URL userinfo, sensitive headers and query values), whatever the file says. Bodies are
// never printed: an NDJSON row that carries one is refused, and a HAR's bodies are ignored.
//
// Exit codes: 0 ok, 1 a file that cannot be read, has an unknown shape or holds bodies, or a row that is not in it,
// 2 usage (no file, a bad filter or a bad --limit).

const MAX_READ_BYTES = 64 * 1024 * 1024
const DEFAULT_LIST_LIMIT = 100
const BODY_KEYS = ['body', 'bodyTruncated', 'requestBody', 'responseBody', 'postData', 'content']

function fileError(code, message) {
  return Object.assign(new Error(message), { code })
}

function hostPathOf(u) {
  try {
    const x = new URL(u)
    return { host: x.host, path: x.pathname + x.search }
  } catch {
    return { host: '', path: String(u) }
  }
}

// One display row from a parsed record, masked again. `rules` supplies the redactor.
// A URL with its userinfo removed. The URL parser sees forms the regex does not (a leading space, a missing "//",
// backslashes); a string it cannot parse falls back to the regex.
function dropUserinfo(raw) {
  const { stripUserinfo } = require('./instrument/net-rows')
  try {
    const u = new URL(String(raw).trim())
    if (u.username || u.password) {
      u.username = ''
      u.password = ''
      return u.href
    }
  } catch {
    /* not a URL: the regex below */
  }
  return stripUserinfo(String(raw))
}

// The redactor masks a URL's query and leaves its fragment alone. A fragment gets the same rule and marker: the whole
// fragment is split into pieces on "?", "&", ";" and "#" (and their %3F, %26, %23 forms), each `name=value` piece is
// checked like a query pair, and a leading "!" or "/" on a piece is kept. Separators and unmasked pieces are
// re-emitted as they were, so a fragment with no sensitive name comes back byte for byte.
function maskFragment(frag, red) {
  return frag
    .split(/(\?|&|;|#|%3f|%26|%23)/i)
    .map((piece, i) => {
      if (i % 2) return piece
      const m = /^([!/]*)([\s\S]*)$/.exec(piece)
      return m[2].includes('=') ? m[1] + red.queryString(m[2]) : piece
    })
    .join('')
}

function maskUrlText(raw, red) {
  const u = red.url(raw)
  const hash = typeof u === 'string' ? u.indexOf('#') : -1
  return hash < 0 ? u : `${u.slice(0, hash + 1)}${maskFragment(u.slice(hash + 1), red)}`
}

// URLs inside free text (an error message) masked the same way; text with no URL comes back unchanged.
// The scheme is bounded and trailing punctuation is trimmed by a loop, so long text stays linear.
const TRAIL = new Set(['.', ',', ';', ':', '!', '?', ')', ']', '`'])
function maskTextUrls(text, red) {
  if (typeof text !== 'string') return text
  return text.replace(/\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s"'<>]+/gi, (m) => {
    let end = m.length
    while (end > 0 && TRAIL.has(m[end - 1])) end--
    return maskUrlText(dropUserinfo(m.slice(0, end)), red) + m.slice(end)
  })
}

// A row about to be printed, with the fragment and the URLs in its error text masked. The live capture printer uses
// this too, after the row has been written to the capture file (the file is not changed).
function displayRow(row, red) {
  const url = maskUrlText(row.url, red)
  const next = { ...row, url, ...(row.host !== undefined ? hostPathOf(url) : {}) }
  if (row.error) next.error = maskTextUrls(row.error, red)
  return next
}

function maskedRow(rec, red) {
  const url = maskUrlText(dropUserinfo(rec.url), red)
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  const str = (v) => (typeof v === 'string' && v ? v : null)
  return {
    id: String(rec.id),
    method: String(rec.method).toUpperCase(),
    url,
    ...hostPathOf(url),
    status: num(rec.status),
    ms: num(rec.ms),
    bytes: num(rec.bytes),
    source: str(rec.source),
    mocked: rec.mocked === true,
    rule: str(rec.rule),
    error: maskTextUrls(str(rec.error), red),
    headers: red.headers(
      rec.headers && typeof rec.headers === 'object' && !Array.isArray(rec.headers) ? rec.headers : {},
    ),
  }
}

function harHeaders(list) {
  const out = {}
  for (const h of Array.isArray(list) ? list : []) {
    if (!h || typeof h.name !== 'string') continue
    const v = String(h.value == null ? '' : h.value)
    out[h.name] = Object.prototype.hasOwnProperty.call(out, h.name) ? `${out[h.name]}, ${v}` : v
  }
  return out
}

function rowsFromHar(har, red) {
  const entries = har.log && har.log.entries
  if (!Array.isArray(entries)) throw fileError('NET_FILE_SHAPE', 'not a HAR: log.entries is not an array')
  return entries.map((e, i) => {
    const req = e && e.request
    const res = e && e.response
    if (!req || typeof req.method !== 'string' || typeof req.url !== 'string' || !res || typeof res !== 'object')
      throw fileError('NET_FILE_SHAPE', `not a HAR: entry ${i + 1} has no request method and url or no response`)
    const size = res.content && typeof res.content.size === 'number' && res.content.size >= 0 ? res.content.size : null
    return maskedRow(
      {
        id: i + 1,
        method: req.method,
        url: req.url,
        status: typeof res.status === 'number' && res.status > 0 ? res.status : null,
        ms: typeof e.time === 'number' ? Math.round(e.time) : null,
        bytes: size,
        headers: harHeaders(req.headers),
      },
      red,
    )
  })
}

function rowsFromNdjson(text, red) {
  const rows = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue
    let rec
    try {
      rec = JSON.parse(line)
    } catch {
      throw fileError('NET_FILE_SHAPE', `line ${i + 1} is not JSON`)
    }
    if (
      !rec ||
      typeof rec !== 'object' ||
      Array.isArray(rec) ||
      typeof rec.method !== 'string' ||
      typeof rec.url !== 'string' ||
      !(typeof rec.id === 'string' || typeof rec.id === 'number')
    )
      throw fileError('NET_FILE_SHAPE', `line ${i + 1} is not a capture row (it needs id, method and url)`)
    const hit = BODY_KEYS.find((k) => Object.prototype.hasOwnProperty.call(rec, k))
    if (hit) throw fileError('NET_FILE_BODIES', `line ${i + 1} carries "${hit}": files with bodies are not read`)
    rows.push(maskedRow(rec, red))
  }
  if (!rows.length) throw fileError('NET_FILE_SHAPE', 'the file has no capture rows')
  return rows
}

/** Read a capture NDJSON or a HAR into masked rows: { kind: 'ndjson' | 'har', rows }. Throws with .code NET_FILE_*. */
function readCaptureFile(file, rules = require('./instrument/net-rules'), redact = {}) {
  // The project's own header and query masking, on top of the defaults (what a live capture applies).
  const red = rules.makeRedactor({ headers: redact.headers, query: redact.query, enabled: true })
  let text
  try {
    const st = fs.statSync(file)
    if (!st.isFile()) throw new Error('not a file')
    if (st.size > MAX_READ_BYTES)
      throw fileError('NET_FILE_SHAPE', `the file is over ${MAX_READ_BYTES / 1024 / 1024} MB`)
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if (e.code === 'NET_FILE_SHAPE') throw e
    throw fileError('NET_FILE_UNREADABLE', `cannot read ${file}: ${e.message}`)
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  let whole
  try {
    whole = JSON.parse(text)
  } catch {
    whole = undefined
  }
  // A HAR is one JSON document whose log.entries is an array; a capture row (it has its own method) is NDJSON.
  if (
    whole &&
    typeof whole === 'object' &&
    typeof whole.method !== 'string' &&
    whole.log &&
    Array.isArray(whole.log.entries)
  )
    return { kind: 'har', rows: rowsFromHar(whole, red) }
  return { kind: 'ndjson', rows: rowsFromNdjson(text, red) }
}

function listLine(row) {
  const st = row.status == null ? '---' : String(row.status)
  return `${row.id} ${st} ${row.method} ${row.url}${rowTail(row)}${row.ms == null ? '' : `  ${row.ms}ms`}`
}

function showLines(row) {
  const lines = [`row ${row.id}`, `${row.method} ${row.url}`]
  lines.push(`status: ${row.status == null ? '---' : row.status}`)
  if (row.ms != null) lines.push(`time: ${row.ms}ms`)
  if (row.bytes != null) lines.push(`size: ${humanBytes(row.bytes)}`)
  if (row.source) lines.push(`source: ${row.source}`)
  if (row.rule) lines.push(`rule: ${row.rule}`)
  if (row.error) lines.push(`error: ${row.error}`)
  const names = Object.keys(row.headers)
  lines.push(names.length ? 'request headers:' : 'request headers: none')
  for (const k of names) lines.push(`  ${k}: ${row.headers[k]}`)
  return lines
}

function readCommandSetup(deps) {
  const out = deps.stdout || ((s) => process.stdout.write(s))
  const err = deps.stderr || ((s) => process.stderr.write(sanitizeLines(s)))
  const say = (verb) => (s) => err(`[brighttest net ${verb}] ${s}\n`)
  return { out, say }
}

function loadRows(verb, opts, deps, say) {
  if (!opts.file) {
    say(`needs a capture file: brighttest net ${verb} <file>${verb === 'show' ? ' <row>' : ''}`)
    return { code: 2 }
  }
  const rules = deps.rules || require('./instrument/net-rules')
  try {
    return { loaded: readCaptureFile(path.resolve(String(opts.file)), rules, deps.redact || {}), rules }
  } catch (e) {
    say(e.message)
    return { code: 1 }
  }
}

function runList(opts = {}, deps = {}) {
  const { out, say } = readCommandSetup(deps)
  const sayL = say('list')
  let limit = DEFAULT_LIST_LIMIT
  if (opts.limit != null) {
    if (!/^[1-9]\d*$/.test(String(opts.limit))) {
      sayL('--limit needs a positive whole number')
      return 2
    }
    limit = Number(opts.limit)
  }
  let filter
  try {
    filter = makeFilter(opts, deps.rules || require('./instrument/net-rules'))
  } catch (e) {
    sayL(e.message)
    return 2
  }
  const r = loadRows('list', opts, deps, sayL)
  if (r.code) return r.code
  const matched = r.loaded.rows.filter((x) => filter.test(x))
  const shown = matched.slice(-limit)
  for (const row of shown) out(opts.json ? jsonSafe(JSON.stringify(row)) + '\n' : sanitizeLines(listLine(row)) + '\n')
  sayL(
    `${shown.length} of ${matched.length} request${matched.length === 1 ? '' : 's'}` +
      (matched.length < r.loaded.rows.length ? ` (${r.loaded.rows.length} in the file)` : '') +
      (shown.length < matched.length ? `; showing the last ${shown.length}, raise --limit for more` : ''),
  )
  return 0
}

const STUDIO_LIST_MAX = 500
const STUDIO_LIST_DEFAULT = 100
const STUDIO_OUTPUT_CAP = 128 * 1024
const STUDIO_EXIT = { USAGE: 2, LEASE_DIR: 78, DEVICE_BUSY: 75, STUDIO_NOT_FOUND: 69 }

// `net list --studio`: the request rows of the Studio that holds the device (no lease of our own), masked again with
// the local config, then the offline list's filter and printer. Exit codes: 0, 1 (Studio error, unreachable, no hub,
// output over the cap), 2 usage, 69 no Studio holds the device, 75 held by something else or lost, 78 lease dir.
async function runListStudio(opts = {}, deps = {}) {
  const { out, say } = readCommandSetup(deps)
  const sayL = say('list')
  const client = deps.studioClient || require('./studio-client')
  const rules = deps.rules || require('./instrument/net-rules')
  const dc = deps.deviceCommand || require('./device-command')
  let limit = STUDIO_LIST_DEFAULT
  if (opts.limit != null) {
    if (!/^[1-9]\d*$/.test(String(opts.limit)) || Number(opts.limit) > STUDIO_LIST_MAX) {
      sayL(`--limit needs a whole number from 1 to ${STUDIO_LIST_MAX} with --studio`)
      return 2
    }
    limit = Number(opts.limit)
  }
  let filter
  try {
    filter = makeFilter(opts, rules)
  } catch (e) {
    sayL(e.message)
    return 2
  }
  const url = opts.studioUrl == null ? undefined : String(opts.studioUrl)
  let host
  let ecpPort
  try {
    if (url === undefined) {
      const amb = dc.ambiguousHostMessage(opts)
      if (amb) {
        sayL(amb)
        return 2
      }
      const t = dc.resolveTarget(opts)
      host = t.host
      ecpPort = t.ecpPort
      dc.announceCachedHost(t)
    } else {
      const t = dc.resolveTarget(opts)
      host = opts.host ? t.host : undefined
      ecpPort = t.ecpPort
    }
  } catch (e) {
    sayL(e && e.message ? e.message : String(e))
    return 2
  }
  let found
  let body
  try {
    found = await client.findStudio({ host, ecpPort, url, env: deps.env || process.env, deps: deps.studioDeps })
    // With filters the newest 500 are fetched and filtered here, so a filter looks at what the Studio has.
    const ask = filter.active ? STUDIO_LIST_MAX : limit
    body = await client.getJson(found.base, `/api/net/requests?lite=1&limit=${ask}`)
  } catch (e) {
    sayL(`${e.code || 'STUDIO_UNREACHABLE'}: ${e.message}`)
    return STUDIO_EXIT[e && e.code] || 1
  }
  let rows
  try {
    if (!Array.isArray(body.requests)) throw new Error('no request list')
    const red = rules.makeRedactor({
      headers: (deps.redact || {}).headers,
      query: (deps.redact || {}).query,
      enabled: true,
    })
    const ok = (r) =>
      r && typeof r === 'object' && typeof r.method === 'string' && typeof r.url === 'string' && r.id != null
    if (!body.requests.every(ok)) throw new Error('malformed row')
    rows = body.requests.map((r) => maskedRow(r, red))
  } catch {
    sayL(`STUDIO_UNREACHABLE: Studio at ${found.base} sent a request list this version cannot read`)
    return 1
  }
  const matched = rows.filter((x) => filter.test(x))
  const shown = matched.slice(-limit)
  const lines = shown.map((row) =>
    opts.json ? jsonSafe(JSON.stringify(row)) + '\n' : sanitizeLines(listLine(row)) + '\n',
  )
  const bytes = Buffer.byteLength(lines.join(''), 'utf8')
  if (bytes > STUDIO_OUTPUT_CAP) {
    sayL(
      `NET_OUTPUT_TOO_LARGE: the list is ${bytes} bytes, over the ${STUDIO_OUTPUT_CAP}-byte cap; nothing was printed. Narrow with --limit or filters`,
    )
    return 1
  }
  for (const l of lines) out(l)
  const n = (v) => (v === null || v === undefined ? '?' : v)
  const total = Number.isFinite(body.total) ? body.total : rows.length
  sayL(
    `via Studio :${found.port}, ${shown.length} of ${total} request${total === 1 ? '' : 's'}, hellos agent ${n(body.agentHellos)} / net ${n(body.netHellos)}` +
      (body.netHellos === 0 ? "; the app has not dialed Studio's hub" : ''),
  )
  return 0
}

function runShow(opts = {}, deps = {}) {
  const { out, say } = readCommandSetup(deps)
  const sayS = say('show')
  if (opts.file && !opts.row) {
    sayS('needs a row id: brighttest net show <file> <row> (ids are in `brighttest net list <file>`)')
    return 2
  }
  const r = loadRows('show', opts, deps, sayS)
  if (r.code) return r.code
  const row = r.loaded.rows.find((x) => x.id === String(opts.row))
  if (!row) {
    sayS(`no row "${opts.row}" in the file (${r.loaded.rows.length} rows; ids are in \`brighttest net list\`)`)
    return 1
  }
  out(opts.json ? jsonSafe(JSON.stringify(row)) + '\n' : sanitizeLines(showLines(row).join('\n')) + '\n')
  return 0
}

function hasBodyRules(redact) {
  const r = redact || {}
  return (Array.isArray(r.bodyKeys) && r.bodyKeys.length > 0) || (Array.isArray(r.jsonPaths) && r.jsonPaths.length > 0)
}

function killGroup(pid, sig) {
  if (!pid) return
  if (process.platform === 'win32') {
    // No process groups or POSIX signals on Windows: end the command and its descendants with taskkill (best
    // effort, asynchronous, never throws). The signal name does not matter there.
    try {
      const k = require('child_process').spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
      })
      k.on('error', () => {})
      k.unref()
    } catch {
      /* best-effort */
    }
    return
  }
  try {
    process.kill(-pid, sig)
  } catch {
    /* already gone */
  }
}
function groupAlive(pid) {
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, 0)
    return true
  } catch {
    return false
  }
}
// End the command's whole process group: SIGTERM, then SIGKILL for what is still alive after the grace.
async function reapGroup(pid, childClosed, graceMs) {
  killGroup(pid, 'SIGTERM')
  const until = Date.now() + graceMs
  while (Date.now() < until && (groupAlive(pid) || childClosed)) {
    if (childClosed) {
      await Promise.race([childClosed, new Promise((r) => setTimeout(r, 50))])
      childClosed = null
    } else await new Promise((r) => setTimeout(r, 50))
  }
  if (groupAlive(pid)) killGroup(pid, 'SIGKILL')
}

function describe(r) {
  if (!r) return 'done'
  if (r.why === 'signal') return r.detail
  if (r.why === 'duration') return 'time limit'
  if (r.why === 'child') return 'command finished'
  return r.why
}

module.exports = {
  run,
  runList,
  runListStudio,
  runShow,
  readCaptureFile,
  MAX_READ_BYTES,
  listLine,
  makeFilter,
  humanLine,
  LEASE_CODES,
  DEFAULT_DURATION_MS,
  NO_HELLO_HINT_MS,
}
