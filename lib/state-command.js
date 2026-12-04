'use strict'
// `brighttest state get`: one masked, capped read of the app's published state over ECP, under a short command
// lease (no Home press, no launch, no hub, no token). Exit codes: 0 ok, 1 read failed, 2 usage, 3 state not
// published, 75 lease busy, 77 lease lost, 78 lease dir unusable.
// With --studio the read goes through the Studio that already holds the device (no lease of our own): the same
// codes, plus 69 (no Studio holds the device) and 1 for a Studio error or an unreachable Studio.

const { sanitizeLines } = require('./tui')

const MAX_STATE_BYTES = 128 * 1024 // same cap as the MCP state tools
const LEASE_CODES = { 2: 'USAGE', 75: 'LEASE_BUSY', 77: 'LEASE_LOST', 78: 'LEASE_DIR' }

function exitCodeForError(e) {
  return e && e.code === 'STATE_NOT_PUBLISHED' ? 3 : 1
}

const STUDIO_EXIT = { USAGE: 2, LEASE_DIR: 78, DEVICE_BUSY: 75, STUDIO_NOT_FOUND: 69 }

// `state get --studio`: read the masked layers from the Studio that holds the device, mask them again with the local
// config, then narrow and cap them exactly like a direct read.
async function runStudio(opts, cfg, deps, io) {
  const { fail, out, err, json, layer, path } = io
  const client = deps.studioClient || require('./studio-client')
  const appstate = deps.appstate || require('./e2e/appstate')
  const dc = deps.deviceCommand || require('./device-command')
  const url = opts.studioUrl == null ? undefined : String(opts.studioUrl)
  let host
  let ecpPort
  try {
    if (url === undefined) {
      const amb = dc.ambiguousHostMessage(opts)
      if (amb) return fail(2, 'USAGE', amb)
      const t = dc.resolveTarget(opts)
      host = t.host
      ecpPort = t.ecpPort
      dc.announceCachedHost(t)
    } else {
      host = opts.host ? dc.resolveTarget(opts).host : undefined
      ecpPort = dc.resolveTarget(opts).ecpPort
    }
  } catch (e) {
    return fail(2, 'USAGE', e && e.message ? e.message : String(e))
  }
  const typed = (e) => fail(STUDIO_EXIT[e && e.code] || 1, (e && e.code) || 'STUDIO_UNREACHABLE', e.message, e.data)
  let found
  let body
  try {
    found = await client.findStudio({ host, ecpPort, url, env: deps.env || process.env, deps: deps.studioDeps })
    body = await client.getJson(found.base, '/api/state?fresh=1')
  } catch (e) {
    return typed(e)
  }
  if (!body.layers || typeof body.layers !== 'object') {
    const why = body.agentError ? `: ${body.agentError}` : ''
    if (body.agentReadFailed)
      return fail(1, 'STATE_UNREADABLE', `Studio could not read the app state${why}`, { studio: found.base })
    return fail(
      3,
      'STATE_NOT_PUBLISHED',
      `Studio sees no published agent state${why} (Studio reads __bt_agent only: the build must be instrumented and the app running)`,
      { studio: found.base },
    )
  }
  let view
  try {
    const entries = Object.entries(body.layers).map(([k, v]) => [k, v && typeof v === 'object' ? v : { state: v }])
    const masked = appstate.maskAgent(
      { layers: Object.fromEntries(entries.map(([k, v]) => [k, { state: v.state }])) },
      appstate.stateMasks(cfg),
    )
    const root = Object.fromEntries(Object.entries(masked.layers).map(([k, v]) => [k, v.state]))
    const truncated = entries.flatMap(([, v]) => (Array.isArray(v.truncated) ? v.truncated : []))
    const n = appstate.narrowView(root, { layer, path, maxBytes: MAX_STATE_BYTES, source: 'agent', truncated })
    view = {
      source: 'agent',
      ...(layer !== undefined ? { layer } : {}),
      ...(path !== undefined ? { path } : {}),
      value: n.value,
      bytes: n.bytes,
      seq: null,
      truncated: n.truncated,
      via: 'studio',
      studio: found.base,
      treeAgeMs: Number.isFinite(body.treeAgeMs) ? body.treeAgeMs : null,
    }
  } catch (e) {
    return fail(exitCodeForError(e), (e && e.code) || 'STATE_READ_FAILED', e.message, e && e.data)
  }
  if (json) {
    out(JSON.stringify(view) + '\n')
    return 0
  }
  const parts = [`state from agent node via Studio :${found.port}`]
  if (layer !== undefined) parts.push(`layer ${layer}`)
  if (path !== undefined) parts.push(`path ${path}`)
  parts.push(`${Number(view.bytes).toLocaleString('en-US')} bytes`)
  if (view.treeAgeMs != null) parts.push(`tree ${view.treeAgeMs} ms old`)
  err(`${parts.join(', ')}\n`)
  out(JSON.stringify(view.value, null, 2) + '\n')
  return 0
}

async function run(opts = {}, cfg = {}, deps = {}) {
  const out = deps.stdout || ((s) => process.stdout.write(s))
  const err = deps.stderr || ((s) => process.stderr.write(sanitizeLines(s)))
  const dc = deps.deviceCommand || require('./device-command')
  const json = !!opts.json
  const fail = (code, name, message, data) => {
    if (json) out(JSON.stringify({ error: { code: name, message, data: data === undefined ? null : data } }) + '\n')
    else err(`[brighttest state] ${message}\n`)
    return code
  }

  for (const k of ['layer', 'path']) {
    if (opts[k] !== undefined && opts[k] !== null && String(opts[k]) === '')
      return fail(2, 'USAGE', `--${k} needs a value`)
  }
  const layer = opts.layer == null ? undefined : String(opts.layer)
  const path = opts.path == null ? undefined : String(opts.path)
  if (opts.studio || opts.studioUrl != null) {
    for (const k of ['wait', 'as', 'purpose'])
      if (opts[k] != null) return fail(2, 'USAGE', `--${k} does not apply with --studio (no lease is taken)`)
    return runStudio(opts, cfg, deps, { fail, out, err, json, layer, path })
  }

  let amb
  let t
  try {
    amb = dc.ambiguousHostMessage(opts)
    if (!amb) t = dc.resolveTarget(opts) // throws on a bad --ecp-port or ROKU_ECP_PORT
  } catch (e) {
    return fail(2, 'USAGE', e && e.message ? e.message : String(e))
  }
  if (amb) return fail(2, 'USAGE', amb)
  if (!t.host) return fail(2, 'USAGE', 'no device host: pass --host or set ROKU_HOST')
  dc.announceCachedHost(t)

  const got = await (deps.acquireForLane || dc.acquireForLane)({
    cfg,
    opts: { ...opts, wait: opts.wait == null ? '0' : opts.wait, purpose: opts.purpose || 'state get' },
    command: ['brighttest', 'state', 'get'],
    verb: 'state-get',
    host: t.host,
    ecpPort: t.ecpPort,
    password: t.password,
    hygiene: false,
    allowBypass: false,
    hostSource: t.source,
  })
  if (got.code != null) {
    // The lease helper already wrote the holder line / reason on stderr.
    if (json)
      out(
        JSON.stringify({
          error: { code: LEASE_CODES[got.code] || 'LEASE', message: 'device lease not acquired', data: null },
        }) + '\n',
      )
    return got.code
  }
  const l = got.lease
  let view
  let failure = null
  try {
    const appstate = deps.appstate || require('./e2e/appstate')
    const createDevice = deps.createDevice || require('./e2e/ecp').createDevice
    const device = createDevice({ host: t.host, password: t.password, ecpPort: t.ecpPort })
    view = await appstate.readStateView(device, {
      layer,
      path,
      maxBytes: MAX_STATE_BYTES,
      masks: appstate.stateMasks(cfg),
    })
  } catch (e) {
    failure = e
  } finally {
    if (l && l.release) l.release() // before any output: the device is not held while we print
  }
  if (failure) {
    const e = failure
    const msg = e && e.message ? e.message : String(e)
    return fail(exitCodeForError(e), (e && e.code) || 'STATE_READ_FAILED', msg, e && e.data)
  }

  if (json) {
    out(JSON.stringify(view) + '\n')
    return 0
  }
  const parts = [`state from ${view.source} node`]
  if (view.layer !== undefined) parts.push(`layer ${view.layer}`)
  if (view.path !== undefined) parts.push(`path ${view.path}`)
  parts.push(`${Number(view.bytes).toLocaleString('en-US')} bytes`)
  err(`${parts.join(', ')}\n`)
  out(JSON.stringify(view.value, null, 2) + '\n')
  return 0
}

module.exports = { run, exitCodeForError, MAX_STATE_BYTES }
