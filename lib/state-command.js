'use strict'
// `brighttest state get`: one masked, capped read of the app's published state over ECP, under a short command
// lease (no Home press, no launch, no hub, no token). Exit codes: 0 ok, 1 read failed, 2 usage, 3 state not
// published, 75 lease busy, 77 lease lost, 78 lease dir unusable.

const { sanitizeLines } = require('./tui')

const MAX_STATE_BYTES = 128 * 1024 // same cap as the MCP state tools
const LEASE_CODES = { 2: 'USAGE', 75: 'LEASE_BUSY', 77: 'LEASE_LOST', 78: 'LEASE_DIR' }

function exitCodeForError(e) {
  return e && e.code === 'STATE_NOT_PUBLISHED' ? 3 : 1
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
