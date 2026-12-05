// @ts-check
'use strict'

/** @typedef {Error & { code?: string, retryable?: boolean, appId?: string }} CodedError */
const fs = require('fs')
const path = require('path')
const { palette } = require('../reporter')
const { createDevice } = require('./ecp')
const { resolveEcpPort, resolveDevice } = require('../devices')
const { acquireForLane } = require('../device-command')
const resetLib = require('./reset')
const doctor = require('../doctor')
const sg = require('./sgnodes')
const { waitForReady, blockingOverlay, READY_DEFAULTS } = require('./ready')
const logsLib = require('./logs')
const sel = require('./select')
const nav = require('./navigate')
const routeDraft = require('./route-draft')
const { RouteFacts } = require('./route-facts')
const ab = require('./assert-builder')
const appstate = require('./appstate')
const netSteps = require('./net-steps')
const stateSteps = require('./state-steps')
// NET-HUB-PORT: the three real causes of a missing handshake, with the address this run expects. No token value.
function handshakeMessage(ctx) {
  let expected = 'unknown'
  try {
    const { hubAddress } = require('../instrument/hub')
    const a = hubAddress(ctx.cfg)
    const port = (ctx.net && ctx.net.hub && ctx.net.hub.port) || a.port
    expected = `${a.host || 'unresolved (no instrument.hub.host and no LAN address)'}:${port}`
  } catch (e) {
    expected = `unresolved (${e.message})`
  }
  let cause3 =
    '(3) the token baked in the build differs from the hub token (BRIGHTTEST_HUB_TOKEN at build time vs at run time).'
  try {
    const store = require('../instrument/hub-token-store')
    const sha = ctx.cfg && ctx.cfg.rootDir ? store.latestSha(ctx.cfg.rootDir) : null
    if (sha) cause3 = `(3) ${store.mismatchMessage(sha)}`
  } catch (e) {
    /* no store: keep the generic text */
  }
  return (
    'no agent.hello/BT_url handshake seen. Likely causes: ' +
    '(1) the build was not made with `brighttest instrument build --net`, or its hub host is inactive; ' +
    '(2) the host or port baked in the build differs from the hub this run started ' +
    `(this run expects ${expected}; set instrument.hub.host and instrument.hub.port in brighttest.json and rebuild; the build's baked address is not read here); ` +
    cause3
  )
}
const screenMaps = require('./screen-maps')
const { resolveE2eScreens, ConfigError } = require('../config')
const { parseFlow, loadFlow, collectFlowFiles, checkLaunchParams, checkRequires, FlowError } = require('./flow')

// The `brighttest e2e` lane: drive a flow file on a real Roku over ECP and assert on the live SceneGraph
// tree. Deterministic and author-first — no model in the loop. Reuses the reporter palette for a grouped
// ✓/✗ view consistent with the other lanes. See design/e2e-lane.md.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Structural equality on parsed JSON values (objects compare by own keys, arrays by order).
function deepEqual(a, b) {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a),
    kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]))
}

// Bounded sgnodes reads on the interactive path: fail fast (a few retries) rather than hammering a
// render thread that's busy with video, so polls stay responsive and never hang.
const READ_OPTS = { retries: 3, backoffMs: 150 }
const readWithin = (ms) => ({ ...READ_OPTS, timeoutMs: ms })

// Resolve the device target from flags, falling back to ROKU_HOST/ROKU_PASSWORD (same convention the
// --device lane documents).
function resolveTarget(opts) {
  return {
    host: opts.host || process.env.ROKU_HOST || null,
    password: opts.password || process.env.ROKU_PASSWORD || null,
    ecpPort: resolveEcpPort(opts.ecpPort), // --ecp-port > ROKU_ECP_PORT > 8060
  }
}

// A step run on behalf of a caller that can withdraw (Studio losing its device lease) carries an AbortSignal
// in ctx.signal: once it fires, nothing may touch the device any more.
function throwIfAborted(signal) {
  if (signal && signal.aborted) throw new Error(String(signal.reason || 'aborted'))
}

// Wrap a device so every method call throws once `signal` has fired. Methods run with the wrapper as `this`,
// so a loop inside one (keypressSeq, text) stops at its next call.
function guardDevice(device, signal) {
  if (!signal) return device
  return new Proxy(device, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver)
      if (typeof v !== 'function') return v
      return function guarded(...args) {
        throwIfAborted(signal)
        return v.apply(this === undefined ? receiver : this, args)
      }
    },
  })
}

// Poll `fn` until it returns a truthy value or the timeout elapses. Returns the value or null. A thrown
// fn (e.g. a transient sgnodes RPC timeout while the render thread is busy buffering video) is treated as
// "not yet" so polling keeps trying until the deadline rather than failing the assertion outright.
// `probe` (optional) runs after every unsatisfied poll, before sleeping; it throws to abort the wait (the
// crash probe throws APP_CRASHED so a dead app fails fast instead of timing out on the selector).
//
// The step budget is one deadline: `fn` receives the remaining milliseconds so each device request inside it can
// carry min(remaining, its own timeout), and a probe still in flight when the deadline passes is cut off (it
// counts as "not yet"), so a hung render thread cannot keep a step past its `timeout`.
const CUT = Symbol('cut')
function cutAfter(p, ms) {
  let t
  const timer = new Promise((resolve) => {
    t = setTimeout(() => resolve(CUT), Math.max(0, ms))
  })
  return Promise.race([p, timer]).finally(() => clearTimeout(t))
}
const PROBE_GRACE_MS = 1000 // the crash probe still runs on the last miss; it is bounded, not skipped
async function pollUntilBase(fn, { timeoutMs, intervalMs = 250, signal = null, probe = /** @type {any} */ (null) }) {
  const deadline = Date.now() + timeoutMs
  const left = () => Math.max(0, deadline - Date.now())
  for (;;) {
    throwIfAborted(signal)
    let v = null
    try {
      v = await cutAfter(
        Promise.resolve().then(() => fn(left())),
        left(),
      )
      if (v === CUT) v = null
    } catch (e) {
      throwIfAborted(signal)
      v = null
    }
    if (v) return v
    if (probe) await cutAfter(probe(), Math.max(left(), PROBE_GRACE_MS))
    if (Date.now() >= deadline) return null
    await sleep(Math.min(intervalMs, left()))
  }
}

// Crash probe: after a missed poll, ask ECP what is in front. If the app under test is no longer the active
// app, it exited or crashed: throw APP_CRASHED (retryable: false) instead of letting the wait time out on a
// selector. A probe that cannot read active-app (or a device without activeApp) stays silent, so selector
// timeouts with the app still in front are unchanged.
function makeCrashProbe(ctx) {
  const { device } = ctx
  if (!device || typeof device.activeApp !== 'function') return null
  const appId = (ctx.opts && ctx.opts.app) || (ctx.flow && ctx.flow.appId) || 'dev'
  return async function crashProbe() {
    throwIfAborted(ctx.signal)
    let app
    try {
      app = await device.activeApp()
    } catch (e) {
      throwIfAborted(ctx.signal)
      return
    }
    if (!app || String(app.id) === String(appId)) return
    const now = app.home ? 'Home' : app.name || app.id || 'nothing'
    const err = /** @type {CodedError} */ (
      new Error(`APP_CRASHED: app ${appId} is no longer in front (active: ${now}); it exited or crashed`)
    )
    err.code = 'APP_CRASHED'
    err.retryable = false
    throw err
  }
}

// The error for a console crash seen by the log reader (debugger prompt on 8085) after a step: same code and
// not-retryable flag as the crash probe, with the crash summary kept in the message.
function crashedError(ctx, crash) {
  const appId = (ctx.opts && ctx.opts.app) || (ctx.flow && ctx.flow.appId) || 'dev'
  const err = /** @type {CodedError} */ (new Error(`APP_CRASHED: app crashed: ${crash.summary}`))
  err.appId = appId
  err.code = 'APP_CRASHED'
  err.retryable = false
  return err
}

// True when the next step is an assertion that matches a node by id: it polls the tree on its own, so
// the settle read before it is redundant.
const ID_ASSERT_OPS = new Set(['assertVisible', 'waitFor', 'assertGone', 'assertFocused', 'assertText', 'assertField'])
function assertsId(next) {
  return !!(next && ID_ASSERT_OPS.has(next.op) && next.selector && next.selector.id !== undefined)
}

// Let the UI settle after an action, but never fail the action if the settle read times out — a keypress
// that kicks off heavy work (video buffering, a screen transition) can peg the render thread; the keypress
// itself already succeeded, and the next step's assertion polls for the real state anyway.
async function settle(device, next) {
  if (assertsId(next)) return // the id assertion polls for the real state itself
  try {
    await sg.fetchTree(device, { retries: 1, backoffMs: 100 })
  } catch (e) {
    /* best-effort */
  }
  await sleep(150)
}

// After launch, sgnodes reports "Channel not running" until the scene is up — wait it out.
async function waitForChannel(device, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      return await sg.fetchTree(device, READ_OPTS)
    } catch (e) {
      if (e.code === 'CHANNEL_NOT_RUNNING' && Date.now() < deadline) {
        await sleep(500)
        continue
      }
      throw e
    }
  }
}

// ---- screen maps: resolved per unit, before the unit touches the device ----------------------------------------------

/** One-line text for a finding: where it is, the JSON pointer, what is wrong. */
// Paths in a finding (its file label and the labels quoted in its message) are shown with forward slashes on every
// platform; `sep` is the platform's separator (a parameter so a test can feed Windows paths).
/** @param {any} text @param {string} [sep] */
const posixPath = (text, sep = path.sep) => (sep === '/' ? String(text) : String(text).split(sep).join('/'))
/** @param {Record<string, any>} f @param {string} [sep] */
const screenFindingText = (f, sep = path.sep) =>
  `${posixPath(f.file, sep)}${f.pointer ? ' ' + f.pointer : ''}: ${posixPath(f.message, sep)}`
const isMapPath = (e) => typeof e === 'string' && e.endsWith('.screen.json')

// Does a library finding belong to the file `<name>.screen.json`? Labels use the platform separator (`\` on Windows),
// so the file name is taken after either separator.
/** @param {Record<string, any>[]} findings @param {string} name */
const hasInvalidMapFile = (findings, name) =>
  findings.some((f) => String(f.file).split(/[\\/]/).pop() === `${name}.screen.json`)

/**
 * Load the project's map library (`e2e.screens`) once. Throws ConfigError for a bad `e2e.screens` shape.
 * Returns { library, findings, root }; `findings` are the validation errors of the library files.
 */
function loadScreenLibrary(cfg, opts) {
  const entries = resolveE2eScreens(cfg)
  // The project root for `e2e.screens` and flow-relative checks is cfg.rootDir (opts.cwd when the caller sets one).
  const root = path.resolve((opts && opts.cwd) || (cfg && cfg.rootDir) || process.cwd())
  if (!entries.length) return { library: { maps: [], findings: [], warnings: [] }, findings: [], root }
  const library = screenMaps.loadLibrary(entries, { root })
  return { library, findings: library.findings, root }
}

/**
 * The map set of one flow or subflow. `spec` is its `config.screens` (undefined: the whole library, [] none).
 * Returns { maps, selection, findings }: `selection` are the errors in the flow's own references (an unknown name,
 * a missing path), `findings` all errors that stop the unit, library files that failed validation included when the
 * flow draws on the library.
 */
function resolveScreens(spec, lib, flowFile) {
  const flowDir = flowFile ? path.dirname(path.resolve(flowFile)) : lib.root
  const label = flowFile ? path.relative(lib.root, path.resolve(flowFile)).split(path.sep).join('/') : 'flow'
  // (screen-maps.js types the options as { label, pointer } only; root and flowDir are read there too)
  const sel = screenMaps.selectForFlow(lib.library, spec, /** @type {any} */ ({ root: lib.root, flowDir, label }))
  // A name whose file is in the library but failed validation is not "unknown": say so (the file's own findings,
  // with their JSON pointers, are in `lib.findings`).
  const invalid = (name) => hasInvalidMapFile(lib.findings, name)
  sel.findings = sel.findings.map((f) => {
    const m = f.rule === 'S13' && /^no screen map named "(.*)" in the library$/.exec(f.message)
    return m && invalid(m[1]) ? { ...f, message: `screen map "${m[1]}" exists but is invalid (see its findings)` } : f
  })
  const usesLibrary = spec === undefined || spec.some((e) => !isMapPath(e))
  return {
    maps: sel.maps,
    selection: sel.findings,
    findings: [...(usesLibrary ? lib.findings : []), ...sel.findings],
  }
}

/**
 * A `focus` step that names a screen the flow's maps do not include is an error before any device call. Returns
 * findings ({ file, pointer, message }) for the steps of `flow` (a parsed flow); `maps` are the flow's resolved entries.
 * @param {{ steps: Record<string, any>[] }} flow
 * @param {{ name: string }[]} maps
 * @param {string} file
 */
function focusScreenFindings(flow, maps, file) {
  const names = new Set((maps || []).map((m) => m.name))
  return flow.steps
    .filter((st) => st.op === 'focus' && st.screen !== undefined && !names.has(st.screen))
    .map((st) => ({
      file,
      pointer: '',
      message: `focus step at line ${st.line} names screen "${st.screen}", which is not among this flow's screen maps`,
    }))
}

// One step's runtime context. `deviceInfo` is the record the run read once at start (for `requires:`).
/** @typedef {{ device: Record<string, any>, cfg: Record<string, any>, opts: Record<string, any>, flow: Record<string, any>, deviceInfo?: Record<string, any>|null, routeFacts?: Record<string, any>|null, unitId?: string|null, screens?: any[], screenLib?: Record<string, any>|null, trace?: any }} MakeCtxOptions */
/** @param {MakeCtxOptions} o */
function makeCtx({
  device,
  cfg,
  opts,
  flow,
  deviceInfo = null,
  routeFacts = null,
  unitId = null,
  screens = [],
  screenLib = null,
  trace = null,
}) {
  const stepTimeoutMs = (opts.timeout || flow.config.timeout || 10) * 1000
  return {
    device,
    cfg,
    opts,
    flow,
    stepTimeoutMs,
    deviceInfo,
    noSystemDialog: flow.config.noSystemDialog === true,
    redactState: appstate.redactStateOn({ cfg, opts, flow }),
    // The run's focus facts for this device and app, and who is asking. Subflows copy the context, so they share
    // the same partition object. Facts come from earlier flows on this device and app; a flow run alone gets none from other flows, and later focus steps of one flow reuse what its own presses learned.
    routeFacts,
    unitId,
    // The screen maps this unit may use (entries of { name, file, label, map }), resolved before any device call. A
    // subflow with its own `config.screens` runs on a narrowed copy; the parent keeps its set. `screenLib` is the
    // project library the sets are drawn from.
    screens,
    screenLib,
    // The run's route trace when --save-learned is on (shared by every flow and device of the run), else null.
    trace,
  }
}

// DQ4-F3: STATE_NOT_INSTRUMENTED often means the run listened on a different hub port than the build baked (a run from a
// directory without the example's brighttest.json uses the default 8790). Name the port used; when the build's port is
// known (`bakedPort`), name both. The build does not record its port where the runner can read it, so usually it is unknown.
function hubPortHint(cfg, bakedPort) {
  let used
  try {
    used = require('../instrument/hub').hubAddress(cfg).port
  } catch (_) {
    used = (cfg && cfg.instrument && cfg.instrument.hub && cfg.instrument.hub.port) || 8790
  }
  if (bakedPort != null && bakedPort !== used)
    return `hub port mismatch: this run uses port ${used} but the build baked port ${bakedPort}; set instrument.hub.port in brighttest.json to ${bakedPort} (run from the directory that has it) or rebuild`
  if (bakedPort != null) return `hub port ${used} matches the build`
  return `this run uses hub port ${used} (instrument.hub.port in brighttest.json, default 8790); the build's baked port is not recorded, so a mismatch is possible: run from the directory with the brighttest.json used at build time, or rebuild with the same value`
}
/**
 * @param {any} e
 * @param {Record<string, any>} cfg
 * @param {*} bakedPort
 */
function withPortHint(e, cfg, bakedPort) {
  if (!e || e.code !== 'STATE_NOT_INSTRUMENTED' || (e.message || '').includes('hub port')) return e
  const out = /** @type {CodedError} */ (new Error(`${e.message}. ${hubPortHint(cfg, bakedPort)}`))
  out.name = e.name
  out.code = e.code
  if (e.retryable !== undefined) out.retryable = e.retryable
  return out
}

// A failed `requires:` is a skip, not a failure: the error carries this code so runFlow can tell them apart.
function unmetRequirement(reason) {
  const err = /** @type {CodedError} */ (new Error(reason))
  err.code = 'REQUIRES_UNMET'
  err.retryable = false
  return err
}

// `noSystemDialog` guard: refuse to press keys while a root system dialog is in front. Uses the readiness
// gate's own detection (root subtype of the live tree). A tree that cannot be read does not block the step.
async function guardNoSystemDialog(ctx, what) {
  if (!ctx.noSystemDialog) return
  let tree
  try {
    tree = await sg.fetchTree(ctx.device, { retries: 1, backoffMs: 100 })
  } catch (e) {
    throwIfAborted(ctx.signal)
    return
  }
  if (blockingOverlay(tree.roots, READY_DEFAULTS) === 'system-dialog') {
    const err = /** @type {CodedError} */ (
      new Error(`noSystemDialog: a system dialog is in front; refusing to ${what}`)
    )
    err.code = 'SYSTEM_DIALOG'
    err.retryable = false
    throw err
  }
}

// Per-op executors. Each takes (step, ctx) and returns { detail } or throws; EXEC_HANDLERS maps step.op to one.
async function execLaunch(step, ctx) {
  const { device } = ctx
  await guardNoSystemDialog(ctx, 'launch')
  const appId = ctx.opts.app || ctx.flow.appId || 'dev'
  // Matrix params (ctx.launchParams) override the flow's own launch params for deep-link sweeps.
  const params = { ...(step.params || {}), ...(ctx.launchParams || {}) }
  checkLaunchParams(params, `step at line ${step.line}`)
  // Roku ignores launch params while the channel is resident, so with params set always go Home first.
  if (Object.keys(params).length > 0) {
    await device.keypress('Home')
    await sleep(800)
  }
  const status = await device.launch(appId, params, { maybeLaunched: !!ctx.opts.afterSideload })
  // The gate (not the launch POST) decides readiness: a sideload can return before sgnodes is up.
  // Dev channel only; other channel ids keep the previous behaviour (ADR 0005 open item 3, option a).
  if (appId === 'dev') {
    try {
      await waitForReady(device, { appId, flowConfig: ctx.flow.config, maybeLaunched: status >= 400 })
    } catch (e) {
      if (ctx.noSystemDialog && /system-dialog in front/.test(e.message || '')) {
        const err = /** @type {CodedError} */ (
          new Error('noSystemDialog: a system dialog is in front after launch; refusing to continue')
        )
        err.code = 'SYSTEM_DIALOG'
        err.retryable = false
        throw err
      }
      throw e
    }
  } else {
    await waitForChannel(device)
    await sg.waitForSettle(device)
  }
  if (ctx.net) {
    // NET-N-T9: fail fast on a build that never dials the hub
    try {
      await netSteps.awaitHandshake(ctx)
    } catch (e) {
      throw e && e.message === netSteps.HANDSHAKE_ERROR ? new Error(handshakeMessage(ctx)) : e
    }
  }
  if (ctx.state) await stateSteps.awaitHandshake(ctx) // STA-S-T7: typed fail-fast when the build has no agent
  return { detail: appId + (Object.keys(params).length ? ' (deep link)' : '') }
}

async function execRequires(step, ctx) {
  const reason = checkRequires(step.requires, ctx.deviceInfo)
  if (reason) throw unmetRequirement(reason)
  return { detail: 'requirements met' }
}

async function execHoldKey(step, ctx, next) {
  const { device } = ctx
  await guardNoSystemDialog(ctx, `hold ${step.key}`)
  await device.holdKey(step.key, step.ms)
  await settle(device, next)
  return { detail: `${step.key} held ${step.ms}ms` }
}

async function execPress(step, ctx, next) {
  const { device } = ctx
  await guardNoSystemDialog(ctx, `press ${step.key}`)
  await device.keypressSeq(step.key, step.count)
  await settle(device, next)
  return { detail: step.count > 1 ? `${step.key} ×${step.count}` : step.key }
}

async function execBack(step, ctx, next) {
  const { device } = ctx
  await guardNoSystemDialog(ctx, 'press Back')
  await device.keypress('Back')
  await settle(device, next)
  return { detail: 'Back' }
}

async function execHome(step, ctx) {
  const { device } = ctx
  await guardNoSystemDialog(ctx, 'press Home')
  await device.keypress('Home')
  await sleep(800)
  return { detail: 'Home' }
}

async function execScreenshot(step, ctx) {
  // The capture itself is driven by runFlow()/maybeScreenshot() (it honors --screenshots-mode and
  // needs the flow/index context); here the step is just a settled marker.
  return { detail: step.name }
}

async function execText(step, ctx, next) {
  const { device } = ctx
  await guardNoSystemDialog(ctx, 'type text')
  await device.text(step.value)
  await settle(device, next)
  return { detail: JSON.stringify(step.value) }
}

async function execWait(step, ctx) {
  await sleep(step.ms)
  return { detail: `${step.ms}ms` }
}

async function execAssertMedia(step, ctx) {
  const { device, stepTimeoutMs } = ctx
  const probe = makeCrashProbe(ctx)
  const pollUntil = (fn, o) => pollUntilBase(fn, { ...o, signal: ctx.signal, probe })
  // Poll the ECP media-player (not sgnodes) so it holds up during fullscreen playback.
  const timeout = step.timeout ? step.timeout * 1000 : stepTimeoutMs
  let last = 'none'
  const ok = await pollUntil(
    async () => {
      const mp = await device.mediaPlayer()
      last = mp.state
      return mp.state === step.state ? mp : null
    },
    { timeoutMs: timeout },
  )
  if (!ok)
    throw new Error(
      `media player did not reach state ${JSON.stringify(step.state)} within ${timeout / 1000}s (last: ${last})`,
    )
  return { detail: `media ${step.state}` }
}

async function execRunFlow(step, ctx) {
  // Load a subflow relative to the parent flow, substitute ${env} in its text, run its steps inline.
  const base = ctx.flow && ctx.flow.file ? path.dirname(ctx.flow.file) : (ctx.opts && ctx.opts.rootDir) || process.cwd()
  let subPath = path.resolve(base, step.file)
  // Embedding hook (MCP): a caller that confines flow files may veto or rewrite the resolved path. The CLI sets none.
  if (typeof ctx.resolveSubflow === 'function') subPath = ctx.resolveSubflow(subPath, step.file)
  let text
  try {
    text = fs.readFileSync(subPath, 'utf8')
  } catch {
    throw new Error(`runFlow: cannot read ${step.file}`)
  }
  const env = step.env || {}
  text = text.replace(/\$\{(\w+)\}/g, (m, k) => (k in env ? String(env[k]) : m))
  let sub
  try {
    sub = parseFlow(text)
  } catch (e) {
    throw new Error(
      ctx.quietSubflowErrors
        ? `runFlow ${step.file}: the subflow is not valid flow syntax`
        : `runFlow ${step.file}: ${e.message}`,
    )
  }
  const depth = (ctx._depth || 0) + 1
  if (depth > 10) throw new Error(`runFlow: nesting too deep (cycle via ${step.file}?)`)
  if (sub.requires) {
    const why = checkRequires(sub.requires, ctx.deviceInfo)
    if (why) throw unmetRequirement(why)
  }
  let subScreens = ctx.screens
  if (sub.config.screens !== undefined) {
    const lib = ctx.screenLib || {
      library: { maps: [], findings: [], warnings: [] },
      findings: [],
      root: process.cwd(),
    }
    const r = resolveScreens(sub.config.screens, lib, subPath)
    if (r.findings.length)
      throw new Error(`runFlow ${step.file}: screen maps: ${r.findings.map((x) => screenFindingText(x)).join('; ')}`)
    subScreens = r.maps
  }
  const unknown = focusScreenFindings(sub, subScreens, step.file)
  if (unknown.length) throw new Error(`runFlow ${step.file}: ${unknown.map((x) => x.message).join('; ')}`)
  const subCtx = {
    ...ctx,
    screens: subScreens,
    flow: { ...sub, file: subPath },
    noSystemDialog: ctx.noSystemDialog || sub.config.noSystemDialog === true,
    redactState: ctx.redactState === true || sub.config.redactState === true,
    _depth: depth,
  }
  for (let i = 0; i < sub.steps.length; i++) {
    throwIfAborted(ctx.signal)
    try {
      await execStep(sub.steps[i], subCtx, sub.steps[i + 1])
    } catch (e) {
      const wrapped = /** @type {CodedError} */ (
        new Error(`runFlow ${step.file} → step ${i + 1} (${sub.steps[i].op}): ${e.message}`)
      )
      if (e.code) {
        wrapped.code = e.code
        wrapped.retryable = e.retryable
      }
      throw wrapped
    }
  }
  return { detail: `${step.file} (${sub.steps.length} step${sub.steps.length === 1 ? '' : 's'})` }
}

async function execFocus(step, ctx) {
  const { device } = ctx
  await guardNoSystemDialog(ctx, 'move focus')
  const { presses, route, screen, across } = await nav.focusTo(device, step.selector, {
    maxPresses: step.maxPresses,
    screens: ctx.screens,
    screen: step.screen,
    facts: ctx.routeFacts && ctx.unitId ? { partition: ctx.routeFacts, unitId: ctx.unitId } : undefined,
    trace: ctx.trace || undefined,
  })
  return { detail: `${sel.describe(step.selector)} (${focusRouteDetail(presses, route, screen, across)})` }
}

// "10 presses on screen "settings-menu": geometry 8, explore 2" — how many presses, where, and which kind of move.
// A step that crossed screens says so: "6 presses across screens "tabs-a" -> "tabs-b": map 6".
function focusRouteDetail(presses, route, screen, across) {
  const head = `${presses} press${presses === 1 ? '' : 'es'}`
  if (!presses) return head
  const crossed = Array.isArray(across) && across.length > 1
  const on = crossed
    ? ` across screens ${across.map((n) => `"${n}"`).join(' -> ')}`
    : screen && screen.label
      ? ` on screen "${screen.label}"`
      : ''
  const counts = new Map()
  for (const e of route) counts.set(e.source, (counts.get(e.source) || 0) + 1)
  const order = ['map', 'hint', 'observed', 'reverse', 'geometry', 'explore']
  const by = order.filter((k) => counts.has(k)).map((k) => `${k} ${counts.get(k)}`)
  return `${head}${on}: ${by.join(', ')}`
}

async function execPressUntil(step, ctx) {
  const { device } = ctx
  const probe = makeCrashProbe(ctx)
  await guardNoSystemDialog(ctx, `press ${step.key}`)
  for (let i = 0; i < step.max; i++) {
    throwIfAborted(ctx.signal)
    const tree = await sg.fetchTreeFor(device, step.selector, READ_OPTS)
    if (sel.matchOne(tree.roots, step.selector))
      return { detail: `${sel.describe(step.selector)} after ${i} press(es)` }
    await device.keypress(step.key)
    await sg.waitForSettle(device, { probe: /** @type {any} */ (probe) })
  }
  const tree = await sg.fetchTreeFor(device, step.selector, READ_OPTS)
  if (sel.matchOne(tree.roots, step.selector))
    return { detail: `${sel.describe(step.selector)} after ${step.max} press(es)` }
  throw new Error(`pressUntil: ${sel.describe(step.selector)} not visible after ${step.max}× ${step.key}`)
}

async function execAssertVisible(step, ctx) {
  const { device, stepTimeoutMs } = ctx
  const probe = makeCrashProbe(ctx)
  const pollUntil = (fn, o) => pollUntilBase(fn, { ...o, signal: ctx.signal, probe })
  const timeout = step.timeout ? step.timeout * 1000 : stepTimeoutMs
  const found = await pollUntil(
    async (rem) => sel.matchOne((await sg.fetchTreeFor(device, step.selector, readWithin(rem))).roots, step.selector),
    { timeoutMs: timeout },
  )
  if (!found) throw new Error(`${sel.describe(step.selector)} not visible within ${timeout / 1000}s`)
  return { detail: sel.describe(step.selector) }
}

async function execAssertGone(step, ctx) {
  const { device, stepTimeoutMs } = ctx
  const probe = makeCrashProbe(ctx)
  const pollUntil = (fn, o) => pollUntilBase(fn, { ...o, signal: ctx.signal, probe })
  const gone = await pollUntil(
    async (rem) =>
      sel.matchOne((await sg.fetchTreeFor(device, step.selector, readWithin(rem))).roots, step.selector) ? false : true,
    { timeoutMs: stepTimeoutMs },
  )
  if (!gone) throw new Error(`${sel.describe(step.selector)} still visible after ${stepTimeoutMs / 1000}s`)
  return { detail: sel.describe(step.selector) }
}

async function execAssertFocused(step, ctx) {
  const { device, stepTimeoutMs } = ctx
  const probe = makeCrashProbe(ctx)
  const pollUntil = (fn, o) => pollUntilBase(fn, { ...o, signal: ctx.signal, probe })
  const ok = await pollUntil(
    async (rem) => {
      const n = sel.matchOne((await sg.fetchTreeFor(device, step.selector, readWithin(rem))).roots, step.selector)
      return n && n.focused ? n : null
    },
    { timeoutMs: stepTimeoutMs },
  )
  if (!ok) throw new Error(`${sel.describe(step.selector)} not focused within ${stepTimeoutMs / 1000}s`)
  return { detail: sel.describe(step.selector) }
}

async function execAssertText(step, ctx) {
  const { device, stepTimeoutMs } = ctx
  const probe = makeCrashProbe(ctx)
  const pollUntil = (fn, o) => pollUntilBase(fn, { ...o, signal: ctx.signal, probe })
  let lastText = null
  const ok = await pollUntil(
    async (rem) => {
      const n = sel.matchOne((await sg.fetchTreeFor(device, step.selector, readWithin(rem))).roots, step.selector)
      if (!n) return null
      lastText = n.text
      if (step.equals !== undefined) return n.text === step.equals ? n : null
      return (n.text || '').includes(step.contains) ? n : null
    },
    { timeoutMs: stepTimeoutMs },
  )
  if (!ok) {
    const want =
      step.equals !== undefined ? `equals ${JSON.stringify(step.equals)}` : `contains ${JSON.stringify(step.contains)}`
    const got = lastText === null ? 'node not found' : `got ${JSON.stringify(lastText)}`
    throw new Error(`assertText ${sel.describe(step.selector)} ${want} — ${got}`)
  }
  return {
    detail: `${sel.describe(step.selector)} ${step.equals !== undefined ? '= ' + JSON.stringify(step.equals) : '⊇ ' + JSON.stringify(step.contains)}`,
  }
}

async function execAssertField(step, ctx) {
  const { device, stepTimeoutMs } = ctx
  const probe = makeCrashProbe(ctx)
  const pollUntil = (fn, o) => pollUntilBase(fn, { ...o, signal: ctx.signal, probe })
  // Assert any raw sgnodes field (the values `inspect` shows). attrs are strings, so compare as
  // strings — equals is exact, contains is a substring. Missing field ≠ empty: reported distinctly.
  let found = false,
    lastVal
  const want = step.equals !== undefined ? String(step.equals) : String(step.contains)
  const ok = await pollUntil(
    async (rem) => {
      const n = sel.matchOne((await sg.fetchTreeFor(device, step.selector, readWithin(rem))).roots, step.selector)
      if (!n) return null
      found = true
      const raw = n.attrs ? n.attrs[step.field] : undefined
      lastVal = raw
      if (raw === undefined) return null
      return step.equals !== undefined ? (String(raw) === want ? n : null) : String(raw).includes(want) ? n : null
    },
    { timeoutMs: stepTimeoutMs },
  )
  if (!ok) {
    const wantMsg = step.equals !== undefined ? `equals ${JSON.stringify(want)}` : `contains ${JSON.stringify(want)}`
    const got = !found
      ? 'node not found'
      : lastVal === undefined
        ? `field "${step.field}" not present`
        : `got ${JSON.stringify(lastVal)}`
    throw new Error(`assertField ${sel.describe(step.selector)} ${step.field} ${wantMsg} — ${got}`)
  }
  return {
    detail: `${sel.describe(step.selector)} ${step.field} ${step.equals !== undefined ? '= ' : '⊇ '}${JSON.stringify(want)}`,
  }
}

async function execAssertLog(step, ctx) {
  const { stepTimeoutMs } = ctx
  return logsLib.assertLog(ctx.logs, step.pattern, step.timeout ? step.timeout * 1000 : stepTimeoutMs)
}

async function execExpectNoLog(step, ctx) {
  return logsLib.expectNoLog(ctx.logs, step.pattern)
}

async function execAssertState(step, ctx) {
  const { device, stepTimeoutMs } = ctx
  const probe = makeCrashProbe(ctx)
  const pollUntil = (fn, o) => pollUntilBase(fn, { ...o, signal: ctx.signal, probe })
  if (step.layer === 'node' || step.layer === 'm') return stateSteps.assertNode(step, ctx) // per-node read through the hub (ADR 0048)
  const limitMs = step.timeout ? step.timeout * 1000 : stepTimeoutMs // timeout: applies to every layer
  // Read the app's published state and assert a value at `path`. The agent node (__bt_agent, read via the
  // node-id fast path) publishes named layers (global, scene, focus); `layer` selects one, otherwise path
  // starts at the layer name. Apps without the agent fall back to the legacy __bt_state snapshot.
  // equals/contains compare as strings; deepEquals is structural on the parsed value; exists checks the
  // key is present (value not undefined) and may be false.
  let present = false,
    lastVal,
    lastKeys = /** @type {any} */ (null),
    layerMissing = /** @type {any} */ (null),
    fatal = null
  const mode =
    step.deepEquals !== undefined
      ? 'deepEquals'
      : step.exists !== undefined
        ? 'exists'
        : step.equals !== undefined
          ? 'equals'
          : 'contains'
  const want =
    mode === 'equals'
      ? String(step.equals)
      : mode === 'contains'
        ? String(step.contains)
        : mode === 'deepEquals'
          ? step.deepEquals
          : step.exists
  const test = (v) => {
    if (mode === 'exists') return (v !== undefined) === want
    if (v === undefined) return false
    if (mode === 'deepEquals') return deepEqual(v, want)
    return mode === 'equals' ? String(v) === want : String(v).includes(want)
  }
  const ok = await pollUntil(
    async (rem) => {
      let root
      const t0 = Date.now()
      const readOpts = readWithin(rem)
      try {
        const ag = await appstate.readAgentState(device, readOpts)
        if (ag.present && !ag.error) {
          present = true
          if (step.layer !== undefined) {
            const lk = appstate.resolveKey(ag.layers, step.layer)
            if (lk === undefined) {
              layerMissing = Object.keys(ag.layers)
              return null
            }
            layerMissing = null
            root = ag.layers[lk]
          } else root = ag.layers
        } else {
          const res = appstate.extractAppState(
            (await sg.fetchTree(device, readWithin(Math.max(1, rem - (Date.now() - t0))))).roots,
          )
          if (!res.present || res.state == null) return null
          if (step.layer !== undefined) {
            present = true
            layerMissing = []
            return null
          } // layers need the agent
          present = true
          root = res.state
        }
      } catch (e) {
        if (e && e.code === 'STATE_TOO_LARGE') {
          fatal = e
          return true
        }
        throw e
      }
      const { value: v, keys } = appstate.getPathCI(root, step.path)
      lastVal = v
      lastKeys = keys
      return test(v) ? true : null
    },
    { timeoutMs: limitMs },
  )
  if (fatal) throw fatal
  const redactOn = appstate.redactStateOn(ctx)
  const showVal = appstate.makeShown(redactOn, appstate.stateMasks(ctx.cfg))
  const shown = mode === 'exists' ? JSON.stringify(want) : showVal(step.layer, step.path, want) // exists: the expected boolean is not a secret
  const where = step.layer !== undefined ? `${step.layer}:${step.path}` : step.path
  if (!ok) {
    const wantMsg = `${mode} ${shown}`
    const got = !present
      ? 'no app state published (instrument the app, or mirror it into __bt_state — see BTState_publish)'
      : layerMissing
        ? `layer "${step.layer}" not found${layerMissing.length ? ` (have: ${layerMissing.join(', ')})` : ''}`
        : lastVal === undefined
          ? `path "${step.path}" not found${lastKeys && lastKeys.length ? ` (have: ${lastKeys.join(', ')})` : ''}`
          : `got ${showVal(step.layer, step.path, lastVal)}`
    throw new Error(`assertState ${where} ${wantMsg} — ${got}`)
  }
  const sym = mode === 'equals' ? '= ' : mode === 'contains' ? '⊇ ' : mode === 'deepEquals' ? '≡ ' : 'exists '
  return { detail: `${where} ${sym}${shown}` }
}

// Delegates look the module function up at call time (tests spy on it).
function execNetStep(step, ctx) {
  return netSteps.execStep(step, ctx)
}
function execStateStep(step, ctx) {
  return stateSteps.execStep(step, ctx)
}

const EXEC_HANDLERS = {
  launch: execLaunch,
  requires: execRequires,
  holdKey: execHoldKey,
  press: execPress,
  back: execBack,
  home: execHome,
  screenshot: execScreenshot,
  text: execText,
  wait: execWait,
  assertMedia: execAssertMedia,
  mockHttp: execNetStep,
  waitForRequest: execNetStep,
  assertRequest: execNetStep,
  recordHttp: execNetStep,
  clearHttp: execNetStep,
  waitForAgent: execStateStep,
  setState: execStateStep,
  snapshot: execStateStep,
  restore: execStateStep,
  callFunc: execStateStep,
  runFlow: execRunFlow,
  focus: execFocus,
  pressUntil: execPressUntil,
  assertVisible: execAssertVisible,
  waitFor: execAssertVisible,
  assertGone: execAssertGone,
  assertFocused: execAssertFocused,
  assertText: execAssertText,
  assertField: execAssertField,
  assertLog: execAssertLog,
  expectNoLog: execExpectNoLog,
  assertState: execAssertState,
}

// Execute a single normalized step. Returns { detail } on success; throws Error on failure (message is
// shown to the user). Assertions poll until satisfied or the step timeout elapses.
async function execStep(step, ctx, next) {
  const handler = Object.prototype.hasOwnProperty.call(EXEC_HANDLERS, step.op) ? EXEC_HANDLERS[step.op] : null
  if (!handler) throw new Error(`unsupported step op: ${step.op}`)
  return handler(step, ctx, next)
}

// Save a screenshot honoring --screenshots-mode. `when` is 'step' or 'failure'. `force` (an explicit
// `screenshot:` step the author asked for) captures in every mode except 'off'.
/** @typedef {{ ctx: Record<string, any>, flow: Record<string, any>, index: number, step: Record<string, any>, when: 'step'|'failure', force?: boolean }} MaybeScreenshotOptions */
/** @param {MaybeScreenshotOptions} o */
async function maybeScreenshot({ ctx, flow, index, step, when, force = false }) {
  const mode = ctx.opts.screenshotsMode || 'all'
  if (mode === 'off') return null
  if (!force && mode === 'failure' && when !== 'failure') return null
  if (!ctx.device.hasPassword) return null // warned once in run()
  try {
    const { buffer, ext } = await ctx.device.screenshot()
    const dir = ctx.screenshotsDir
    fs.mkdirSync(dir, { recursive: true })
    const label =
      step.op === 'screenshot' && step.name
        ? step.name.replace(/\.(png|jpg)$/i, '')
        : `${String(index + 1).padStart(2, '0')}-${step.op}`
    // Namespace by run (matrix contentId / device) so parallel or matrix runs don't clobber each other.
    const runTag = ctx.runLabel ? `-${String(ctx.runLabel).replace(/[^\w.-]+/g, '_')}` : ''
    const file = path.join(dir, `${flow.name}${runTag}-${label}.${ext}`)
    fs.writeFileSync(file, buffer)
    return file
  } catch (e) {
    return { error: e.message }
  }
}

// A failed step with log capture on: write the failure bundle (screenshot, tree, last N log lines, the error).
// A console crash (Brightscript Debugger> prompt) also gets a Home press so the next unit starts from Home.
/** @typedef {{ ctx: Record<string, any>, flow: Record<string, any>, step: Record<string, any>, err: CodedError, shot: *, write: (...a: any[]) => void, c: Record<string, any>, netRefused?: string|null }} FailureBundleOptions */
/** @param {FailureBundleOptions} o */
async function failureBundle({ ctx, flow, step, err, shot, write, c, netRefused = null }) {
  const crashed = ctx.logs.crash()
  if (crashed) {
    try {
      await ctx.device.keypress('Home')
      await sleep(300)
      write('    ' + c.grey('sent Home to leave the debugger') + '\n')
    } catch (e) {
      write('    ' + c.yellow(`Home recovery failed: ${e.message}`) + '\n')
    }
  }
  const runTag = ctx.runLabel ? `-${String(ctx.runLabel).replace(/[^\w.-]+/g, '_')}` : ''
  try {
    const dir = await logsLib.writeFailureBundle(path.join(ctx.screenshotsDir, `${flow.name}${runTag}-failure`), {
      flow: flow.name,
      step,
      error: crashed
        ? Object.assign(
            new Error(`${err.message} (app crashed: ${crashed.summary})`),
            err.code ? { code: err.code } : {},
          )
        : err,
      logs: ctx.logs,
      shot,
      device: crashed ? null : ctx.device,
      netRefused: /** @type {any} */ (netRefused),
      cfg: ctx.cfg,
    })
    write('    ' + c.grey('bundle: ' + path.relative(ctx.cfg.rootDir, dir)) + '\n')
  } catch (e) {
    write('    ' + c.yellow(`bundle failed: ${e.message}`) + '\n')
  }
  if (crashed) ctx.logs.clearCrash()
}

// Run one flow file; emit a grouped ✓/✗ view through `write` (stdout live for one device, or a per-device
// buffer under parallelism). Returns { passed, failed, total }.
async function runFlow(flow, ctx, c, write) {
  const tag = ctx.runLabel ? c.grey(` [${ctx.runLabel}]`) : ''
  write('\n' + c.bold(flow.name) + tag + '  ' + c.grey(path.relative(ctx.cfg.rootDir, flow.file)) + '\n')
  let passed = 0,
    failed = 0,
    skipped = null,
    failure = /** @type {any} */ (null)
  let stepMs = 0,
    stepCount = 0 // wall-clock time spent in step execution (Date.now), for the timing summary
  const frames = [] // captured screenshot paths, in order — assembled into a video if --video is set
  const collect = (shot) => {
    if (shot && typeof shot === 'string') frames.push(shot)
    return shot
  }
  const logs = ctx.logs || null
  if (logs) logs.beginFlow()
  for (let i = 0; i < flow.steps.length; i++) {
    const step = flow.steps[i]
    const label = `${step.op}${step.op === 'screenshot' ? ` ${step.name}` : ''}`
    const t0 = Date.now()
    let timeLine = /** @type {any} */ (null) // taken once, right after the step ran (before screenshots and log checks)
    const stepTime = () => {
      if (timeLine === null) {
        const ms = Date.now() - t0
        stepMs += ms
        stepCount++
        timeLine = '      ' + c.dim(`step time: ${ms} ms`) + '\n'
      }
      return timeLine
    }
    try {
      if (logs && step.op === 'launch') logs.markLaunch()
      const { detail } = await execStep(step, ctx, flow.steps[i + 1])
      stepTime()
      if (logs && logs.crash()) throw crashedError(ctx, logs.crash())
      // Explicit `screenshot:` step captures regardless of mode (unless off); other steps follow the
      // per-mode filmstrip (all → every step; failure → none here).
      collect(await maybeScreenshot({ ctx, flow, index: i, step, when: 'step', force: step.op === 'screenshot' }))
      passed++
      write('  ' + c.green('✓') + ' ' + c.dim(label) + (detail ? c.dim(` — ${detail}`) : '') + '\n' + stepTime())
    } catch (e) {
      if (e && e.code === 'REQUIRES_UNMET') {
        skipped = e.message
        write(
          '  ' + c.yellow('○ ' + label) + c.grey(`  (line ${step.line})`) + c.yellow(` skipped: ${e.message}`) + '\n',
        )
        break // the rest of the flow is skipped, not failed
      }
      failed++
      e = withPortHint(e, ctx.cfg, ctx.bakedHubPort)
      failure = {
        step: `${i + 1} (${label})`,
        code: e && typeof e.code === 'string' ? e.code : null,
        message: e && e.message,
      }
      write('  ' + c.red('✗ ' + label) + c.grey(`  (line ${step.line})`) + '\n' + stepTime())
      const crashed = logs && logs.crash()
      const stCode = e && typeof e.code === 'string' && /^STATE_/.test(e.code) ? `${e.code}: ` : ''
      write(
        '    ' +
          c.yellow(
            stCode +
              (crashed && !/app crashed/.test(e.message)
                ? `${e.message} (app crashed: ${crashed.summary})`
                : e.message),
          ) +
          '\n',
      )
      const shot = collect(await maybeScreenshot({ ctx, flow, index: i, step, when: 'failure' }))
      if (shot && typeof shot === 'string')
        write('    ' + c.grey('screenshot: ' + path.relative(ctx.cfg.rootDir, shot)) + '\n')
      const refusedMsg = netSteps.refusedLine(ctx.net)
      if (refusedMsg) write('    ' + c.yellow(refusedMsg) + '\n')
      if (logs) await failureBundle({ ctx, flow, step, err: e, shot, write, c, netRefused: refusedMsg })
      break // a flow stops at its first failing step (fail-fast within a flow)
    }
  }
  if (logs && (logs.connected || logs.all().length)) {
    const runTag = ctx.runLabel ? `-${String(ctx.runLabel).replace(/[^\w.-]+/g, '_')}` : ''
    try {
      logs.writeArtifact(path.join(ctx.screenshotsDir, `${flow.name}${runTag}.log`))
    } catch (e) {
      /* best-effort */
    }
  }
  if (ctx.opts.video && frames.length) {
    const runTag = ctx.runLabel ? `-${String(ctx.runLabel).replace(/[^\w.-]+/g, '_')}` : ''
    const ext = ctx.opts.video === 'gif' ? 'gif' : 'mp4'
    const out = path.join(ctx.screenshotsDir, `${flow.name}${runTag}.${ext}`)
    // Assembled after the device lease is released (see runHost), not while the device is held.
    if (ctx.videoJobs) ctx.videoJobs.push({ frames, out })
  }
  return { passed, failed, total: flow.steps.length, skipped, failure, stepMs, stepCount }
}

// ---- run planning (pure) -----------------------------------------------------------------------

// Parse a --host value (or ROKU_HOST) into de-duped hosts plus a per-host dev password. Each entry may
// carry an inline password as `ip:pw` (IPv4 hosts have no colon of their own); a bare `ip` falls back to
// --password / ROKU_PASSWORD. Enables screenshots/video across devices with different dev passwords.
// Returns { hosts: string[], passwords: Map<host, password|null> }.
// With neither --host nor process ROKU_HOST, the host comes from the shared chain (project .env in
// opts.cwd, then the cached device) like doctor/device/Studio/MCP; the caller applies the ambiguity rule.
function parseTargets(opts) {
  let raw = opts.host || process.env.ROKU_HOST || ''
  let fallback = opts.password || process.env.ROKU_PASSWORD || null
  if (!raw) {
    const r = resolveDevice({ cwd: opts.cwd })
    raw = r.host || ''
    fallback = opts.password || r.password || null
  }
  const hosts = []
  const passwords = new Map()
  for (const entry of String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const ci = entry.indexOf(':')
    const host = ci >= 0 ? entry.slice(0, ci).trim() : entry
    const pw = ci >= 0 ? entry.slice(ci + 1) : null
    if (!host) continue
    if (!passwords.has(host)) hosts.push(host)
    passwords.set(host, pw || passwords.get(host) || fallback)
  }
  return { hosts, passwords }
}

// De-duped list of device hosts (without any inline password). Kept for callers/tests that only need hosts.
function parseHosts(opts) {
  return parseTargets(opts).hosts
}

// Build the run plan: expand flows over the deep-link matrix (one unit per contentId, else one unit per
// flow), then round-robin the units across devices. Returns { units, byHost:Map<host, unit[]> } where a
// unit is { file, params, label }.
function buildPlan({ files, hosts, contentIds, mediaType }) {
  const units = []
  for (const file of files) {
    if (contentIds && contentIds.length) {
      for (const cid of contentIds) {
        units.push({ file, params: { contentId: cid, ...(mediaType ? { mediaType } : {}) }, label: cid })
      }
    } else {
      units.push({ file, params: null, label: null })
    }
  }
  const byHost = new Map(hosts.map((h) => [h, []]))
  units.forEach((u, i) => byHost.get(hosts[i % hosts.length]).push(u))
  return { units, byHost }
}

// JUnit identity of a plan unit: the suite is the flow file (path relative to the project root, forward slashes); a matrix unit adds its contentId.
function recordId(unit, cfg) {
  const suite = path
    .relative((cfg && cfg.rootDir) || process.cwd(), unit.file)
    .split(path.sep)
    .join('/')
  return { suite, name: unit.label ? `${path.basename(unit.file)} [${unit.label}]` : path.basename(unit.file) }
}

// Stable id of a plan unit for the run's focus facts: the flow file plus the matrix contentId, when any.
function unitKey(unit, cfg) {
  const id = recordId(unit, cfg)
  return `${id.suite}\n${id.name}`
}

// Run all of one device's units sequentially, emitting through `write`. Returns per-device stats.
// The device lease is held around all of this host's units (Home hygiene right after acquiring). Each host
// is an independent FIFO waiter, so sharded runs never hold one lease while waiting for another.
/** @typedef {{ host: string, password: string, units: Record<string, any>[], cfg: Record<string, any>, opts: Record<string, any>, c: Record<string, any>, write: (...a: any[]) => void, multi: boolean, deps?: Record<string, any> }} RunHostOptions */
/** @param {RunHostOptions} o */
async function runHost({ host, password, units, cfg, opts, c, write, multi, deps = {} }) {
  /** @type {Record<string, any>} */
  const stats = {
    host,
    stepPass: 0,
    stepFail: 0,
    stepMs: 0,
    stepCount: 0,
    unitsFailed: 0,
    unitsSkipped: 0,
    skippedItems: [],
    unitsTotal: units.length,
    aborted: false,
    records: [],
  }
  const fail = (unit, message, code) => stats.records.push({ ...recordId(unit, cfg), status: 'failed', code, message })
  const ecpPort = resolveEcpPort(opts.ecpPort)
  // Preflight, before the lease and its Home hygiene press: a read-only device-info GET. A Limited or
  // developer-disabled device fails here with the exact fix, before any launch or keypress.
  let bad
  try {
    bad = await doctor.preflight((deps.createDevice || createDevice)({ host, password, ecpPort }))
  } catch (e) {
    if (!e || e.code !== 'DEVICE_UNREACHABLE') throw e
    // Unreachable: fail this host only (other hosts keep running), with the reachable fix text.
    write(c.red(`\n[${host}] preflight failed: device not reachable.`) + '\n')
    write(c.yellow(`  reachable: ${e.fix}`) + '\n')
    for (const u of units) fail(u, 'preflight failed: device not reachable', 'DEVICE_UNREACHABLE')
    stats.unitsFailed = units.length
    return stats
  }
  if (bad) {
    write(c.red(`\n[${host}] preflight failed: this device cannot run e2e flows.`) + '\n')
    for (const k of bad) write(c.yellow(`  ${k.id}: ${k.fix}`) + '\n')
    for (const u of units) fail(u, `preflight failed: ${bad.map((k) => k.id).join(', ')}`, 'PREFLIGHT_FAILED')
    stats.unitsFailed = units.length
    return stats
  }
  const got = await (deps.acquireForLane || acquireForLane)({ cfg, opts, host, ecpPort, password, hygiene: true })
  if (got.code != null) {
    for (const u of units) fail(u, `device lease not acquired (exit ${got.code})`, 'LEASE_UNAVAILABLE')
    stats.unitsFailed = units.length
    stats.leaseCode = got.code
    return stats
  }
  let hub = /** @type {any} */ (null)
  let netSession = /** @type {any} */ (null)
  let hostExit = /** @type {any} */ (null)
  const videoJobs = []
  // Hub events file: next to the run's other artifacts, created only once a hub of this run has started.
  const artifactBase = opts.screenshots
    ? path.resolve(opts.screenshots)
    : path.resolve(cfg.stagingDir, 'e2e', 'screenshots')
  const hubEvents = require('./hub-events').createHubEvents({
    dir: multi ? path.join(artifactBase, host.replace(/[^\w.-]+/g, '_')) : artifactBase,
  })
  try {
    netSession = netSteps.planSession(units, cfg, loadFlow, (k, d) => hubEvents.net(k, d)) // NET-N-T9: the proxy the hub mounts, when a flow uses net steps
    // NET-N-T8: the LAN hub lives only inside this host's lease window (no second lease). Opt-in: `net` in the
    // config or `opts.lanHub`. A bypassed lease (got.lease null) gets no hub. A failure to start is reported, not fatal.
    const wantsState = stateSteps.planSession(units, loadFlow) // STA-S-T7: state steps also need the hub
    // Under `net capture -- <command>` the outer capture owns its hub port (BRIGHTTEST_NET_CAPTURE holds that port): when
    // this run would use the same port it starts no hub, and flows that need one (net or state steps) fail up front
    // instead of at their own step. A marker naming another port leaves this run alone; a marker that is not a port
    // number (or is '1', set by hand) matches any port.
    const failedBefore = stats.unitsFailed
    let runnable = units
    const marker = String((deps.env || process.env).BRIGHTTEST_NET_CAPTURE || '')
    let underCapture = false
    if (marker) {
      let usedPort = 8790
      try {
        usedPort = require('../instrument/hub').hubAddress(cfg).port
      } catch {
        /* keep the default */
      }
      underCapture = !/^\d+$/.test(marker) || marker === '1' || Number(marker) === usedPort
    }
    if (underCapture && (netSession || wantsState)) {
      const why =
        'net and state steps need the instrument hub, which the outer `net capture` owns; run this flow without `net capture` (the capture log already records the traffic)'
      runnable = []
      for (const u of units) {
        let needs = false
        try {
          const f = loadFlow(u.file)
          needs = netSteps.usesNet(f) || stateSteps.usesState(f)
        } catch {
          /* reported when the unit runs */
        }
        if (needs) {
          fail(u, why, 'HUB_OWNED_BY_CAPTURE')
          stats.unitsFailed++
          write('\n' + c.red('✗ ' + path.basename(u.file)) + '\n    ' + c.yellow(why) + '\n')
        } else runnable.push(u)
      }
    }
    if (underCapture && got.lease && !(netSession || wantsState) && (opts.lanHub || (cfg && cfg.net))) {
      write(c.dim(`[${host}] hub left to the outer net capture`) + '\n')
    }
    if (!underCapture && got.lease && (opts.lanHub || (cfg && cfg.net) || netSession || wantsState)) {
      try {
        const hubPort = require('../instrument/hub').hubAddress(cfg).port // instrument.hub.port, default 8790; never port 0
        hub = await (deps.startLanHub || require('../instrument/hub').startLanHub)({
          deviceHost: host,
          lease: got.lease,
          tokens: [require('crypto').randomBytes(16).toString('hex')],
          port: hubPort,
          log: (s) => {
            hubEvents.log(s)
            write(c.yellow(s) + '\n')
          },
          ...(netSession ? { netProxy: netSession.proxy } : {}),
        })
        hubEvents.open(hub)
      } catch (e) {
        const inUse = e && e.code === 'EADDRINUSE'
        write(
          c.yellow(
            `[${host}] instrument hub not started: ${inUse ? `port ${e.port || (cfg && cfg.instrument && cfg.instrument.hub && cfg.instrument.hub.port) || 8790} is already in use; free it or set instrument.hub.port in brighttest.json (and rebuild with the same value)` : e.message}`,
          ) + '\n',
        )
      }
    }
    // A re-entrant lease (a session lock, or `device with -- brighttest e2e run`, whose parent already pressed Home)
    // makes acquireForLane skip its Home hygiene. A resident app ignores a plain launch and would never say hello
    // to this run's fresh hub: press Home here. The repeat under `device with` is harmless and intended (the
    // wrapped script may have launched the app in between).
    if (hub && got.lease && got.lease.reentrant) {
      let wantHome = !opts.noHygiene
      try {
        wantHome =
          wantHome &&
          require('../device-lease').resolveSettings({ cfg, env: process.env, flags: { noHygiene: opts.noHygiene } })
            .hygiene === 'home'
      } catch {
        /* keep the default */
      }
      if (wantHome) {
        const err = await (deps.homeHygiene || require('../device-command').homeHygiene)({ host, password, ecpPort })
        if (err) write(c.yellow(`[${host}] warning: Home hygiene failed (${err.message}); continuing`) + '\n')
      }
    }
    const out = await runHostUnits({
      stats,
      host,
      password,
      units: runnable,
      cfg,
      opts,
      c,
      write,
      multi,
      deps: { ...deps, hub, netSession, videoJobs },
    })
    hostExit = stats.unitsFailed > failedBefore ? 1 : 0 // set only when the host's units ran to the end
    return out
  } finally {
    if (netSession) netSession.close()
    if (hub) {
      try {
        await hub.stop()
      } catch {
        /* best-effort */
      }
    }
    hubEvents.close()
    if (got.lease) got.lease.release(undefined, hostExit == null ? undefined : { exitCode: hostExit })
    await assembleVideos({ jobs: videoJobs, deps, cfg, c, write }) // after the release: the device is free while ffmpeg runs
  }
}

/** @typedef {{ jobs: Record<string, any>[], deps: Record<string, any>, cfg: Record<string, any>, c: Record<string, any>, write: (...a: any[]) => void }} AssembleVideosOptions */
/** @param {AssembleVideosOptions} o */
async function assembleVideos({ jobs, deps, cfg, c, write }) {
  const assemble = deps.assembleVideo || require('./video').assembleVideoAsync
  for (const { frames, out } of jobs) {
    let res
    try {
      res = await assemble(frames, out)
    } catch (e) {
      res = { ok: false, reason: e.message }
    }
    write(
      res.ok
        ? '  ' + c.dim(`🎞  video: ${path.relative(cfg.rootDir, out)} (${frames.length} frames)`) + '\n'
        : '  ' + c.yellow(`video skipped: ${res.reason}`) + '\n',
    )
  }
}

/** @typedef {{ stats: Record<string, any>, host: string, password: string, units: Record<string, any>[], cfg: Record<string, any>, opts: Record<string, any>, c: Record<string, any>, write: (...a: any[]) => void, multi: boolean, deps: Record<string, any> }} RunHostUnitsOptions */
/** @param {RunHostUnitsOptions} o */
async function runHostUnits({ stats, host, password, units, cfg, opts, c, write, multi, deps }) {
  const device = (deps.createDevice || createDevice)({ host, password, ecpPort: resolveEcpPort(opts.ecpPort) })
  let info
  try {
    info = await device.deviceInfo()
  } catch (e) {
    write(c.red(`\n[${host}] ${e.message}`) + '\n')
    for (const u of units)
      stats.records.push({ ...recordId(u, cfg), status: 'failed', code: e.code || null, message: e.message })
    stats.unitsFailed = units.length
    return stats
  }
  write(c.dim(`device: ${info.model || '?'} · fw ${info.firmware || '?'} · ${host}`) + '\n')
  if (!info.developerEnabled) write(c.yellow(`  warning: developer mode is not enabled on ${host}.`) + '\n')

  // One 8085 reader per device run, inside the lease. If it cannot connect (port busy, closed), the run goes on
  // without log capture; assertLog/expectNoLog then fail with the reason.
  const logPort = Number(opts.logPort || process.env.ROKU_LOG_PORT) || 0
  let logs = /** @type {any} */ (null),
    logsOpened = false
  try {
    return await runUnits()
  } finally {
    if (logs) logs.close()
  }

  async function runUnits() {
    const baseDir = opts.screenshots
      ? path.resolve(opts.screenshots)
      : path.resolve(cfg.stagingDir, 'e2e', 'screenshots')
    for (const unit of units) {
      let flow
      try {
        flow = loadFlow(unit.file)
      } catch (e) {
        stats.unitsFailed++
        stats.records.push({
          ...recordId(unit, cfg),
          status: 'failed',
          code: e && e.code ? e.code : null,
          message: e.message,
        })
        write(
          '\n' +
            c.red('✗ ' + path.basename(unit.file)) +
            (unit.label ? c.grey(` [${unit.label}]`) : '') +
            '\n    ' +
            c.yellow(e instanceof FlowError ? e.message : String(e.message)) +
            '\n',
        )
        continue
      }
      if (flow.requires) {
        // flow-level requirement: skip before the net hub, the log reader or any key press
        const why = checkRequires(flow.requires, info)
        if (why) {
          stats.unitsSkipped++
          stats.skippedItems.push(`${flow.name}${unit.label ? ` [${unit.label}]` : ''}: ${why}`)
          stats.records.push({ ...recordId(unit, cfg), status: 'skipped', message: why })
          write(
            '\n' +
              c.yellow('○ ' + flow.name) +
              (unit.label ? c.grey(` [${unit.label}]`) : '') +
              c.yellow(` skipped: ${why}`) +
              '\n',
          )
          continue
        }
      }
      // Resolve the unit's screen maps before any device call for it; a map that fails validation stops the unit.
      let screenLib = deps.screenLib
      let resolved
      try {
        screenLib = screenLib || (deps.screenLib = loadScreenLibrary(cfg, opts))
        resolved = resolveScreens(flow.config.screens, screenLib, flow.file)
      } catch (e) {
        if (!(e instanceof ConfigError)) throw e
        resolved = { maps: [], findings: [{ file: 'brighttest.json', pointer: '', message: e.message }] }
      }
      if (!resolved.findings.length) {
        const rel = flow.file
          ? path.relative((screenLib && screenLib.root) || process.cwd(), path.resolve(flow.file))
          : 'flow'
        resolved.findings = focusScreenFindings(flow, resolved.maps, rel.split(path.sep).join('/'))
      }
      if (resolved.findings.length) {
        const message = 'screen maps: ' + resolved.findings.map((x) => screenFindingText(x)).join('; ')
        stats.unitsFailed++
        stats.records.push({ ...recordId(unit, cfg), status: 'failed', message })
        write(
          '\n' +
            c.red('✗ ' + path.basename(unit.file)) +
            (unit.label ? c.grey(` [${unit.label}]`) : '') +
            '\n' +
            resolved.findings.map((f) => '    ' + c.yellow(screenFindingText(f)) + '\n').join(''),
        )
        continue
      }
      const factsApp = opts.app || flow.appId || 'dev'
      const ctx = makeCtx({
        device,
        cfg,
        opts,
        flow,
        deviceInfo: info,
        routeFacts: deps.routeFacts ? deps.routeFacts.partition(host, String(factsApp)) : null,
        unitId: unitKey(unit, cfg),
        screens: resolved.maps,
        screenLib,
        trace: deps.trace || null,
      })
      const begun = netSteps.beginFlow(flow, deps.netSession, deps.hub, cfg) // before the device is touched
      if (begun.error) {
        stats.unitsFailed++
        stats.records.push({ ...recordId(unit, cfg), status: 'failed', message: begun.error })
        write('\n' + c.red('✗ ' + path.basename(unit.file)) + '\n    ' + c.yellow(begun.error) + '\n')
        continue
      }
      ctx.net = begun.net
      const beganState = stateSteps.beginFlow({ flow, hub: deps.hub, cfg, label: unit.label })
      if (beganState.error) {
        stats.unitsFailed++
        stats.records.push({ ...recordId(unit, cfg), status: 'failed', message: beganState.error })
        write('\n' + c.red('✗ ' + path.basename(unit.file)) + '\n    ' + c.yellow(beganState.error) + '\n')
        netSteps.endFlow(ctx.net, write)
        continue
      }
      ctx.state = beganState.state
      if (!logsOpened && opts.logs !== false) {
        // opened on the first loadable flow, so a bad flow set never touches 8085
        logsOpened = true
        logs = (deps.createLogs || logsLib.createLogs)(host, logPort ? { port: logPort } : {})
        await logs.connect()
      }
      ctx.logs = logs
      ctx.videoJobs = deps.videoJobs
      ctx.launchParams = unit.params
      ctx.runLabel = unit.label
      ctx.screenshotsDir = multi ? path.join(baseDir, host.replace(/[^\w.-]+/g, '_')) : baseDir
      try {
        const res = await runFlow(flow, ctx, c, write)
        stats.stepPass += res.passed
        stats.stepFail += res.failed
        stats.stepMs += res.stepMs || 0
        stats.stepCount += res.stepCount || 0
        if (res.skipped) stats.skippedItems.push(`${flow.name}${unit.label ? ` [${unit.label}]` : ''}: ${res.skipped}`)
        stats.records.push(
          res.failed
            ? { ...recordId(unit, cfg), status: 'failed', .../** @type {any} */ (res.failure) }
            : res.skipped
              ? { ...recordId(unit, cfg), status: 'skipped', message: res.skipped }
              : { ...recordId(unit, cfg), status: 'passed' },
        )
        if (res.failed) stats.unitsFailed++
        else if (res.skipped && res.passed === 0) stats.unitsSkipped++ // a flow that ran steps first counts as run
      } catch (e) {
        // Device-level error (Limited mode, unreachable mid-run): abort this device, keep the others.
        write('\n' + c.red(`[${host}] ${e.message}`) + '\n')
        stats.unitsFailed++
        stats.stepFail++
        stats.records.push({ ...recordId(unit, cfg), status: 'failed', code: e.code || null, message: e.message })
        if (e.code === 'LIMITED_MODE') {
          stats.aborted = true
          return stats
        }
      } finally {
        netSteps.endFlow(ctx.net, write)
        stateSteps.endFlow(ctx.state)
      }
    }
    return stats
  }
}

// Reset every host (in parallel, one lease window each), N = DEAD_AFTER consecutive failed attempts marks a host
// dead. Prints one summary line per dead host. Returns { live } or { code } when a lease cannot be had.
async function resetHosts({ hosts, passwords, cfg, opts, c, deps }) {
  const reset = deps.resetAndProbe || resetLib.resetAndProbe
  const ecpPort = resolveEcpPort(opts.ecpPort)
  const outs = await Promise.all(
    hosts.map(async (host) => {
      try {
        const password = passwords.get(host)
        const got = await (deps.acquireForLane || acquireForLane)({
          cfg,
          opts,
          host,
          ecpPort,
          password,
          hygiene: false,
          purpose: 'e2e --reset-device',
        })
        if (got.code != null) return { host, code: got.code }
        try {
          if (!password) return { host, dead: true, reason: 'no dev password (the installer Delete needs one)' }
          const r = await reset({
            host,
            password,
            ecpPort,
            installerPort: deps.installerPort,
            appId: opts.app || 'dev',
            createDevice: deps.createDevice,
          })
          return { host, dead: !r.ok, reason: r.reason, attempts: r.attempts }
        } finally {
          if (got.lease) got.lease.release()
        }
      } catch (e) {
        return { host, dead: true, reason: (e && e.message) || String(e) }
      }
    }),
  )
  const code = outs.map((o) => o.code).find((x) => x != null)
  if (code != null) return { code }
  for (const o of outs.filter((x) => x.dead)) {
    process.stdout.write(
      c.red(`  device ${o.host} marked dead after ${o.attempts || resetLib.DEAD_AFTER} reset attempt(s): ${o.reason}`) +
        '\n',
    )
  }
  return { live: outs.filter((o) => !o.dead).map((o) => o.host) }
}

// ---- lane entry points -------------------------------------------------------------------------

// --save-learned: turn the focus moves of the run into draft screen maps, through the same folder and never-replace
// rule `screens learn` uses. Paths are shown relative to the project.
function writeLearnedDrafts(trace, cfg, cwd, c, library) {
  const root = path.resolve(cwd || process.cwd())
  const dir = path.resolve(root, require('./screens-cli').outputDir(cfg, root))
  const rel = (f) => path.relative(root, f).split(path.sep).join('/')
  const { drafts } = routeDraft.buildDraft(trace)
  // A name the loaded library already uses would be a duplicate-name error on the next run: refuse it.
  const taken = new Set((library ? library.library.maps : []).map((m) => m.name))
  for (const d of drafts) if (library && hasInvalidMapFile(library.findings, d.name)) taken.add(d.name)
  const out = routeDraft.writeDrafts(drafts, dir, taken)
  const bits = [`${out.written.length} written`, `${out.refused.length} refused`]
  if (out.invalid.length) bits.push(`${out.invalid.length} invalid`)
  process.stdout.write(`  save-learned: ${bits.join(', ')} · drafts only, review before use\n`)
  for (const f of out.written) process.stdout.write(c.dim(`    wrote ${rel(f)}`) + '\n')
  for (const f of out.refused) {
    const why = out.reasons.get(f) ? `${out.reasons.get(f)}, not written` : 'already exists, never overwritten'
    process.stdout.write(c.yellow(`    refused ${rel(f)}: ${why}`) + '\n')
  }
  for (const f of out.invalid) process.stdout.write(c.yellow(`    not written ${rel(f)}: the draft is invalid`) + '\n')
}

async function run(cfg, opts, deps = {}) {
  const color = !!process.stdout.isTTY
  const c = palette(color)
  const tOpts = { ...opts, cwd: opts.cwd || (cfg && cfg.rootDir) }
  const ambiguous = require('../device-command').ambiguousHostMessage({ host: opts.host, cwd: tOpts.cwd })
  if (ambiguous) {
    process.stderr.write(c.red(`[brighttest e2e] ${ambiguous}`) + '\n')
    return 2
  }
  const { hosts, passwords } = parseTargets(tOpts)
  if (!hosts.length) {
    process.stderr.write(
      c.red(
        '[brighttest e2e] a device is required: --host <ip[:pw][,ip[:pw]…]>, ROKU_HOST (environment or project .env), or one cached device (brighttest devices). Dev password enables screenshots.',
      ) + '\n',
    )
    return 2
  }
  try {
    resolveEcpPort(opts.ecpPort)
  } catch (e) {
    process.stderr.write(c.red(`[brighttest e2e] ${e.message}`) + '\n')
    return 2
  }

  // inspect/record are inherently single-device — use the first host.
  if (opts.e2eAction === 'inspect' || opts.e2eAction === 'record') {
    // A command lease for the whole call (no Home hygiene: inspect/record work on what is on screen).
    const ecpPort = resolveEcpPort(opts.ecpPort)
    const got = await (deps.acquireForLane || acquireForLane)({
      cfg,
      opts,
      host: hosts[0],
      ecpPort,
      password: passwords.get(hosts[0]),
      hygiene: false,
    })
    if (got.code != null) return got.code
    try {
      return await inspectOrRecord({ host: hosts[0], password: passwords.get(hosts[0]), cfg, opts, c, deps })
    } finally {
      if (got.lease) got.lease.release()
    }
  }

  // --video is assembled from the per-step screenshots, so it needs capture on.
  if (opts.video && (opts.screenshotsMode || 'all') === 'off') {
    opts.screenshotsMode = 'all'
    process.stdout.write(c.dim('  note: --video needs screenshots; enabling --screenshots-mode all.') + '\n')
  }
  const mode = opts.screenshotsMode || 'all'
  const noPw = hosts.filter((h) => !passwords.get(h))
  if (mode !== 'off' && noPw.length) {
    const what = opts.video ? 'screenshots + video' : 'screenshots'
    process.stdout.write(
      c.yellow(`  note: no dev password for ${noPw.join(', ')} (use --host ip:pw); ${what} disabled there.`) + '\n',
    )
  }

  let files
  try {
    files = collectFlowFiles(opts.flows || [])
  } catch (e) {
    process.stderr.write(c.red(`[brighttest e2e] ${e.message}`) + '\n')
    return 2
  }
  if (!files.length) {
    process.stderr.write(c.red('[brighttest e2e] no flow files given (pass files or a directory of *.e2e.yaml)') + '\n')
    return 2
  }

  // Parse every flow before any device call (preflight, lease, Home press): when none of them parses because of a
  // DSL validation error (an unknown key name, a bad requires: or holdKey), report each and stop with the device
  // untouched. Other parse errors keep the per-flow report inside the run.
  const unparsable = []
  for (const f of files) {
    try {
      loadFlow(f)
    } catch (e) {
      unparsable.push({
        file: f,
        message: e instanceof FlowError ? e.message : String(e.message),
        validation: !!(e && e.validation),
      })
    }
  }
  if (unparsable.length === files.length && unparsable.every((u) => u.validation)) {
    for (const u of unparsable)
      process.stdout.write('\n' + c.red('✗ ' + path.basename(u.file)) + '\n    ' + c.yellow(u.message) + '\n')
    process.stdout.write(
      `\n  brighttest (e2e): ${unparsable.length} flow(s) failed to parse; no device was contacted.\n`,
    )
    if (opts.junit)
      writeJunitReport(
        opts.junit,
        unparsable.map((u) => ({ ...recordId({ file: u.file }, cfg), status: 'failed', message: u.message })),
        c,
      )
    return 1
  }

  // Screen map references are resolved before any device call. A bad `e2e.screens` stops the run (exit 2). A flow
  // whose maps cannot be resolved (unknown name, missing path, a library file that fails validation, a path outside the
  // project) is stopped and left out of the plan; the other flows still run, and when none is left no device is used.
  let screenLib
  try {
    screenLib = loadScreenLibrary(cfg, tOpts)
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    process.stderr.write(c.red(`[brighttest e2e] ${e.message}`) + '\n')
    return 2
  }
  const screenStopped = []
  const runnable = []
  for (const f of files) {
    let flow
    try {
      flow = loadFlow(f)
    } catch {
      runnable.push(f) // reported by the run, per flow
      continue
    }
    const found = resolveScreens(flow.config.screens, screenLib, f).findings
    if (!found.length) {
      runnable.push(f)
      continue
    }
    const rel = path.relative(screenLib.root, path.resolve(f)).split(path.sep).join('/')
    process.stderr.write(
      c.red(`[brighttest e2e] ${rel}: screen maps cannot be resolved`) +
        '\n' +
        found.map((x) => '    ' + screenFindingText(x) + '\n').join(''),
    )
    screenStopped.push({
      ...recordId({ file: f }, cfg),
      status: 'failed',
      message: 'screen maps: ' + found.map((x) => screenFindingText(x)).join('; '),
    })
  }
  if (screenStopped.length) {
    if (!runnable.length) {
      process.stdout.write(
        `\n  brighttest (e2e): ${screenStopped.length} flow(s) have screen maps that cannot be resolved; no device was contacted.\n`,
      )
      if (opts.junit) writeJunitReport(opts.junit, screenStopped, c)
      return 2
    }
    files = runnable
  }

  // `unmatched: passthrough` with an empty allow-list refuses every request (403): fail before the device is touched.
  const netBad = netSteps.preflight(files, cfg, loadFlow)
  if (netBad.length) {
    for (const u of netBad)
      process.stdout.write('\n' + c.red('✗ ' + path.basename(u.file)) + '\n    ' + c.yellow(u.message) + '\n')
    process.stdout.write(
      `\n  brighttest (e2e): ${netBad.length} flow(s) have an invalid net config; no device was contacted.\n`,
    )
    if (opts.junit)
      writeJunitReport(
        opts.junit,
        netBad.map((u) => ({ ...recordId({ file: u.file }, cfg), status: 'failed', message: u.message })),
        c,
      )
    return 1
  }

  // --reset-device: per host, in its own lease window, reset and check it can leave Home. Dead hosts are dropped
  // before planning, so their share of the flows goes to the healthy hosts.
  let liveHosts = /** @type {any[]} */ (hosts)
  if (opts.resetDevice) {
    const r = await resetHosts({ hosts, passwords, cfg, opts, c, deps })
    if (r.code != null) return r.code
    liveHosts = /** @type {any[]} */ (r.live)
    if (!liveHosts.length) {
      process.stdout.write(c.red('  brighttest (e2e): every device is dead; no flows ran.') + '\n')
      return 1
    }
  }
  const plan = buildPlan({ files, hosts: liveHosts, contentIds: opts.contentIds, mediaType: opts.mediaType })
  const multi = liveHosts.length > 1
  if (multi || (opts.contentIds && opts.contentIds.length)) {
    const matrixNote =
      opts.contentIds && opts.contentIds.length ? ` · matrix ${opts.contentIds.length} contentId(s)` : ''
    process.stdout.write(
      c.dim(`plan: ${plan.units.length} run(s) across ${liveHosts.length} device(s)${matrixNote}`) + '\n',
    )
  }

  // One device per host, hosts in parallel. A single device streams live; multiple buffer per device and
  // flush in host order so the output stays readable.
  const runDeps = {
    ...deps,
    routeFacts: deps.routeFacts || new RouteFacts(),
    screenLib,
    trace: opts.saveLearned ? routeDraft.createTrace() : null,
  } // one store per run; partitions split hosts
  const tasks = liveHosts.map((host) => {
    const buf = []
    const write = multi ? (s) => buf.push(s) : (s) => process.stdout.write(s)
    const t0 = Date.now()
    const units = plan.byHost.get(host)
    // One host that throws becomes that host's failed result; the other hosts and the summary/JUnit are unaffected.
    return runHost({ host, password: passwords.get(host), units, cfg, opts, c, write, multi, deps: runDeps })
      .catch((e) => {
        const reason = (e && e.message) || String(e)
        write(c.red(`\n[${host}] host run failed: ${reason}`) + '\n')
        return /** @type {Record<string, any>} */ ({
          host,
          failed: true,
          reason,
          stepPass: 0,
          stepFail: 0,
          stepMs: 0,
          stepCount: 0,
          unitsFailed: units.length,
          unitsSkipped: 0,
          skippedItems: [],
          unitsTotal: units.length,
          aborted: true,
          records: units.map((u) => ({
            ...recordId(u, cfg),
            status: 'failed',
            code: (e && e.code) || 'HOST_ERROR',
            message: reason,
          })),
        })
      })
      .then((stats) => {
        stats.wallMs = Date.now() - t0
        return { stats, buf }
      })
  })
  const results = await Promise.all(tasks)
  // Lease failures keep their own exit codes (75 busy/timeout, 77 lost, 78 lease dir) over the lane's 1.
  const leaseCode = results.map((r) => r.stats.leaseCode).find((x) => x != null)
  if (multi)
    for (const r of results) process.stdout.write('\n' + c.bold(`━━ ${r.stats.host} ━━`) + '\n' + r.buf.join(''))

  const stepPass = results.reduce((a, r) => a + r.stats.stepPass, 0)
  const stepFail = results.reduce((a, r) => a + r.stats.stepFail, 0)
  const unitsFailed = results.reduce((a, r) => a + r.stats.unitsFailed, 0)
  const unitsSkipped = results.reduce((a, r) => a + (r.stats.unitsSkipped || 0), 0)
  const unitsRan = results.reduce((a, r) => a + r.stats.unitsTotal - (r.stats.unitsSkipped || 0), 0)
  process.stdout.write('\n' + '─'.repeat(56) + '\n')
  const tally = `${c.green(stepPass + ' passed')}, ${stepFail ? c.red(stepFail + ' failed') : '0 failed'}${unitsSkipped ? c.yellow(`, ${unitsSkipped} skipped`) : ''}`
  process.stdout.write(
    `  brighttest (e2e): ${tally}${c.dim(` · ${plan.units.length} run(s) · ${liveHosts.length} device(s)`)}\n`,
  )
  const timedSteps = results.reduce((a, r) => a + (r.stats.stepCount || 0), 0)
  if (timedSteps > 0) {
    // additive timing line: the sum of per-step times, the per-device wall time, and what is left (runner overhead)
    const stepMs = results.reduce((a, r) => a + (r.stats.stepMs || 0), 0)
    const wallMs = results.reduce((a, r) => a + (r.stats.wallMs || 0), 0)
    process.stdout.write(
      c.dim(
        `  timing: ${timedSteps} step(s) ${stepMs} ms · run ${wallMs} ms · runner overhead ${Math.max(0, wallMs - stepMs)} ms`,
      ) + '\n',
    )
  }
  if (runDeps.trace) {
    try {
      writeLearnedDrafts(runDeps.trace, cfg, tOpts.cwd, c, screenLib)
    } catch (e) {
      process.stderr.write(c.yellow(`[brighttest e2e] could not write --save-learned drafts: ${e.message}`) + '\n')
    }
  }
  process.stdout.write('─'.repeat(56) + '\n')
  const junitFailed =
    !!opts.junit &&
    !writeJunitReport(
      opts.junit,
      [...screenStopped, ...results.reduce((a, r) => a.concat(r.stats.records || []), [])],
      c,
    )
  if (leaseCode != null) return leaseCode
  if (unitsFailed > 0 || screenStopped.length || junitFailed) return 1
  // --fail-on-skip: any skip by requires: (whole flow or a step that skipped the rest) fails the run.
  const skippedItems = results.reduce((a, r) => a.concat(r.stats.skippedItems || []), [])
  if (opts.failOnSkip && skippedItems.length > 0) {
    process.stdout.write(
      c.red(`  --fail-on-skip: ${skippedItems.length} skipped by requires: ${skippedItems.join('; ')}`) + '\n',
    )
    return 1
  }
  // CI false-green guard: a run in which every flow was skipped by requires: proved nothing.
  if (unitsSkipped > 0 && unitsRan <= 0) {
    process.stdout.write(c.red(`  no flow ran: ${unitsSkipped} skipped by requires:`) + '\n')
    return 1
  }
  return 0
}

// A JUnit write error is reported on stderr and never thrown. Returns false when the file was not written; the
// end of a run turns that into exit 1 (a failing or lease exit code stays as it is).
function writeJunitReport(file, records, c) {
  try {
    process.stdout.write(c.dim(`  junit: ${require('./junit').writeJunit(file, records)}`) + '\n')
    return true
  } catch (e) {
    process.stderr.write(c.yellow(`[brighttest e2e] could not write --junit ${file}: ${e.message}`) + '\n')
    return false
  }
}

/** @typedef {{ host: string, password: string, cfg: Record<string, any>, opts: Record<string, any>, c: Record<string, any>, deps?: Record<string, any> }} InspectOrRecordOptions */
/** @param {InspectOrRecordOptions} o */
async function inspectOrRecord({ host, password, cfg, opts, c, deps = {} }) {
  const device = (deps.createDevice || createDevice)({ host, password, ecpPort: resolveEcpPort(opts.ecpPort) })
  let info
  try {
    info = await device.deviceInfo()
  } catch (e) {
    process.stderr.write(c.red(`[brighttest e2e] ${e.message}`) + '\n')
    return 2
  }
  process.stdout.write(c.dim(`device: ${info.model || '?'} · fw ${info.firmware || '?'} · ${host}`) + '\n')
  if (!info.developerEnabled)
    process.stdout.write(c.yellow('  warning: developer mode is not enabled on this device.') + '\n')
  if (opts.e2eAction === 'inspect') return inspect(device, cfg, opts, c)
  try {
    await require('./record').runRecord(device, opts)
    return 0
  } catch (e) {
    process.stderr.write(c.red(`[brighttest e2e] ${e.message}`) + '\n')
    return 2
  }
}

// `e2e inspect` — dump a readable summary of the live tree to help authors find ids/text/subtypes.
async function inspect(device, cfg, opts, c) {
  if (opts.app) {
    try {
      await device.launch(opts.app)
      await waitForChannel(device)
      await sg.waitForSettle(device)
    } catch (e) {
      /* fall through to read */
    }
  }
  let tree
  try {
    tree = await sg.fetchTree(device, READ_OPTS)
  } catch (e) {
    process.stderr.write(c.red(`[brighttest e2e] ${e.message}`) + '\n')
    if (e.code === 'CHANNEL_NOT_RUNNING') process.stderr.write(c.dim('  tip: pass --app dev to launch first.') + '\n')
    return 2
  }
  const all = sg.flatten(tree.roots)
  // A selector (--id/--text/--subtype/…) switches inspect from the tree summary to a per-node detail view:
  // dump every field of the matched node(s) and generate ready-to-paste assertions from their actual state.
  const selector = opts.sel && Object.keys(opts.sel).length ? opts.sel : null
  printTreeWarnings(tree, c)
  if (selector) return inspectNodes(tree.roots, selector, opts, c)

  const bySubtype = {}
  const ids = []
  const focused = []
  const texts = []
  for (const n of all) {
    bySubtype[n.subtype] = (bySubtype[n.subtype] || 0) + 1
    if (n.id === appstate.STATE_NODE_ID) continue // the state mirror is inspected on its own, below
    if (n.id) ids.push(n.id)
    if (n.focused) focused.push(`${n.subtype}#${n.id || '(no id)'}${n.text ? ` "${n.text}"` : ''}`)
    if (n.text) texts.push(n.text)
  }
  process.stdout.write(
    '\n' + c.bold(`Live tree: ${all.length} nodes, ${Object.keys(bySubtype).length} subtypes`) + '\n',
  )
  const top = Object.entries(bySubtype)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([t, n]) => `${t}×${n}`)
  process.stdout.write(c.dim('  subtypes: ') + top.join(', ') + '\n')
  process.stdout.write(
    c.dim(
      `  ids (name=): ${ids.length ? [...new Set(ids)].slice(0, 25).join(', ') : '(none — selectors must use text/subtype)'}`,
    ) + '\n',
  )
  process.stdout.write(c.dim('  focused: ') + (focused.join(' | ') || '(none)') + '\n')
  process.stdout.write(
    c.dim('  sample text: ') +
      ([...new Set(texts)]
        .slice(0, 12)
        .map((t) => JSON.stringify(t))
        .join(', ') || '(none)') +
      '\n',
  )
  printAppState(appstate.extractAppState(tree.roots), c)
  return 0
}

// Say so when the tree read left tags out (a tag the scanner could not parse), so a missing node is not a mystery.
function printTreeWarnings(tree, c) {
  for (const w of (tree && tree.warnings) || []) process.stdout.write(c.yellow(`warning: ${w}`) + '\n')
}

// Print the app's self-published state snapshot (m.global + whatever it mirrors into __bt_state). Absent
// unless the app opts in via BTState_publish — so silence when there's nothing to show, a hint on bad JSON.
function printAppState(res, c) {
  if (!res.present) return
  if (res.error) {
    process.stdout.write('\n' + c.bold('App state') + c.dim(` (${appstate.STATE_NODE_ID})`) + '\n')
    process.stdout.write(c.red(`  unreadable: ${res.error}`) + '\n')
    return
  }
  process.stdout.write('\n' + c.bold('App state') + c.dim(` (${appstate.STATE_NODE_ID})`) + '\n')
  for (const line of JSON.stringify(res.state, null, 2).split('\n')) {
    process.stdout.write('  ' + line + '\n')
  }
}

// `e2e inspect <selector>` — per-node detail. Dumps every field of the matched node(s) so an author can
// verify what to assert on, then prints (and optionally appends) assertions built from the node's state.
// `roots` is the parsed tree (matchAll flattens it itself; passing an already-flattened list would visit
// every nested node once per ancestor and report it several times).
function inspectNodes(roots, selector, opts, c) {
  const all = sg.flatten(roots)
  let matched
  try {
    matched = sel.matchAll(roots, selector)
  } catch (e) {
    process.stderr.write(c.red(`[brighttest e2e] ${e.message}`) + '\n')
    return 2
  }
  if (!matched.length) {
    process.stdout.write('\n' + c.yellow(`No node matched ${sel.describe(selector)}.`) + '\n')
    process.stdout.write(c.dim('  Run `e2e inspect` with no selector to list the ids / subtypes on screen.') + '\n')
    return 2
  }
  process.stdout.write('\n' + c.bold(`${matched.length} node(s) matched ${sel.describe(selector)}`) + '\n')
  for (const node of matched) printNodeDetail(node, all, c)
  // ECP serializes only built-in SceneGraph fields: custom interface fields and m.global never appear above.
  process.stdout.write(
    '\n' +
      c.dim('  note: custom interface fields and m.global are not visible over ECP; only built-in fields are listed.') +
      '\n',
  )
  const st = appstate.extractAppState(roots)
  if (st.present) printAppState(st, c)
  else
    process.stdout.write(
      c.dim(`  To inspect app state, publish it with BTState_publish (hidden node #${appstate.STATE_NODE_ID}).`) + '\n',
    )

  if (opts.out) {
    const kind = opts.assert || 'visible'
    if (matched.length > 1) {
      process.stdout.write(
        '\n' +
          c.yellow(
            `  note: ${matched.length} nodes matched — appending for the first. Narrow the selector (or add --index) to target another.`,
          ) +
          '\n',
      )
    }
    let line
    try {
      line = ab.buildAssertion(kind, matched[0], all, { field: opts.field })
    } catch (e) {
      process.stderr.write(c.red(`[brighttest e2e] ${e.message}`) + '\n')
      return 2
    }
    try {
      const res = ab.appendAssertion(opts.out, line, { appId: opts.app || 'dev' })
      process.stdout.write(
        c.green(`  ${res.created ? 'created' : 'appended to'} ${opts.out}`) + c.dim(`  ${line}`) + '\n',
      )
    } catch (e) {
      process.stderr.write(c.red(`[brighttest e2e] append failed: ${e.message}`) + '\n')
      return 2
    }
  } else {
    process.stdout.write(
      '\n' +
        c.dim(
          '  tip: add --out flows/x.e2e.yaml [--assert visible|text|focused|gone|field --field <name>] to append one.',
        ) +
        '\n',
    )
  }
  return 0
}

function printNodeDetail(node, all, c) {
  const label = `${node.subtype}${node.id ? ' #' + node.id : ''}${node.text ? ` "${node.text}"` : ''}`
  process.stdout.write('\n' + c.bold('Node  ') + label + '\n')
  const attrs = node.attrs || {}
  const keys = Object.keys(attrs)
  process.stdout.write(c.dim('  fields (all sgnodes attrs):') + '\n')
  if (!keys.length) process.stdout.write('    (no attributes dumped)\n')
  const width = keys.reduce((w, k) => Math.max(w, k.length), 4)
  for (const k of keys) process.stdout.write(`    ${k.padEnd(width)} = ${attrs[k]}\n`)

  const kids = node.children || []
  const descendants = sg.flatten(kids).length
  const kidNote =
    kids.length && descendants !== kids.length ? `${kids.length} direct (${descendants} total)` : String(kids.length)
  process.stdout.write(c.dim(`  children: ${kidNote}`) + '\n')

  const s = ab.suggestSelector(node, all)
  const matchNote =
    s.count === 1 ? 'unique (1 node)' : `${s.count} nodes share this selector — disambiguated with index: ${s.index}`
  process.stdout.write(c.dim(`  match: ${matchNote}`) + '\n')
  process.stdout.write('\n' + c.dim('  Suggested assertions (copy into a flow):') + '\n')
  for (const l of ab.displayAssertions(node, all)) process.stdout.write('    ' + l + '\n')
}

module.exports = {
  focusRouteDetail,
  focusScreenFindings,
  screenFindingText,
  hasInvalidMapFile,
  makeCtx,
  runFlow,
  loadScreenLibrary,
  resolveScreens,
  hubPortHint,
  withPortHint,
  handshakeMessage,
  inspectNodes,
  inspect,
  printTreeWarnings,
  run,
  execStep,
  crashedError,
  resolveTarget,
  pollUntil: pollUntilBase,
  guardDevice,
  parseHosts,
  parseTargets,
  buildPlan,
}
