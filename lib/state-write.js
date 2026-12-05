'use strict'
// `brighttest state set` and `brighttest state snapshot`: change, or copy, the running app's state through the
// instrumented agent. Both take a command lease, start their own state-only hub (no net proxy), run one command through
// the shared runStateOnce, and stop the hub and release the lease before they return.
//
// Only the hub ops `set`, `registry.write` and `snapshot` can be sent from here. There is no restore, merge, callFunc,
// raw op or Studio route. A value is never printed: not in the plan prompt of a --value-file, not in the audit line,
// the lease purpose or an error message.
//
// Exit codes: 0 applied / taken, 1 cancelled, command failed, ack timeout, agent unreachable or gone, hub or file
// failure, over the size cap, 2 usage / validation / placeholder value / missing token / no terminal without --yes /
// --studio, 3 app not instrumented, 75 device busy, 77 lease lost, 78 lease directory unusable, 130 / 143 interrupted
// by SIGINT / SIGTERM (130 also for Ctrl-C at the prompt, with nothing sent) (the command may or may not have been applied).

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { sanitizeLines } = require('./tui')
const { parseDurationMs } = require('./common/duration')

const MAX_STATE_BYTES = 128 * 1024 // same cap as the MCP state tools and `state get`
const DEFAULT_CONNECT_MS = 35 * 1000
const MAX_CONNECT_MS = 120 * 1000
const CONNECT_HINT_MS = 2000
const LEASE_CODES = { 2: 'USAGE', 75: 'LEASE_BUSY', 77: 'LEASE_LOST', 78: 'LEASE_DIR' }
const SET_ONLY = ['path', 'value', 'string', 'valueFile', 'opsFile', 'node', 'ack', 'dryRun', 'yes']
const SNAPSHOT_ONLY = ['name', 'out', 'force']
const REFUSED = ['raw', 'simulator', 'headless'] // no raw ops, no writes in headless or simulator targets
const PLACEHOLDER = /"<redacted:[^"]*>"/
const pad2 = (n) => String(n).padStart(2, '0')

class UsageError extends Error {
  constructor(m) {
    super(m)
    this.code = 'USAGE'
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v)
const sizeOf = (v) => Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v), 'utf8')
const describeValue = (v) => `<${typeOf(v)}, ${sizeOf(v)} bytes>`
const hasPlaceholder = (v) => PLACEHOLDER.test(JSON.stringify(v === undefined ? null : v))

// ---- values --------------------------------------------------------------------------------------------------------

// Strings that must never reach output: every string leaf of 4+ characters and the JSON text of each value.
function secretsOf(values, raws = []) {
  const out = new Set(raws.filter((x) => typeof x === 'string' && x.length >= 4))
  const walk = (v) => {
    if (typeof v === 'string') {
      if (v.length >= 4) out.add(v)
    } else if (Array.isArray(v)) v.forEach(walk)
    else if (isObj(v)) Object.values(v).forEach(walk)
  }
  for (const v of values) {
    walk(v)
    const j = JSON.stringify(v)
    if (typeof j === 'string' && j.length >= 4) out.add(j)
  }
  return [...out].sort((a, b) => b.length - a.length)
}
const scrub = (text, secrets) => {
  let s = String(text)
  for (const x of secrets) s = s.split(x).join('<hidden>')
  return s
}

// A file, or stdin for `-`. A read or parse failure never echoes the text (it may be a secret).
function readJsonFile(spec, flag, deps) {
  let text
  try {
    text =
      spec === '-'
        ? (deps.readStdin || (() => fs.readFileSync(0, 'utf8')))()
        : fs.readFileSync(path.resolve(spec), 'utf8')
  } catch (e) {
    throw new UsageError(
      `${flag}: cannot read ${spec === '-' ? 'standard input' : 'the file'} (${e && e.code ? e.code : 'read error'})`,
    )
  }
  try {
    return { value: JSON.parse(text), raw: text }
  } catch {
    throw new UsageError(
      `${flag}: the content is not valid JSON (the text is not shown; use --string for a plain string)`,
    )
  }
}

/**
 * Parse the value flags into { value } or { ops }, plus where the value came from. Exactly one source.
 * @returns {{ value?: *, ops?: *, fromFile: boolean, raws: string[] }}
 */
function parseValue(opts, deps = {}) {
  const have = (k) => opts[k] !== undefined && opts[k] !== null
  const single = ['value', 'string', 'valueFile'].filter(have)
  if (have('opsFile')) {
    if (single.length || have('path'))
      throw new UsageError('--ops-file replaces --path, --value, --string and --value-file; pass one or the other')
    const { value, raw } = readJsonFile(String(opts.opsFile), '--ops-file', deps)
    if (!Array.isArray(value)) throw new UsageError('--ops-file must hold a JSON list of { "path", "value" } objects')
    return { ops: value, fromFile: true, raws: [raw] }
  }
  if (!have('path')) throw new UsageError('state set needs --path <dotted.path> (or --ops-file <file>)')
  if (single.length !== 1)
    throw new UsageError('pass exactly one of --value <json>, --string <text> or --value-file <file|->')
  if (have('string')) return { value: String(opts.string), fromFile: false, raws: [String(opts.string)] }
  if (have('valueFile')) {
    const { value, raw } = readJsonFile(String(opts.valueFile), '--value-file', deps)
    return { value, fromFile: true, raws: [raw] }
  }
  try {
    return { value: JSON.parse(String(opts.value)), fromFile: false, raws: [String(opts.value)] }
  } catch {
    throw new UsageError(
      '--value must be JSON ("premium" with quotes, 3, true, {...}); use --string for a plain string',
    )
  }
}

// ---- offline validation -------------------------------------------------------------------------------------------

/** The normalised setState step for the options, refused when the value is a placeholder or the command is not allowed. */
function buildSetStep(opts, parsed) {
  const stateSteps = require('./e2e/state-steps')
  const arg = {}
  arg.layer = opts.layer == null ? 'global' : String(opts.layer)
  if (opts.node != null) arg.node = { id: String(opts.node) }
  if (opts.ack != null) arg.ack = String(opts.ack)
  if (parsed.ops) arg.ops = parsed.ops
  else {
    arg.path = String(opts.path)
    arg.value = parsed.value
  }
  let step
  try {
    step = stateSteps.normalizeStep('setState', arg, 0, UsageError)
  } catch (e) {
    throw new UsageError(String(e.message).replace(/^line 0: /, ''))
  }
  if (hasPlaceholder([step.value, step.ops]))
    throw Object.assign(
      new UsageError(
        'the value holds a <redacted:...> placeholder (a masked field, not a real value); writing it would put that text into the app. Pass the real value',
      ),
      { code: 'REDACTED_VALUE' },
    )
  if (step.layer === 'registry' && step.path && step.path.split('.').length !== 2)
    throw new UsageError(
      'registry writes are one <section>.<key> value at a time; a nested path would write the wrong key. Write the whole value instead',
    )
  const cmd = stateSteps.setStateCommand(step)
  const bad = require('./instrument/events').validateCommand(cmd)
  if (bad || !['set', 'registry.write'].includes(cmd.op)) throw new UsageError(bad || `op not allowed: ${cmd.op}`)
  return { step, cmd }
}

// ---- plan (dry run and confirmation) --------------------------------------------------------------------------------

// A value is shown only when no mask touches it at its path and it did not come from a file (a file is how a secret
// avoids argv; it is not echoed back either).
function shownValue(layer, pth, value, masks, fromFile) {
  if (fromFile) return false
  const { redact } = require('./instrument/events')
  const root = [layer, ...String(pth).split('.')]
  let cur = redact(
    root.reduceRight((acc, seg) => ({ [seg]: acc }), value),
    masks,
  )
  for (const seg of root) cur = cur && typeof cur === 'object' ? cur[seg] : cur
  return JSON.stringify(cur) === JSON.stringify(value)
}

function planOf({ step, cmd, host, masks, fromFile, tokenSet }) {
  const items = (step.ops || [{ path: step.path, value: step.value }]).map((o) => ({
    path: o.path,
    type: typeOf(o.value),
    bytes: sizeOf(o.value),
    shown: shownValue(step.layer, o.path, o.value, masks, fromFile),
    value: o.value,
  }))
  const shown = (i) => (i.shown ? JSON.stringify(i.value) : '<hidden>')
  const flow = step.ops
    ? `ops: [${items.map((i) => `{ path: ${i.path}, value: ${shown(i)} }`).join(', ')}]`
    : `path: ${items[0].path}, value: ${shown(items[0])}`
  const lines = [
    `state set plan (nothing has been sent)`,
    `  host    ${host}`,
    `  layer   ${step.layer}${step.node ? ` (node ${step.node.id})` : ''}`,
    ...items.map(
      (i) =>
        `  ${items.length > 1 ? 'op     ' : 'path   '} ${i.path}  <${i.type}, ${i.bytes} bytes>${i.shown ? ` ${JSON.stringify(i.value)}` : ''}`,
    ),
    `  ack     ${step.ack || 'applied'}`,
    `  hub op  ${cmd.op}`,
    `  as a flow step: - setState: { layer: ${step.layer}, ${flow}${step.ack ? `, ack: ${step.ack}` : ''} }`,
    `  BRIGHTTEST_HUB_TOKEN: ${tokenSet ? 'set' : 'NOT set (a real run stops with exit 2)'}`,
  ]
  const json = {
    ok: true,
    dryRun: true,
    op: cmd.op,
    layer: step.layer,
    ...(step.ops ? { paths: items.map((i) => i.path) } : { path: items[0].path }),
    values: items.map((i) => ({ path: i.path, type: i.type, bytes: i.bytes, ...(i.shown ? { value: i.value } : {}) })),
    ack: step.ack || 'applied',
    host,
    hubToken: tokenSet ? 'set' : 'missing',
  }
  return { lines, json }
}

const purposeOf = (step) =>
  step.ops ? `state set ${step.layer} (${step.ops.length} ops)` : `state set ${step.layer}:${step.path}`

// ---- shared runner ------------------------------------------------------------------------------------------------

function makeIo(opts, deps) {
  const out = deps.stdout || ((s) => process.stdout.write(s))
  const err = deps.stderr || ((s) => process.stderr.write(sanitizeLines(s)))
  const json = !!opts.json
  let secrets = []
  const io = {
    out,
    err,
    json,
    setSecrets: (s) => {
      secrets = s
    },
    say: (s) => err(`[brighttest state] ${scrub(s, secrets)}\n`),
    fail(code, name, message, data) {
      const m = scrub(message, secrets)
      if (json)
        out(JSON.stringify({ error: { code: name, message: m, data: data === undefined ? null : data } }) + '\n')
      else err(`[brighttest state] ${m}\n`)
      return code
    },
  }
  return io
}

// Everything before the lease: nothing here touches the device or the lease.
function preflight(opts, cfg, deps, io) {
  if (opts.studio || opts.studioUrl != null)
    return {
      code: io.fail(
        2,
        'USAGE',
        'writes never go through Studio; use its State panel (state set and state snapshot run their own hub)',
      ),
    }
  for (const k of REFUSED)
    if (opts[k])
      return {
        code: io.fail(2, 'USAGE', `--${k} is not available: state commands run against a device only, with no raw ops`),
      }
  const dc = deps.deviceCommand || require('./device-command')
  let t
  try {
    const amb = dc.ambiguousHostMessage(opts)
    if (amb) return { code: io.fail(2, 'USAGE', amb) }
    t = dc.resolveTarget(opts)
  } catch (e) {
    return { code: io.fail(2, 'USAGE', e && e.message ? e.message : String(e)) }
  }
  if (!t.host) return { code: io.fail(2, 'USAGE', 'no device host: pass --host or set ROKU_HOST') }
  let connectMs = DEFAULT_CONNECT_MS
  if (opts.connectTimeout != null) {
    const raw = String(opts.connectTimeout)
    if (/^\s*\d+(?:\.\d+)?\s*$/.test(raw))
      return { code: io.fail(2, 'USAGE', `--connect-timeout needs a unit: write 35s or 2m (got "${raw}")`) }
    connectMs = parseDurationMs(raw)
    if (connectMs === null || connectMs <= 0 || connectMs > MAX_CONNECT_MS)
      return {
        code: io.fail(
          2,
          'USAGE',
          `--connect-timeout needs a duration between 1s and ${MAX_CONNECT_MS / 1000}s (got "${raw}")`,
        ),
      }
  }
  return { dc, t, connectMs }
}

function needToken(deps, io) {
  const env = deps.env || process.env
  const hubMod = deps.hub || require('./instrument/hub')
  if (!hubMod.hubTokenFromEnv(env))
    return io.fail(
      2,
      'STATE_NO_HUB_TOKEN',
      'state set and state snapshot need BRIGHTTEST_HUB_TOKEN (32 hex characters) in the environment: the same value the app was built with (brighttest instrument build --net). No device request was sent.',
    )
  return null
}

/**
 * Lease, agent check, own state-only hub, one command, then stop. Resolves { code } on any failure (already reported) or
 * { result, lease, host } on success.
 */
async function live({ opts, cfg, deps, io, pre, step, verb, purpose, label, after }) {
  const env = deps.env || process.env
  const proc = deps.process || process
  const hubMod = deps.hub || require('./instrument/hub')
  const { dc, t, connectMs } = pre
  let addr
  try {
    addr = hubMod.hubAddress(cfg)
  } catch (e) {
    return { code: io.fail(2, 'USAGE', e && e.message ? e.message : String(e)) }
  }
  dc.announceCachedHost(t)
  const got = await (deps.acquireForLane || dc.acquireForLane)({
    cfg,
    // Only lease flags: no value or file name travels with the lease request.
    opts: { wait: opts.wait == null ? '0' : opts.wait, as: opts.as, purpose: opts.purpose || purpose },
    command: ['brighttest', 'state', verb === 'state-set' ? 'set' : 'snapshot'],
    verb,
    host: t.host,
    ecpPort: t.ecpPort,
    password: t.password,
    hygiene: false,
    allowBypass: false,
    hostSource: t.source,
    env,
  })
  if (got.code != null) {
    if (io.json)
      io.out(
        JSON.stringify({
          error: { code: LEASE_CODES[got.code] || 'LEASE', message: 'device lease not acquired', data: null },
        }) + '\n',
      )
    return { code: got.code }
  }
  const l = got.lease
  const undefer = (deps.deferSigint || require('./lease/registry').deferSigint)(l)
  const ac = new AbortController()
  let stopReason = null
  const stop = (why, detail) => {
    if (stopReason) return
    stopReason = { why, detail }
    ac.abort(new Error(why === 'signal' ? `interrupted by ${detail}` : 'the device lease was lost'))
  }
  // Set before the hub starts: the hub chains these handlers instead of replacing them.
  l.onLost = (reason) => stop('lease-lost', String(reason || 'lost'))
  l.onExpire = () => stop('lease-lost', 'the lease reached its deadline')
  const onSig = (sig) => () => stop('signal', sig)
  const onInt = onSig('SIGINT')
  const onTerm = onSig('SIGTERM')
  proc.on('SIGINT', onInt)
  proc.on('SIGTERM', onTerm)
  let hub = null
  let hint = null
  const interrupted = () => {
    if (stopReason && stopReason.why === 'lease-lost')
      return io.fail(77, 'LEASE_LOST', `the device lease was lost (${stopReason.detail}); nothing further was sent`)
    return io.fail(
      stopReason && stopReason.detail === 'SIGTERM' ? 143 : 130,
      'INTERRUPTED',
      'interrupted; the command may or may not have been applied',
    )
  }
  try {
    const appstate = deps.appstate || require('./e2e/appstate')
    const device = (deps.createDevice || require('./e2e/ecp').createDevice)({
      host: t.host,
      password: t.password,
      ecpPort: t.ecpPort,
    })
    const once = deps.stateOnce || require('./e2e/state-once')
    try {
      await once.requireAgentNode(device, { maxStateBytes: MAX_STATE_BYTES })
    } catch (e) {
      const notInstrumented = e && e.code === 'STATE_NOT_INSTRUMENTED'
      return {
        code: io.fail(
          notInstrumented ? 3 : 1,
          (e && e.code) || 'STATE_READ_FAILED',
          e && e.message ? e.message : String(e),
        ),
      }
    }
    if (stopReason) return { code: interrupted() }
    try {
      hub = await (deps.startLanHub || hubMod.startLanHub)({
        deviceHost: t.host,
        lease: l,
        tokens: [crypto.randomBytes(16).toString('hex')], // the operator's BRIGHTTEST_HUB_TOKEN is accepted as well
        port: addr.port,
        redactPaths: appstate.stateMasks(cfg),
        env,
        log: (m) => io.say(m),
        ...(deps.hubExtra || {}),
      })
    } catch (e) {
      const inUse = e && e.code === 'EADDRINUSE'
      return {
        code: io.fail(
          1,
          'HUB_START_FAILED',
          inUse
            ? `port ${addr.port} is already in use; free it or set instrument.hub.port in brighttest.json`
            : `cannot start the instrument hub: ${e && e.message ? e.message : String(e)}`,
        ),
      }
    }
    if (stopReason) return { code: interrupted() }
    hint = setTimeout(() => {
      if (!hub.agentLive()) io.say(`waiting for the app agent to connect (up to ${Math.round(connectMs / 1000)} s)`)
    }, deps.hintMs || CONNECT_HINT_MS)
    if (hint.unref) hint.unref()
    try {
      const result = await once.runStateOnce({
        hub,
        cfg,
        device,
        step,
        signal: ac.signal,
        connectMs: deps.connectMs || connectMs,
        stepMs: deps.stepMs,
        label,
        after,
        hubLabel: 'hub of this command',
        staysOpen: false,
      })
      return { result, lease: l, host: t.host }
    } catch (e) {
      if (stopReason) return { code: interrupted() }
      const notInstrumented = e && (e.code === 'STATE_NOT_INSTRUMENTED' || e.code === 'STATE_NOT_PUBLISHED')
      return {
        code: io.fail(
          notInstrumented ? 3 : 1,
          (e && e.code) || 'STATE_COMMAND_FAILED',
          e && e.message ? e.message : String(e),
        ),
      }
    }
  } finally {
    if (hint) clearTimeout(hint)
    proc.removeListener('SIGINT', onInt)
    proc.removeListener('SIGTERM', onTerm)
    if (hub) {
      try {
        await hub.stop()
      } catch {
        /* best-effort */
      }
    }
    try {
      undefer()
    } catch {
      /* best-effort */
    }
    if (l && l.release) l.release()
  }
}

// The lease holder's label comes from the lease record, so a nested run under an outer `device with --as <name>` (a
// re-entrant lease, no --as or BRIGHTTEST_AGENT of its own) still names the outer holder.
const agentOf = (opts, env, lease) =>
  (lease && (lease.agent || (lease.record && lease.record.holder && lease.record.holder.agent))) ||
  opts.as ||
  env.BRIGHTTEST_AGENT ||
  'unknown'
const leaseId8 = (lease) => String((lease && lease.leaseId) || '-').slice(0, 8)

// The prompt answer: the typed line, '' when the input ends (Ctrl-D, closed stream), null on Ctrl-C.
function defaultAsk(q, io = {}) {
  return new Promise((resolve) => {
    const rl = require('readline').createInterface({
      input: io.input || process.stdin,
      output: io.output || process.stderr,
      terminal: true,
    })
    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      rl.close()
      resolve(v)
    }
    rl.on('SIGINT', () => finish(null))
    rl.on('close', () => finish(''))
    rl.question(q, (a) => finish(a.trim()))
  })
}

function rejectFlags(opts, keys, action) {
  for (const k of keys)
    if (opts[k] !== undefined && opts[k] !== null && opts[k] !== false)
      throw new UsageError(`--${k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())} does not apply to state ${action}`)
}

// ---- state set ----------------------------------------------------------------------------------------------------

async function runSet(opts = {}, cfg = {}, deps = {}) {
  const io = makeIo(opts, deps)
  const env = deps.env || process.env
  let parsed
  let built
  try {
    rejectFlags(opts, SNAPSHOT_ONLY, 'set')
    if (opts.studio || opts.studioUrl != null)
      throw new UsageError(
        'writes never go through Studio; use its State panel (state set and state snapshot run their own hub)',
      )
    parsed = parseValue(opts, deps)
    built = buildSetStep(opts, parsed)
  } catch (e) {
    io.setSecrets(secretsOf([opts.string, opts.value].filter((x) => x != null)))
    return io.fail(2, (e && e.code) || 'USAGE', e && e.message ? e.message : String(e))
  }
  const { step, cmd } = built
  const values = step.ops ? step.ops.map((o) => o.value) : [step.value]
  io.setSecrets(secretsOf(values, parsed.raws))
  const pre = preflight(opts, cfg, deps, io)
  if (pre.code !== undefined) return pre.code
  const appstate = deps.appstate || require('./e2e/appstate')
  const hubMod = deps.hub || require('./instrument/hub')
  const tokenSet = !!hubMod.hubTokenFromEnv(env)
  const plan = planOf({
    step,
    cmd,
    host: pre.t.host,
    masks: appstate.stateMasks(cfg),
    fromFile: parsed.fromFile,
    tokenSet,
  })

  if (opts.dryRun) {
    io.out(io.json ? JSON.stringify(plan.json) + '\n' : plan.lines.join('\n') + '\n')
    return 0
  }
  const tokenCode = needToken(deps, io)
  if (tokenCode !== null) return tokenCode

  if (!opts.yes) {
    const tty = deps.isTTY !== undefined ? deps.isTTY : !!(process.stdin.isTTY && process.stderr.isTTY)
    if (!tty)
      return io.fail(
        2,
        'CONFIRMATION_REQUIRED',
        'state set changes the running app; pass --yes to confirm without a terminal (see --dry-run to preview)',
      )
    io.err(plan.lines.join('\n') + '\n')
    let raw
    try {
      raw = await (deps.ask || defaultAsk)(`Apply to ${pre.t.host}? [y/N] `)
    } catch {
      raw = ''
    }
    if (raw === null) return io.fail(130, 'INTERRUPTED', 'interrupted; nothing was sent')
    const answer = String(raw || '')
      .trim()
      .toLowerCase()
    if (answer !== 'y' && answer !== 'yes') return io.fail(1, 'CANCELLED', 'cancelled; nothing was sent')
  }

  const r = await live({ opts, cfg, deps, io, pre, step, verb: 'state-set', purpose: purposeOf(step), label: 'cli' })
  if (r.code !== undefined) return r.code
  const ack = step.ack || 'applied'
  const what = step.ops
    ? `${step.ops.length} ops (${step.ops.map((o) => `${o.path} ${describeValue(o.value)}`).join('; ')})`
    : `path ${step.path}, value ${describeValue(step.value)}`
  io.err(
    `[brighttest] state set applied: host ${r.host}, layer ${step.layer}, ${what}, ack ${ack}, lease ${leaseId8(r.lease)} as ${agentOf(opts, env, r.lease)}\n`,
  )
  if (io.json)
    io.out(
      JSON.stringify({
        ok: true,
        op: cmd.op,
        layer: step.layer,
        ...(step.ops ? { paths: step.ops.map((o) => o.path) } : { path: step.path }),
        ack,
        host: r.host,
      }) + '\n',
    )
  return 0
}

// ---- state snapshot -----------------------------------------------------------------------------------------------

function stamp(d) {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
}

// The file is a copy of masked state; it is written as a new regular file (never through a symlink, never over an
// existing one without --force) and is owner-only.
function checkOutTarget(file, force) {
  let st = null
  try {
    st = fs.lstatSync(file)
  } catch {
    /* new file */
  }
  if (!st) return null
  if (st.isSymbolicLink()) return `${file} is a symbolic link; refusing to write through it`
  if (st.isDirectory()) return '--out must be a file, not a directory'
  if (!st.isFile()) return `${file} is not a regular file`
  if (!force) return `${file} already exists; pass --force to replace it`
  return null
}

function writeOut(file, doc, force) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    (force ? fs.constants.O_TRUNC : fs.constants.O_EXCL) |
    (fs.constants.O_NOFOLLOW || 0)
  const fd = fs.openSync(file, flags, 0o600)
  try {
    if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600) // --force reuses the file: its old mode must not stay
    fs.writeSync(fd, JSON.stringify(doc, null, 2) + '\n')
  } finally {
    fs.closeSync(fd)
  }
}

async function runSnapshot(opts = {}, cfg = {}, deps = {}) {
  const io = makeIo(opts, deps)
  const env = deps.env || process.env
  const stateSteps = require('./e2e/state-steps')
  let step
  let outFile = null
  try {
    rejectFlags(opts, SET_ONLY, 'snapshot')
    if (opts.layer !== undefined && opts.layer !== null && String(opts.layer) === '')
      throw new UsageError('--layer needs a value')
    if (opts.force && opts.out == null) throw new UsageError('--force only applies with --out')
    const name = opts.name == null ? `cli-${stamp((deps.now || (() => new Date()))())}` : String(opts.name)
    try {
      step = stateSteps.normalizeStep('snapshot', { name }, 0, UsageError)
    } catch (e) {
      throw new UsageError(String(e.message).replace(/^line 0: snapshot: /, '--name '))
    }
    if (opts.out != null) {
      if (String(opts.out) === '') throw new UsageError('--out needs a file name')
      outFile = path.resolve(String(opts.out))
      const bad = checkOutTarget(outFile, !!opts.force)
      if (bad) throw new UsageError(bad)
    }
  } catch (e) {
    return io.fail(2, 'USAGE', e && e.message ? e.message : String(e))
  }
  const pre = preflight(opts, cfg, deps, io)
  if (pre.code !== undefined) return pre.code
  const tokenCode = needToken(deps, io)
  if (tokenCode !== null) return tokenCode

  const r = await live({
    opts,
    cfg,
    deps,
    io,
    pre,
    step,
    verb: 'state-snapshot',
    purpose: 'state snapshot',
    label: 'cli',
    after: (st) => st.hub.stateOps.getSnapshot(`${st.scope}:${step.name}`),
  })
  if (r.code !== undefined) return r.code

  // The copy is masked here with the local config before anything is counted, shown or written.
  const appstate = deps.appstate || require('./e2e/appstate')
  const raw = r.result.extra || {}
  const masked = appstate.maskAgent(
    { layers: Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, { state: v }])) },
    appstate.stateMasks(cfg),
  )
  let layers = Object.fromEntries(Object.entries(masked.layers).map(([k, v]) => [k, v.state]))
  if (opts.layer != null) {
    const want = String(opts.layer).toLowerCase()
    const key = Object.keys(layers).find((k) => k.toLowerCase() === want)
    if (key === undefined)
      return io.fail(
        1,
        'STATE_LAYER_NOT_FOUND',
        `the snapshot has no layer "${opts.layer}" (layers: ${Object.keys(layers).join(', ') || 'none'})`,
      )
    layers = { [key]: layers[key] }
  }
  const bytes = Buffer.byteLength(JSON.stringify(layers), 'utf8')
  if (bytes > MAX_STATE_BYTES)
    return io.fail(
      1,
      'APP_STATE_TOO_LARGE',
      `snapshot is ${bytes} bytes, over the ${MAX_STATE_BYTES}-byte cap; nothing was truncated or written (narrow with --layer)`,
      { bytes, cap: MAX_STATE_BYTES },
    )
  if (outFile) {
    try {
      const bad = checkOutTarget(outFile, !!opts.force)
      if (bad) throw new Error(bad)
      writeOut(outFile, { v: 1, name: step.name, layers }, !!opts.force)
    } catch (e) {
      return io.fail(1, 'WRITE_FAILED', `could not write ${outFile}: ${e && e.message ? e.message : String(e)}`)
    }
    io.err(`[brighttest state] wrote ${outFile} (${bytes} bytes; masked, so not a full backup)\n`)
  }
  io.err(
    `[brighttest] state snapshot taken: host ${r.host}, name ${step.name}, ${Object.keys(layers).length} layer(s), ${bytes} bytes, lease ${leaseId8(r.lease)} as ${agentOf(opts, env, r.lease)}\n`,
  )
  io.out(
    io.json
      ? JSON.stringify({ name: step.name, layers, bytes, ...(outFile ? { out: outFile } : {}) }) + '\n'
      : JSON.stringify(layers, null, 2) + '\n',
  )
  return 0
}

module.exports = { defaultAsk, runSet, runSnapshot, parseValue, buildSetStep, planOf, MAX_STATE_BYTES }
