// @ts-check
'use strict'
const http = require('http')
const httpBody = require('../http-body')
const studioErrors = require('./errors')
const routeTable = require('./routes/table')
const leaseSettingsRoutes = require('./routes/lease-settings')
const feedRoutes = require('./routes/feed')
const { FeedBridge, sweepLeftovers } = require('./feed-bridge')
const deviceRoutes = require('./routes/device')
const liveRoutes = require('./routes/live')
const runRoutes = require('./routes/run')
const perfRoutes = require('./routes/perf')
const netRoutes = require('./routes/net')
const stateRoutes = require('./routes/state')
const buildsTableRoutes = require('./routes/builds')
const fs = require('fs')
const os = require('os')
const { spawnSync } = require('child_process')
const path = require('path')
const { createDevice } = require('../e2e/ecp')
const devices = require('../devices')
const sg = require('../e2e/sgnodes')
const appstate = require('../e2e/appstate')
const flowLib = require('../e2e/flow')
const { execStep, guardDevice } = require('../e2e/run')
const coords = require('./coords')
const { createTreePayloadCache } = require('./tree-payload')
const treeFreshness = require('./tree-freshness')
const bsprof = require('./bsprof')
const { PerfettoCapture, profilingDir, resolveTraceFile } = require('./perfetto')
const { createPool: createSummaryPool } = require('./perfetto-summary-run')
const { StudioLease } = require('./lease')
const { hubAddress, hubTokenFromEnv, HUB_TOKEN_ENV, startLanHub } = require('../instrument/hub')
const { createNetProxy } = require('../instrument/net-proxy')
const { redact: redactData } = require('../instrument/events')
const stateSteps = require('../e2e/state-steps')
const netSteps = require('../e2e/net-steps')
const netRules = require('../instrument/net-rules')
const { netBlock, POLICIES } = require('../instrument/net-headless')
const { startSimulator } = require('./simulator')
const deviceCommand = require('../device-command')
const deviceLeaseView = require('../device-lease-view')
const buildsRoutes = require('./builds-routes')
const deviceLease = require('../device-lease')

// Device-only routes answer 409 SIMULATOR_TARGET when Studio runs against the local simulator (--simulator).
const SIM_DEVICE_ONLY = /^\/api\/(tree|screenshot|keypress|run|connect|launch|perf(\/.*)?)$/
const SIM_NO_NET = 'The simulator build is state-only: the Network panel needs a device (start Studio with --host).'

// Read-only view of the agent snapshot (__bt_agent) for the AppState panel: { present, seq, error, layers:
// { <name>: { state, truncated: [entries] } }, truncated: [all entries] }. The agent records every cut as
// "<layer>.<path>:<kind>" (or "*:bytes"); each layer gets its own entries so the panel marks them instead of
// showing a silently shortened value. An over-limit document is reported as an error, never cut here.
function agentLayers(roots) {
  let a
  try {
    a = appstate.extractAgentState(roots)
  } catch (e) {
    return { present: true, seq: null, error: e.message, code: e.code || null, layers: {}, truncated: [] }
  }
  const layers = {}
  for (const [name, state] of Object.entries(a.layers)) {
    const mine = a.truncated.filter(
      (t) => typeof t === 'string' && (t.startsWith(name + '.') || t.startsWith(name + ':')),
    )
    layers[name] = { state, truncated: mine }
  }
  return { present: a.present, seq: a.seq, error: a.error, layers, truncated: a.truncated }
}

// Mask agent layers like the live /api/state view: built-in sensitive key names plus the configured
// instrument.state.redact.paths. Applied to every read-only copy of the published state (/api/tree, run traces).
function maskAgent(agent, paths) {
  if (!agent || !agent.layers) return agent
  const masked = redactData(
    { layers: Object.fromEntries(Object.entries(agent.layers).map(([k, v]) => [k, v.state])) },
    paths || [],
  ).layers
  const layers = {}
  for (const [k, v] of Object.entries(agent.layers)) layers[k] = { ...v, state: masked[k] }
  return { ...agent, layers }
}
// __bt_state (legacy published state) carries app values too: same key and path masks over its parsed `state`.
// Fails closed: the raw text is always dropped, a parse error loses the quoted input, a non-object state is hidden.
function maskPublished(pub, paths) {
  if (!pub) return pub
  const { raw, ...rest } = pub
  if (rest.error) rest.error = String(rest.error).replace(/^invalid JSON[\s\S]*/, 'invalid JSON')
  if (rest.state == null) return rest
  return typeof rest.state === 'object'
    ? { ...rest, state: redactData(rest.state, paths || []) }
    : { ...rest, state: '<redacted:text>' }
}

// The published-state nodes also sit in the projected node list with their JSON in `text` and `attrs.text`: mask that
// copy too. Anything that is not the expected JSON shape becomes a placeholder, never the raw text.
function maskNodes(nodes, paths) {
  if (!Array.isArray(nodes)) return nodes
  const PH = '<redacted:text>'
  const mask = (t, agent) => {
    try {
      const doc = JSON.parse(t)
      if (!doc || typeof doc !== 'object') return PH
      if (!agent) return JSON.stringify(redactData(doc, paths || []))
      if (
        !doc.snapshot ||
        typeof doc.snapshot !== 'object' ||
        !doc.snapshot.layers ||
        typeof doc.snapshot.layers !== 'object'
      )
        return PH
      const { snapshot, ...others } = doc
      const { layers, ...snapRest } = snapshot
      return JSON.stringify({
        ...redactData(others, []),
        snapshot: { ...redactData(snapRest, []), layers: redactData({ layers }, paths || []).layers },
      })
    } catch {
      return PH
    }
  }
  return nodes.map((n) => {
    if (!n || (n.id !== '__bt_agent' && n.id !== '__bt_state')) return n
    const out = { ...n }
    const agent = n.id === '__bt_agent'
    if (typeof out.text === 'string') out.text = mask(out.text, agent)
    if (out.attrs && typeof out.attrs.text === 'string')
      out.attrs = {
        ...out.attrs,
        text: out.attrs.text === n.text && typeof out.text === 'string' ? out.text : mask(out.attrs.text, agent),
      }
    return out
  })
}
// extractAppState + maskPublished that never throws (a deeply nested document must not turn into a 502 or leak raw).
function safeApp(roots, paths) {
  try {
    return maskPublished(appstate.extractAppState(roots), paths)
  } catch {
    return { present: true, state: null, error: 'unreadable' }
  }
}
// A persisted or served run step: mask nodes and appState; a step that cannot be masked is shown without them.
function maskStep(step, paths) {
  const out = { ...step }
  try {
    out.nodes = maskNodes(step.nodes, paths)
  } catch {
    out.nodes = null
  }
  try {
    out.appState = maskPublished(step.appState, paths)
  } catch {
    out.appState = null
  }
  return out
}

// brighttest studio — local web app that mirrors a running Roku (screenshot + resolved sgnodes overlay).
// Phase 0/1: visualize. A tiny zero-dep Node server serving static files + a JSON API over the e2e driver.
// ECP hits the device's single render thread, so all device reads go through one serialized queue.

const PUBLIC = path.join(__dirname, 'public')
const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

// Coalesce a read: while one call is in flight, every caller shares that same promise instead of queuing
// another device round-trip. This keeps the near-instant tree and the slow (~1.1s) screenshot on
// INDEPENDENT lanes — the tree never waits behind a screenshot — while preventing either from stacking up
// under rapid polling. The page asks for a screenshot on demand (after a key press, after the tree changed, every
// 5 s idle, and from the refresh button), not on a fixed timer. (The two lanes can hit the render thread concurrently; sgnodes already retries.)
function coalesce(fn) {
  let inflight = null
  return () => {
    if (inflight) return inflight
    inflight = Promise.resolve()
      .then(fn)
      .finally(() => {
        inflight = null
      })
    return inflight
  }
}

// Errors the tree read can raise while the render thread is busy or the device is briefly unreachable.
// These are retryable, so /api/tree answers them with the last good tree (stale) or 503, never 502.
const TRANSIENT_TREE_CODES = new Set([
  'RPC_TIMEOUT',
  'SGNODES_FAILED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
])
function isTransientTreeError(e) {
  if (!e) return false
  if (TRANSIENT_TREE_CODES.has(e.code) || (e.cause && TRANSIENT_TREE_CODES.has(e.cause.code))) return true
  return e.name === 'TimeoutError' || e.name === 'AbortError' // fetch AbortSignal.timeout from ecpGet
}

// Stream a saved trace as a download. Confinement + existence via resolveTraceFile; stat before headers;
// a stream error ends the response instead of throwing. `open` is injectable for tests.
function serveTraceDownload(res, dir, name, open = fs.createReadStream) {
  let full
  try {
    full = resolveTraceFile(dir, name)
  } catch (e) {
    if (e.code === 'ENOENT') return sendJson(res, 404, { error: 'trace file not found' })
    return sendJson(res, 400, { error: 'bad trace file name' })
  }
  let st
  try {
    st = fs.statSync(full)
  } catch {
    return sendJson(res, 404, { error: 'trace file not found' })
  }
  if (!st.isFile()) return sendJson(res, 404, { error: 'trace file not found' })
  const rs = open(full)
  rs.on('error', () => {
    if (!res.headersSent) sendJson(res, 500, { error: 'could not read trace file' })
    else res.destroy()
  })
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': st.size,
    'Content-Disposition': `attachment; filename="${path.basename(full)}"`,
  })
  res.on('close', () => rs.destroy())
  rs.pipe(res)
}

function sendJson(res, code, obj) {
  if (res.headersSent) {
    try {
      res.end()
    } catch {
      /* already closed */
    }
    return
  }
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(body)
}

const JSON_BODY_MAX = 1024 * 1024 // largest JSON request body a route accepts (no cap existed before)
// JSON request body (shared capped reader). Bad JSON throws a BodyError (400); an over-cap body throws one too (413).
const readBody = (req) => httpBody.readJson(req, { max: JSON_BODY_MAX })

const BSPROF_MAX_BYTES = 64 * 1024 * 1024 // largest .bsprof accepted by the import and the device pull
function sendBsprof(res, r, prefix) {
  if (r.ok) return sendJson(res, 200, r.result)
  const f = studioErrors.bsprofFailure(r, prefix)
  return sendJson(res, f.status, f.body)
}

// Read a raw (binary) request body with a hard size cap — used for .bsprof imports and net rules.
async function readRawBody(req, maxBytes) {
  const got = await httpBody.readBody(req, { max: maxBytes })
  if (got.over) throw new httpBody.BodyError('TOO_LARGE', `body exceeds ${maxBytes} bytes`, 413)
  return got.buf
}

// The error path of a request handler. Before headers it answers JSON; after them the status line is gone, so the
// stream is ended (or the socket destroyed when it is no longer writable) and the failure is logged once. Never throws.
function failResponse(res, e, log) {
  try {
    const { status, body } = studioErrors.mapError(e)
    const msg = body.error
    if (res.headersSent) {
      if (log) log(`[brighttest studio] handler failed after the response started: ${msg}`)
      if (res.writableEnded) return
      if (res.writable === false || res.destroyed) {
        if (res.destroy) res.destroy()
      } else res.end()
      return
    }
    sendJson(res, status, body)
  } catch {
    try {
      if (res.destroy) res.destroy()
    } catch {
      /* nothing left to do */
    }
  }
}

// Process-level safety net while Studio runs: log, release the device lease through `release`, then exit non-zero.
// `proc` and `exit` are injectable; the exit is bounded by `timeoutMs` in case the release hangs. Returns a remover.
/** @param {{ proc?: NodeJS.Process, log?: (m: string) => void, release?: () => *, exit?: (c: number) => *, timeoutMs?: number, setTimer?: typeof setTimeout }} [o] */
function installProcessGuards({
  proc = process,
  log,
  release,
  exit = (c) => process.exit(c),
  timeoutMs = 2000,
  setTimer = setTimeout,
} = {}) {
  let handling = false
  const handle = (kind) => (err) => {
    if (handling) return
    handling = true
    try {
      log(`[brighttest studio] ${kind}: ${(err && err.stack) || err}`)
    } catch {
      /* keep going */
    }
    let done = false
    const finish = () => {
      if (done) return
      done = true
      exit(1)
    }
    setTimer(finish, timeoutMs)
    try {
      Promise.resolve(release()).then(finish, finish)
    } catch {
      finish()
    }
  }
  const onRej = handle('unhandled rejection')
  const onExc = handle('uncaught exception')
  proc.on('unhandledRejection', onRej)
  proc.on('uncaughtException', onExc)
  return () => {
    proc.removeListener('unhandledRejection', onRej)
    proc.removeListener('uncaughtException', onExc)
  }
}

function serveStatic(res, urlPath) {
  const file = urlPath === '/' ? 'index.html' : urlPath.replace(/^\//, '')
  const full = path.join(PUBLIC, path.normalize(file))
  if (!full.startsWith(PUBLIC)) {
    res.writeHead(403)
    res.end('forbidden')
    return
  }
  fs.readFile(full, (err, data) => {
    if (err) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' })
    res.end(data)
  })
}

// Run traces for the time-travel viewer, PERSISTED to disk under <rootDir>/.brighttest/studio/runs so
// they survive restarts: each run is a dir <id>/ with meta.json (run fields + one summary per step), a
// <step>.jpg frame and a <step>.nodes.json (the step's nodes and app state). Memory holds only the summaries;
// frames and node files are read from disk when a request asks for them, and masked with the redact paths in
// force at that moment. Runs stored by the older layout (nodes inside meta.json) are still served from there.
let traceSeq = 0
const MAX_RUNS = 20
const runs = [] // oldest → newest (metadata and step summaries only)
const findRun = (id) => runs.find((r) => r.id === id)
const runFramePath = (dir, id, step) => path.join(dir, String(id), `${step}.jpg`)
const runNodesPath = (dir, id, step) => path.join(dir, String(id), `${step}.nodes.json`)
// Atomic: write to <file>.tmp then rename, so a crash never leaves a truncated file.
const writeMetaFile = (file, text) => {
  fs.writeFileSync(file + '.tmp', text)
  fs.renameSync(file + '.tmp', file)
}
const writeMeta = (dir, run) => {
  try {
    writeMetaFile(
      path.join(dir, String(run.id), 'meta.json'),
      JSON.stringify({
        id: run.id,
        flow: run.flow,
        startedAt: run.startedAt,
        ok: run.ok,
        steps: run.steps,
        ...(run.stopped ? { stopped: true, stoppedAt: run.stoppedAt, reason: run.reason } : {}),
      }),
    )
  } catch {}
}
// A step as kept in memory and in meta.json: everything except the (large) nodes and appState.
const stepSummary = (st) => {
  const { nodes, appState, ...rest } = st
  return rest
}
// Store a captured step: its nodes and appState go to their own file, the run keeps the summary.
function addRunStep(dir, run, rec) {
  const summary = stepSummary(rec)
  if (rec.nodes != null || rec.appState != null) {
    try {
      writeMetaFile(
        runNodesPath(dir, run.id, rec.index),
        JSON.stringify({
          nodes: rec.nodes == null ? null : rec.nodes,
          appState: rec.appState == null ? null : rec.appState,
        }),
      )
      summary.nodesFile = true
    } catch {}
  }
  run.steps.push(summary)
}
// One step with its nodes and appState read from disk and masked now. Unknown step: null.
function readRunStep(dir, run, index, paths) {
  const st = run.steps.find((x) => x.index === index)
  if (!st) return null
  let stored = {}
  try {
    if (st.nodesFile) stored = JSON.parse(fs.readFileSync(runNodesPath(dir, run.id, st.index), 'utf8'))
    else if (st.legacyNodes) {
      const old = JSON.parse(fs.readFileSync(path.join(dir, String(run.id), 'meta.json'), 'utf8'))
      stored = (old.steps || []).find((x) => x && x.index === index) || {}
    }
  } catch {
    stored = {}
  }
  const { nodesFile, legacyNodes, ...pub } = st
  return maskStep(
    {
      ...pub,
      nodes: stored.nodes == null ? null : stored.nodes,
      appState: stored.appState == null ? null : stored.appState,
    },
    paths,
  )
}

// Startup reads the meta.json of the newest MAX_RUNS runs only: older runs are never opened, step files are not
// opened and nothing is re-masked (masking happens on serve). Their ids stay reserved through traceSeq.
function loadRuns(dir) {
  runs.length = 0
  traceSeq = 0
  let ids
  try {
    ids = fs
      .readdirSync(dir)
      .filter((n) => /^\d+$/.test(n))
      .map(Number)
      .sort((a, b) => a - b)
  } catch {
    return
  }
  if (ids.length) traceSeq = ids[ids.length - 1]
  for (const id of ids.slice(-MAX_RUNS)) {
    try {
      const run = JSON.parse(fs.readFileSync(path.join(dir, String(id), 'meta.json'), 'utf8'))
      traceSeq = Math.max(traceSeq, id)
      if (!Array.isArray(run.steps)) continue // not a run trace: skip, but keep its id reserved
      // Older layout: nodes sit inside meta.json. Drop them from memory and remember to read them from there.
      run.steps = run.steps.map((st) =>
        ('nodes' in st || 'appState' in st) && !st.nodesFile ? { ...stepSummary(st), legacyNodes: true } : st,
      )
      runs.push(run)
    } catch {
      /* skip corrupt */
    }
  }
}
function pruneRuns(dir) {
  while (runs.length > MAX_RUNS) {
    const old = runs.shift()
    try {
      fs.rmSync(path.join(dir, String(old.id)), { recursive: true, force: true })
    } catch {}
  }
}

// Ops whose command may already be queued on the hub when Stop returns (the app can still apply it).
const STOP_MAY_APPLY = new Set(['setState', 'snapshot', 'restore', 'callFunc'])

// Run a flow on the device, streaming per-step results over SSE. Reuses the e2e runner's execStep so studio
// playback matches `brighttest e2e run`. After each step it writes a frame (screenshot) to disk + captures
// the node tree so the run can be scrubbed later (persisted). Stops at the first failure.
// A launch step against a dev channel that is already running does nothing on a device (ECP ignores a launch of the
// resident app), so a stale channel would be reused and a net or state step then fails with a handshake error. Press
// Home first, as the CLI's hygiene does, so the launch starts the channel cold. A failure here is the real cause and
// is reported as such. An unreadable active-app query is not a failure: the launch goes ahead as before.
const RELAUNCH_SETTLE_MS = 800
async function relaunchRunningDev(ctx) {
  const appId = ctx.opts.app || ctx.flow.appId || 'dev'
  if (appId !== 'dev') return
  let front
  try {
    front = await ctx.device.activeApp()
  } catch {
    return
  }
  if (!front || front.home || front.id !== 'dev') return
  try {
    await ctx.device.keypress('Home')
    await new Promise((r) => setTimeout(r, RELAUNCH_SETTLE_MS))
  } catch (e) {
    if (ctx.signal && ctx.signal.aborted) throw e
    throw new Error(`relaunch of the running dev channel failed: ${e.message}`)
  }
}

/** @typedef {{ res: import('http').ServerResponse,  full: string, rel: string, device: *, app: *, runsDir: string, screen: *, signal: AbortSignal, maskPaths?: string[], hubInfo?: *, ctl?: * }} RunFlowSseOptions */
/** @param {RunFlowSseOptions} o */
async function runFlowSSE({
  res,
  full,
  rel,
  device,
  app,
  runsDir,
  screen,
  signal,
  maskPaths = [],
  hubInfo = {},
  ctl = {},
}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' })
  const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`)
  let flow
  try {
    flow = flowLib.loadFlow(full)
  } catch (e) {
    send({ type: 'error', error: e.message })
    return res.end()
  }

  // The step context carries the abort signal and a guarded device: once the lease is lost or released,
  // every device call (inside a count press, a poll, a sub-flow) throws instead of reaching the device.
  const gdev = guardDevice(device, signal) // per-step capture goes through the same guard
  const ctx = {
    device: gdev,
    signal,
    stepTimeoutMs: (flow.config && flow.config.timeout ? flow.config.timeout : 10) * 1000,
    opts: { app },
    flow,
    launchParams: {},
    noSystemDialog: !!(flow.config && flow.config.noSystemDialog === true),
    deviceInfo: null,
  }
  try {
    ctx.deviceInfo = await device.deviceInfo()
  } catch {
    /* unknown values make requires: unmet, with that reason */
  }
  if (flow.requires) {
    // flow-level requires: skip before the first step; no device call beyond the info read above
    const why = flowLib.checkRequires(flow.requires, ctx.deviceInfo)
    if (why) {
      send({ type: 'skipped', reason: why })
      send({ type: 'done', ok: true, skipped: why })
      return res.end()
    }
  }
  // State and network steps run through Studio's hub, set up exactly as `e2e run` does. A flow that needs the hub
  // when there is none fails here, before step 1, with the hub's own message.
  const hubNet = hubInfo.net || null
  const hubCfg = hubInfo.cfg || {}
  const prevUnmatched = hubNet && hubNet.proxy ? hubNet.proxy.unmatched : undefined // beginFlow overwrites it
  const begunNet = netSteps.beginFlow(
    flow,
    hubNet && hubNet.proxy ? { proxy: hubNet.proxy } : null,
    hubNet && hubNet.hub,
    hubCfg,
  )
  const restoreUnmatched = () => {
    if (begunNet.net) {
      try {
        hubNet.proxy.setUnmatched(prevUnmatched)
      } catch {
        /* best-effort */
      }
    }
  }
  const noHubMsg = () => (hubInfo.message && hubInfo.message()) || null
  if (begunNet.error) {
    restoreUnmatched()
    netSteps.endFlow(begunNet.net)
    send({
      type: 'error',
      error: (!hubNet && noHubMsg()) || begunNet.error,
      code: /^config\.net/.test(begunNet.error) ? 'NET_CONFIG' : 'NO_HUB',
    })
    return res.end()
  }
  const begunState = stateSteps.beginFlow({
    flow,
    hub: hubNet && hubNet.hub,
    cfg: hubCfg,
    label: 'studio',
    helloBase: 0,
  })
  if (begunState.error) {
    restoreUnmatched()
    netSteps.endFlow(begunNet.net)
    send({
      type: 'error',
      error: (!(hubNet && hubNet.hub) && noHubMsg()) || begunState.error,
      code: /callable/.test(begunState.error) ? 'STATE_CALLABLE' : 'NO_HUB',
    })
    return res.end()
  }
  ctx.net = begunNet.net
  ctx.state = begunState.state
  const endRun = () => {
    netSteps.endFlow(ctx.net)
    stateSteps.endFlow(ctx.state)
    restoreUnmatched()
  }
  try {
    return await runFlowBody()
  } finally {
    endRun()
  }

  async function runFlowBody() {
    const runId = ++traceSeq
    ctl.id = runId // the stop route matches on it
    const run = { id: runId, flow: rel || path.basename(full), startedAt: Date.now(), ok: null, steps: [] }
    runs.push(run)
    try {
      fs.mkdirSync(path.join(runsDir, String(runId)), { recursive: true })
    } catch {}

    send({
      type: 'start',
      runId,
      flow: run.flow,
      steps: flow.steps.map((s, i) => ({ index: i, op: s.op, line: s.line })),
    })

    // The device lease was lost or released: stop at once, touch the device no more, end the stream.
    const userStopped = () => !!(ctl.ac && ctl.ac.signal.aborted)
    // The user pressed Stop (or closed the stream): the run is saved as "stopped" at step i, the lease stays held.
    const stopRun = (i, midStep) => {
      const reason = String(ctl.ac.signal.reason || 'stopped')
      const step = flow.steps[i]
      const needsAck = midStep && step && STOP_MAY_APPLY.has(step.op)
      const detail = !midStep
        ? 'stopped before the step ran'
        : needsAck
          ? 'stopped while waiting for the ack; the command may still apply'
          : 'stopped while the step was running'
      const rec = {
        index: i,
        op: step ? step.op : null,
        status: 'stopped',
        detail,
        selector: (step && step.selector) || null,
        scene: null,
        nodes: null,
        appState: null,
        frame: false,
      }
      addRunStep(runsDir, run, rec)
      run.ok = false
      run.stopped = true
      run.stoppedAt = i
      run.reason = reason
      writeMeta(runsDir, run)
      pruneRuns(runsDir)
      send({ type: 'step', ...rec, error: null, runId })
      send({ type: 'stopped', runId, index: i, reason })
      send({ type: 'done', ok: false, stopped: true, runId })
      return res.end()
    }
    const abortRun = (i, midStep) => {
      if (userStopped()) return stopRun(i, midStep)
      const reason = String((signal && signal.reason) || 'device lease lost')
      run.ok = false
      writeMeta(runsDir, run)
      pruneRuns(runsDir)
      send({ type: 'aborted', reason, runId })
      send({ type: 'done', ok: false, aborted: true, runId })
      return res.end()
    }
    const aborted = signal
      ? new Promise((r) => {
          if (signal.aborted) r('aborted')
          else signal.addEventListener('abort', () => r('aborted'), { once: true })
        })
      : null

    for (let i = 0; i < flow.steps.length; i++) {
      if (signal && signal.aborted) return abortRun(i, false)
      const step = flow.steps[i]
      send({ type: 'step', index: i, op: step.op, status: 'running', selector: step.selector || null })

      let status = 'pass',
        detail = '',
        error = null
      try {
        const exec = Promise.resolve(
          step.op === 'launch' ? relaunchRunningDev(ctx).then(() => execStep(step, ctx)) : execStep(step, ctx),
        )
        if (aborted) exec.catch(() => {}) // an abandoned step's late failure is not reported
        const r = aborted ? await Promise.race([exec, aborted]) : await exec
        if (r === 'aborted' && signal.aborted) return abortRun(i, true)
        detail = (r && r.detail) || ''
      } catch (e) {
        if (e && e.code === 'REQUIRES_UNMET') {
          // a skip, not a failed step
          run.ok = true
          writeMeta(runsDir, run)
          pruneRuns(runsDir)
          send({ type: 'step', index: i, op: step.op, status: 'skipped', detail: e.message, runId })
          send({ type: 'done', ok: true, skipped: e.message, runId })
          return res.end()
        }
        status = 'fail'
        error = e.message
      }
      if (signal && signal.aborted) return abortRun(i, true)

      // Capture the resulting state for the trace (best-effort — a capture failure never fails the run).
      let scene = null,
        nodes = null,
        appState = null,
        frame = false
      try {
        const tree = await sg.fetchTree(gdev, { retries: 2, backoffMs: 150 })
        const proj = coords.project(tree.roots, { screen, layout: appstate.extractLayoutHints(tree.roots) })
        scene = proj.scene
        nodes = maskNodes(proj.nodes, maskPaths)
        appState = safeApp(tree.roots, maskPaths)
      } catch {}
      // The dev screenshot endpoint 404s momentarily during transitions — retry once so fewer steps are frameless.
      for (let a = 0; a < 2 && !frame; a++) {
        try {
          const shot = await gdev.screenshot()
          fs.writeFileSync(runFramePath(runsDir, runId, i), shot.buffer)
          frame = true
        } catch {
          await new Promise((r) => setTimeout(r, 300))
        }
      }

      const rec = {
        index: i,
        op: step.op,
        status,
        detail: error || detail,
        selector: step.selector || null,
        scene,
        nodes,
        appState,
        frame,
      }
      addRunStep(runsDir, run, rec)
      send({ type: 'step', ...rec, error, runId })
      if (status === 'fail') {
        run.ok = false
        writeMeta(runsDir, run)
        pruneRuns(runsDir)
        send({ type: 'done', ok: false, runId })
        return res.end()
      }
    }
    run.ok = true
    writeMeta(runsDir, run)
    pruneRuns(runsDir)
    send({ type: 'done', ok: true, runId })
    res.end()
  }
}

// Loopback-only request guard (DNS rebinding, cross-site form posts, no-cors fetches).
// Returns null if the request may proceed, else { code, error }.
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const hostnameOf = (hostHeader) => {
  const m = /^(\[[^\]]*\]|[^:]*)(?::\d+)?$/.exec(
    String(hostHeader || '')
      .trim()
      .toLowerCase(),
  )
  return m ? m[1].replace(/\.$/, '') : null // drop port and one trailing dot
}
function guardRequest(req, port) {
  const host = hostnameOf(req.headers.host)
  if (!host || !LOOPBACK_HOSTS.has(host)) return { code: 403, error: 'forbidden host' }
  const sfs = req.headers['sec-fetch-site']
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') return { code: 403, error: 'cross-site request refused' }
  const origin = req.headers.origin
  if (origin !== undefined) {
    let ok = false
    try {
      const o = new URL(origin)
      ok = o.protocol === 'http:' && LOOPBACK_HOSTS.has(o.hostname.replace(/\.$/, '')) && Number(o.port || 80) === port
    } catch {
      /* "null" etc. */
    }
    if (!ok) return { code: 403, error: 'forbidden origin' }
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    const ct = String(req.headers['content-type'] || '')
      .split(';')[0]
      .trim()
      .toLowerCase()
    const urlPath = req.url.split('?')[0]
    const raw =
      (urlPath === '/api/perf/bsprof' && ct === 'application/octet-stream') || // .bsprof import
      (req.method === 'POST' &&
        urlPath === '/api/builds' &&
        (ct === 'application/zip' || ct === 'application/octet-stream')) // build upload
    if (ct !== 'application/json' && !raw) return { code: 415, error: 'content-type must be application/json' }
  }
  return null
}

// Start the studio server. Returns the http.Server (for tests/shutdown). `rootDir`/`flowsDir` scope the
// real project flow files the studio reads and writes (defaults: cwd and cwd/flows).
// Resolve Studio's device with the same rules as the CLI lanes (lib/device-command.js): an explicit host is
// kept as given; with none, ROKU_HOST/ROKU_PASSWORD or exactly one cached device is used, several cached
// devices start Studio with no device (never a guess; { cachedCount } says so, the Devices page connects), and a host with no known password fails like the lanes do. Nothing known: device-less.
// A pool member's password, by the same rule as the pool preflight (flag, ROKU_PASSWORD, .env, device cache).
/** @param {string} host @param {{ password?: string }} [opts] */
function memberPassword(host, opts = {}) {
  return devices.resolveDevice({ host, password: opts.password }).password
}

/** @param {{ host?: string, password?: string }} [opts] */
function resolveStudioTarget({ host, password } = {}) {
  if (host) {
    // Explicit host kept as given; its password comes from the flag, then ROKU_PASSWORD/.env/cache (as the lanes).
    const p = deviceCommand.resolveTarget({ host, password }).password
    if (!p) throw new Error(`no password for device ${host}: pass --password or set ROKU_PASSWORD`)
    return { host, password: p }
  }
  // Several cached devices and nothing chosen: device-less, unlike the lanes (which exit 2). Never pick one.
  if (deviceCommand.ambiguousHostMessage({}))
    return { host: null, password: null, cachedCount: devices.cachedDevices().length }
  const t = deviceCommand.resolveTarget({ password })
  if (!t.host) return { host: null, password: null }
  if (!t.password) throw new Error(`no password for device ${t.host}: pass --password or set ROKU_PASSWORD`)
  return { host: t.host, password: t.password }
}

// Studio's instrument hub (STUDIO-HUB-WIRE). Started while Studio holds the device lease, stopped when the lease is
// released or lost and when the server stops. Host and port come from instrument.hub.* (hubAddress), the token from
// BRIGHTTEST_HUB_TOKEN (32 lowercase hex); the token is never logged or returned. The Studio-side proxy emits into
// the hub log so the Network panel sees its traffic. `seam` = { startLanHub, env, log } (tests).
// instrument.state.redact.paths from brighttest.json: the masks the agent and the hub log apply to state values.
function statePaths(cfg) {
  const r = cfg && cfg.instrument && cfg.instrument.state && cfg.instrument.state.redact
  return r && Array.isArray(r.paths) ? r.paths.filter((v) => typeof v === 'string') : []
}

// The one-line hub state Studio prints at startup (and any warning), decided from what is known before the lease:
// { line, warn }. The hub itself starts later, while Studio holds the device lease. `why` names a missing hub.
/** @param {{ host?: string | null, cfg?: *, env?: NodeJS.ProcessEnv, pool?: boolean, sim?: boolean }} [o] */
function hubNotice({ host, cfg, env = process.env, pool = false, sim = false } = {}) {
  if (sim) return { line: 'hub: on (simulator)', warn: null }
  if (pool) return { line: 'hub: off (device pool: the hub is bound to one host; start with --host <ip>)', warn: null }
  if (!host) return { line: 'hub: off (no device)', warn: null }
  if (!hubTokenFromEnv(env)) {
    const set = typeof env[HUB_TOKEN_ENV] === 'string' && env[HUB_TOKEN_ENV] !== ''
    return {
      line: `hub: off (${set ? `${HUB_TOKEN_ENV} is malformed, it must be 32 lowercase hex characters` : `${HUB_TOKEN_ENV} not set`})`,
      warn: null,
    }
  }
  let addr
  try {
    addr = hubAddress(cfg)
  } catch (e) {
    return { line: `hub: off (${e.message})`, warn: null }
  }
  const nb = netBlock(cfg)
  const hosts = Array.isArray(nb.upstreamHosts) ? nb.upstreamHosts.length : 0
  const warn =
    hosts === 0 && nb.unmatched !== 'fail'
      ? "warning: passthrough allow-list is empty (instrument.net.upstreamHosts): every passthrough request is refused (403) unless a flow's config.net.upstreamHosts adds hosts"
      : null
  return { line: `hub: on (port ${addr.port}, passthrough to ${hosts} host${hosts === 1 ? '' : 's'})`, warn }
}

/** @param {{ host: string, cfg?: *, seam?: *, log?: (m: string) => void, prior?: * }} o */
function studioHub({ host, cfg, seam = {}, log = () => {}, prior = null }) {
  const env = seam.env || process.env
  const start = seam.startLanHub || startLanHub
  let cur = null // { hub, proxy, net }
  let pending = prior // a hub being stopped on the same port: the first start waits for it
  let gen = 0
  let message = null
  const noToken = `no instrument hub: Studio could not start one because ${HUB_TOKEN_ENV} is missing or not 32 lowercase hex characters; set it (the same value the app was built with via instrument build --net) and restart Studio`
  const shutdown = async () => {
    const c = cur
    cur = null
    if (!c) return
    try {
      c.proxy.close()
    } catch {
      /* best-effort */
    }
    try {
      await c.hub.stop()
    } catch {
      /* best-effort */
    }
    rmBodyDir()
  }
  // Bodies over 1 MB spill to a per-session temp dir (ADR 0051); removed when the hub stops and on process exit.
  const bodyDir = seam.bodyDir || path.join(os.tmpdir(), `brighttest-studio-${process.pid}`, 'net-bodies')
  const rmBodyDir = () => {
    try {
      fs.rmSync(
        path.dirname(bodyDir) === path.join(os.tmpdir(), `brighttest-studio-${process.pid}`)
          ? path.dirname(bodyDir)
          : bodyDir,
        { recursive: true, force: true },
      )
    } catch {
      /* best-effort */
    }
  }
  process.once('exit', rmBodyDir)
  // A replaced hub drops its exit hook: every hub shares the per-process body dir, and the next one has its own.
  const dispose = () => process.removeListener('exit', rmBodyDir)
  const begin = async (lease, my) => {
    const token = hubTokenFromEnv(env)
    if (!token) {
      message = noToken
      return
    } // shown in the Network panel; Studio users without a hub get no log noise
    let addr
    try {
      addr = hubAddress(cfg)
    } catch (e) {
      message = `no instrument hub: ${e.message}`
      log(`[brighttest hub] ${message}`)
      return
    }
    let hub = null
    let proxy
    let netRedact = {}
    try {
      // Same reading and error text as the headless lane (net-headless.js prepare). `record` stays off in Studio and
      // `fixtures` are not loaded: live rules are Studio's rule surface.
      const nb = netBlock(cfg)
      if (nb.unmatched !== undefined && !POLICIES.includes(nb.unmatched))
        throw new netRules.NetRuleError('instrument.net.unmatched must be "fail" or "passthrough"')
      netRedact = nb.redact || {}
      proxy = createNetProxy({
        root: (cfg && cfg.rootDir) || process.cwd(),
        redact: netRedact,
        bodyDir,
        upstreamHosts: Array.isArray(nb.upstreamHosts) ? nb.upstreamHosts : [],
        unmatched: nb.unmatched,
        emit: (kind, data) => {
          if (hub && hub.emitLocal) {
            try {
              hub.emitLocal(kind, { ...data, lane: 'studio' })
            } catch {
              /* best-effort */
            }
          }
        },
      })
    } catch (e) {
      message = `net config: ${e.message}`
      log(`[brighttest hub] ${message}`)
      return
    }
    try {
      hub = await start({
        deviceHost: host,
        lease,
        tokens: [token],
        port: addr.port,
        netProxy: proxy,
        redactPaths: statePaths(cfg),
        env,
        log,
      })
    } catch (e) {
      proxy.close()
      const inUse = e && e.code === 'EADDRINUSE'
      message = `no instrument hub: ${
        inUse
          ? `port ${addr.port} is already in use; free it or set instrument.hub.port in brighttest.json`
          : String(e.message || e)
              .split(token)
              .join('<token>')
      }`
      log(`[brighttest hub] ${message}`)
      return
    }
    if (my !== gen) {
      proxy.close()
      try {
        await hub.stop()
      } catch {
        /* best-effort */
      }
      return
    }
    message = null
    cur = {
      hub,
      proxy,
      net: {
        proxy,
        hub,
        redactPaths: statePaths(cfg),
        events: hub.events,
        log: hub.log,
        hello: () => ({
          hellos: (hub.hellos || 0) + (hub.netHellos || 0),
          agentHellos: hub.hellos || 0,
          netHellos: hub.netHellos || 0,
          lastHelloAt: Math.max(hub.lastHelloAt || 0, hub.lastNetHelloAt || 0) || null,
        }),
        redact: netRedact,
      },
    }
    log(`[brighttest hub] studio started the instrument hub on port ${hub.port}`)
  }
  return {
    // The lease was just acquired: (re)start the hub.
    started(lease) {
      const my = ++gen
      const prev = pending
      pending = (async () => {
        try {
          await prev
        } catch {
          /* ignore */
        }
        await shutdown()
        await begin(lease, my)
      })().catch(() => {})
    },
    stop() {
      gen++
      const prev = pending
      pending = (async () => {
        try {
          await prev
        } catch {
          /* ignore */
        }
        await shutdown()
      })()
      return pending
    },
    ready() {
      return pending || Promise.resolve()
    },
    dispose,
    net() {
      return cur ? cur.net : null
    },
    message() {
      return message || 'no instrument hub is running in Studio: it starts while Studio holds the device lease'
    },
  }
}

// The built UI bundle is generated (npm run studio:build). With requireUi the server refuses to start without it
// instead of binding a port that can only answer 404. Never builds anything itself.
function uiBuildError(dir) {
  return Object.assign(
    new Error(`studio UI bundle not found at ${path.join(dir, 'index.html')}. Run: npm run studio:build`),
    {
      code: 'UI_NOT_BUILT',
    },
  )
}

// --simulator: validate the flags, start the local simulator, then start the server against it (stopping it if that fails).
function startWithSimulator(opts) {
  const usage = (m) => Object.assign(new Error(m), { code: 'USAGE' })
  if (opts.host) throw usage('--simulator cannot be combined with --host')
  let sp
  try {
    sp = deviceCommand.poolOf(opts.cfg || null, { devicePool: true, host: opts.host })
  } catch (e) {
    throw usage(`--simulator: ${e.message}`)
  }
  if (sp && sp.length) throw usage('--simulator cannot be combined with a device pool (deviceLease.pool)')
  const sim0 = opts.simStart || startSimulator
  return Promise.resolve(
    sim0({ cfg: opts.cfg, rootDir: opts.rootDir || process.cwd(), log: opts.simLog || (() => {}), seam: opts.simSeam }),
  ).then((sim) =>
    Promise.resolve()
      .then(() => start({ ...opts, _sim: sim, net: sim.net }))
      .catch(async (e) => {
        try {
          await sim.stop()
        } catch {
          /* best-effort */
        }
        throw e
      }),
  )
}

// Studio's own instrument hub lives inside the lease window (not with an explicitly passed opts.net): it starts when the
// lease is taken and stops when it is released. Returns the hub control, or null when there is none.
function attachHubControl({ sl, net, host, cfg, opts }) {
  // Pool mode: the hub is bound to one host at start, so none runs; the routes explain why instead of "no hub".
  const poolHubCtl = {
    started() {},
    stop() {},
    ready() {
      return Promise.resolve()
    },
    net() {
      return null
    },
    message() {
      return 'The instrument hub is not started when Studio uses a device pool (deviceLease.pool). Start Studio with --host <ip> to use the Network and State panels.'
    },
  }
  // The routes hold one controller for the life of the server; connecting to a device replaces what it delegates to
  // (a hub bound to the new host, started when the lease is taken), so no hub tied to an earlier host keeps serving.
  const make = (h, prior) => studioHub({ host: h, cfg, seam: opts.hubOpts || {}, log: (s) => sl.log(s), prior })
  let inner = sl.pool ? poolHubCtl : host ? make(host) : null
  let innerHost = host || null
  const hubCtl = net
    ? null
    : {
        started: (l) => inner && inner.started(l),
        stop: () => (inner ? inner.stop() : undefined),
        ready: () => (inner ? inner.ready() : Promise.resolve()),
        net: () => (inner ? inner.net() : null),
        message: () => (inner ? inner.message() : null),
        // A connect to `h`: keep a hub already bound to it, otherwise stop the old one and make one for `h`.
        rebind(h) {
          if (!h || (inner && innerHost === h)) return
          const old = inner
          const stopped = old ? Promise.resolve(old.stop()).catch(() => {}) : null
          if (old && old.dispose) old.dispose()
          inner = make(h, stopped)
          innerHost = h
          // The lease already held on `h` (a pool member Studio bound) is not taken again: start the hub for it now.
          if (sl.holding && sl.host === h) inner.started(sl.lease)
        },
      }
  if (hubCtl) {
    const gotLease = sl.gotLease.bind(sl)
    sl.gotLease = (l, how) => {
      gotLease(l, how)
      hubCtl.started(l)
    }
    const prevRelease = sl.onRelease
    sl.onRelease = (why) => {
      hubCtl.stop()
      prevRelease(why)
    }
  }
  return hubCtl
}

function releaseProfilingOnYield(sl, { getPerfSession, getPerfetto }) {
  // A running profiling session neither counts as activity nor holds the lease: when Studio yields (idle,
  // queued waiter, lost lease, released from the UI) the session is stopped cleanly and says why.
  sl.onRelease = (why) => {
    const perfSession = getPerfSession(),
      perfetto = getPerfetto()
    if (perfSession && perfSession.running) {
      perfSession.stop(`profiling stopped: Studio released the device (${why})`)
      sl.log(`[brighttest lease] studio stopped the profiling session (${why})`)
      sl.note(`profiling stopped: Studio released the device (${why})`)
    }
    // A Perfetto capture holds a WebSocket to the device: close it too (the stream goes quiet, the file is kept).
    // A capture waiting out a restart delay has no socket but would reconnect, so stop it as well.
    if (perfetto && (perfetto.tracing || perfetto.restarting)) {
      perfetto.stop().catch(() => {})
      sl.log(`[brighttest lease] studio stopped the Perfetto capture (${why})`)
      sl.note(`perfetto capture stopped: Studio released the device (${why})`)
    }
  }
}

// The route table: every Studio HTTP route as a table entry, one group per route file. `c` carries the server's state by
// reference or through getters and setters, so a request always reads the current device, screen, session and run.
function createRouteTable(c) {
  const { sl, sim, current, hostSource, rootDir, flowsRoot, cfg, opts, app, hubCtl, net, portFallback, port, runsDir } =
    c
  return routeTable
    .buildRoutes({ sendJson, leaseView: c.leaseView })
    .concat(feedRoutes.buildFeedRoutes({ sendJson, readBody, bridge: c.feedBridge, list: opts.feedList }))
    .concat(
      leaseSettingsRoutes.buildLeaseSettingsRoutes({
        sendJson,
        readBody,
        sl,
        sim,
        current,
        hostSource,
        rootDir,
        flowsRoot,
        cfg,
        opts,
        app,
        hubCtl,
        net,
        portFallback,
        port,
        publicDir: opts.publicDir || PUBLIC,
        serverPort: c.serverPort,
      }),
    )
    .concat(
      deviceRoutes.buildDeviceRoutes({
        sendJson,
        readBody,
        sim,
        sl,
        current,
        hostSource,
        app,
        hubCtl,
        flowsRoot,
        getDevice: c.getDevice,
        getActiveRun: c.getActiveRun,
        getBuilds: c.getBuilds,
        setDevice: c.setDevice,
        learnScreen: c.learnScreen,
        rememberStartupHost: c.rememberStartupHost,
        safeFlow: c.safeFlow,
      }),
    )
    .concat(
      liveRoutes.buildLiveRoutes({
        sendJson,
        readBody,
        current,
        net,
        cfg,
        app,
        hubCtl,
        getDevice: c.getDevice,
        getTree: c.getTree,
        getShot: c.getShot,
        ensureScreen: c.ensureScreen,
        treePayloads: c.treePayloads,
        getLastTree: c.getLastTree,
        setLastTree: c.setLastTree,
        getPerfSession: c.getPerfSession,
        statePaths,
        maskNodes,
        safeApp,
        agentLayers,
        maskAgent,
        isTransientTreeError,
      }),
    )
    .concat(
      runRoutes.buildRunRoutes({
        sendJson,
        readBody,
        sl,
        net,
        cfg,
        app,
        hubCtl,
        runsDir,
        getDevice: c.getDevice,
        ensureScreen: c.ensureScreen,
        getBuilds: c.getBuilds,
        getActiveRun: c.getActiveRun,
        setActiveRun: c.setActiveRun,
        runs,
        findRun,
        readRunStep,
        runFramePath,
        stepSummary,
        runFlowSSE,
        safeFlow: c.safeFlow,
        statePaths,
      }),
    )
    .concat(
      perfRoutes.buildPerfRoutes({
        sendJson,
        readBody,
        current,
        needDevice: c.needDevice,
        getPerfSession: c.getPerfSession,
        setPerfSession: c.setPerfSession,
        getPerfetto: c.getPerfetto,
        perfettoDir: c.perfettoDir,
        perfettoSummaryOpts: c.perfettoSummaryOpts,
        getSummaryPool: c.getSummaryPool,
        parseBsprof: c.parseBsprof,
        serveTraceDownload,
        readRawBody,
        sendBsprof,
        BSPROF_MAX_BYTES,
      }),
    )
    .concat(
      buildsTableRoutes.buildBuildsRoutes({
        getBuilds: c.getBuilds,
      }),
    )
    .concat(
      netRoutes.buildNetRoutes({
        sendJson,
        readRawBody,
        net,
        hubCtl,
        noHubMsg: sim ? SIM_NO_NET : null,
        streams: c.netStreams,
      }),
    )
    .concat(
      stateRoutes.buildStateRoutes({
        sendJson,
        maskAgent,
        net,
        hubCtl,
        readLayers: sim ? null : (o) => c.readLayers(o),
        extra: c.stateExtra,
      }),
    )
}

// The per-request listener: the host/origin guard, the lease gate handed to handlers, the simulator guard, then the route table
// (and the static UI when no route matched). Anything that throws is answered by failResponse.
function createRequestListener({ getServer, sl, sim, dispatchRoute, onWrite }) {
  return async (req, res) => {
    const denied = guardRequest(req, getServer().address().port)
    if (denied) return sendJson(res, denied.code, { error: denied.error })
    const url = new URL(req.url, 'http://localhost')
    const p = url.pathname
    // Every write-ish request counts before and after, so a tree read that overlapped it is never reused.
    const writes = req.method !== 'GET' && req.method !== 'HEAD' && typeof onWrite === 'function'
    if (writes) {
      onWrite()
      let done = false
      const after = () => {
        if (!done) {
          done = true
          onWrite()
        }
      }
      res.on('finish', after)
      res.on('close', after)
    }
    // Take (or confirm) the device lease before touching the device; 423 + status JSON when someone else has it.
    const gate = async (user) => {
      if (await sl.ensure({ user })) return true
      const info = await sl.info()
      sendJson(res, 423, { error: StudioLease.describe(info), code: 'LOCKED', lease: info })
      return false
    }
    try {
      if (sim && SIM_DEVICE_ONLY.test(p))
        return sendJson(res, 409, {
          error: 'This panel needs a device; start Studio with --host.',
          code: 'SIMULATOR_TARGET',
        })
      // The lease board: read-only, no lease gate, no device call on the request path. The reach probe runs
      // in the background at most once per interval per device; the board shows its last answer.
      if (await dispatchRoute(req, res, url, gate)) return
      serveStatic(res, p)
    } catch (e) {
      failResponse(res, e, (m) => sl.log(m))
    }
  }
}

function start(opts = {}) {
  if (opts.requireUi && !fs.existsSync(path.join(opts.publicDir || PUBLIC, 'index.html')))
    return Promise.reject(uiBuildError(opts.publicDir || PUBLIC))
  if (opts.simulator === true && !opts._sim) return startWithSimulator(opts)
  const sim = opts._sim || null
  const {
    port = 8700,
    app = null,
    rootDir = process.cwd(),
    flowsDir = null,
    cfg = null,
    leaseOpts = {},
    portFallback = null,
    perfettoOpts = {},
    perfettoSummaryOpts = {},
    net = null,
  } = opts
  const netStreams = new Set()
  const feedBridge = new FeedBridge({
    config: cfg && cfg.studio && cfg.studio.feed,
    ffmpegPath: opts.feedFfmpegPath,
    inputOverride: opts.feedInputOverride,
    listDevices: opts.feedList,
    dir: opts.feedDir,
    timings: opts.feedTimings,
    log: (m) => sl.log(m),
  })
  // deviceLease.pool with no --host: Studio binds one free pool member when it takes the lease (see ./lease.js).
  const pool = sim ? null : deviceCommand.poolOf(cfg, { devicePool: true, host: opts.host })
  if (pool && pool.length) {
    const bad = deviceCommand.poolPreflight(pool, opts)
    if (bad) throw new Error(bad.replace('--device any: ', ''))
  }
  const {
    host,
    password,
    cachedCount = 0,
  } = sim || (pool && pool.length) ? { host: null, password: null } : resolveStudioTarget(opts)
  // The active device can be (re)connected at runtime from the Devices page, so it's mutable.
  let device = host ? createDevice({ host, password }) : null
  const current = { host: host || null }
  // Where the target came from, for the Settings page: flag | env | dotenv | cache | connect (Devices page) | none.
  const hostSource = {
    value: opts.host ? 'flag' : host ? devices.resolveDevice({ cwd: rootDir }).source || 'unknown' : 'none',
    connected: false,
    model: null,
  }
  // The startup host is cached only after the first successful device-info read (an unreachable or mistyped
  // host must not become the cached "last device" the CLI lanes would then pick).
  let startupRemembered = !host
  const rememberStartupHost = (info) => {
    if (startupRemembered || current.host !== host) return
    startupRemembered = true
    devices.rememberDevice(host, password, info && info.model)
  }
  const flowsRoot = path.resolve(rootDir, flowsDir || 'flows')
  const runsDir = path.join(rootDir, '.brighttest', 'studio', 'runs')
  try {
    fs.mkdirSync(runsDir, { recursive: true })
  } catch {}
  loadRuns(runsDir) // restore persisted run history across restarts
  // Device lease: Studio holds it only while in use; see ./lease.js.
  let activeRun = null // { id, ac } of the run in flight (one at a time)
  const sl = new StudioLease({
    host,
    cfg,
    acquireOpts: leaseOpts.acquireOpts,
    now: leaseOpts.now,
    log: leaseOpts.log,
    pool,
    // A pool member was chosen: that is the device Studio talks to until it releases and picks again.
    onBind: (h) => {
      device = createDevice({ host: h, password: memberPassword(h, opts) })
      current.host = h
      screen = null
    },
  })
  const needDevice = () => {
    if (!device) throw Object.assign(new Error('no device connected'), { code: 'NO_DEVICE' })
    return device
  }
  // Independent coalesced lanes: the fast tree read never queues behind the slow screenshot. Fewer sgnodes
  // retries than the e2e default so a stale read fails fast and the next poll (≈300ms later) tries again.
  // Both lanes record their good reads so GET /api/state can reuse a very recent one (see ./tree-freshness.js).
  const treeClock = opts.treeClock || treeFreshness.monotonicNow
  const treeReuse = treeFreshness.createTreeReuse({ now: treeClock })
  const settle = treeFreshness.createSettle({ now: treeClock }) // every write counted below also restarts this window
  let localWriteGen = 0 // bumped before and after every non-GET/HEAD request: a read that overlapped a write is never reused
  const currentMark = () => {
    const h = net ? net.hub : hubCtl && hubCtl.net() ? hubCtl.net().hub : null
    return treeFreshness.makeMark({
      sessionId: h ? h.sessionId : null,
      lastSeq: h && h.log ? h.log.lastSeq : null,
      writeGen: localWriteGen,
    })
  }
  // A run or an install is changing the device: no tree read during one is reused (or recorded), and each ending
  // bumps the write counter so a read that straddled it is never reused either.
  const setActiveRun = (c) => {
    activeRun = c
    bumpWrites() // the UI starts runs with GET /api/run, which the request listener does not count as a write
  }
  const busy = () => !!activeRun || !!(builds && builds.active())
  const bumpWrites = () => {
    localWriteGen++
    settle.touch()
  }
  /** @param {() => *} read @param {(tree: *) => boolean} [canRecord] */
  const recordLane = (read, canRecord = () => true) =>
    treeFreshness.recordingRead({
      reuse: treeReuse,
      now: treeClock,
      read,
      host: () => current.host,
      mark: () => currentMark(),
      canRecord: (tree) => !busy() && canRecord(tree),
      settling: () => settle.settling(),
    })
  // The mirror lane may be handed a large tree another caller read earlier (serveCached), with no flag: only a
  // small tree is always a real read, so only a small tree is recorded from here.
  const mirrorRead = recordLane(
    () => sg.fetchTree(needDevice(), { retries: 3, backoffMs: 150, serveCached: true }),
    (tree) => sg.flatten(tree.roots).length <= sg.LARGE_TREE_NODES,
  )
  const getTree = coalesce(mirrorRead)
  // The inspector's own read: never a cached large tree, so an ack chip cannot be confirmed from a stale tree.
  const agentRead = recordLane(() => sg.fetchTree(needDevice(), { retries: 2, backoffMs: 150 }))
  const getAgentTree = coalesce(agentRead)
  // Agent layers for GET /api/state: a recent recorded tree when the rule allows, else a read. treeAgeMs is how long ago
  // the tree behind the layers started being read.
  const readLayers = async ({ fresh = false } = {}) => {
    const dbg = (m) => {
      if (process.env.BRIGHTTEST_DEBUG) sl.log(m)
    }
    const arrived = treeClock()
    if (!fresh && !busy() && !settle.settling(arrived)) {
      const hit = treeReuse.take({ host: current.host, mark: currentMark() })
      if (hit) {
        dbg(`state tree reused age=${hit.ageMs}ms`)
        return { ...agentLayers(hit.tree.roots), treeAgeMs: hit.ageMs }
      }
    }
    dbg('state tree read')
    let tree = await getAgentTree()
    // ?fresh=1 means a read that started after the request arrived: one already in flight when it came in may predate it.
    if (fresh) {
      const began = agentRead.startedAt(tree)
      if (began != null && began < arrived) tree = await getAgentTree()
    }
    const started = agentRead.startedAt(tree)
    return { ...agentLayers(tree.roots), treeAgeMs: started == null ? null : Math.max(0, treeClock() - started) }
  }
  const treePayloads = createTreePayloadCache()
  let lastTree = null // last good tree { tree, host, at } for stale answers when the render thread is busy
  const getShot = coalesce(() => needDevice().screenshot())

  // The UI coordinate space the overlay draws into, from the device's ui-resolution. Cached per device
  // (it can't change without a reconnect) and refreshed on /api/connect. Null until the first successful
  // read, in which case coords falls back to finding a full-screen node in the tree.
  let screen = null
  // The active (or last) profiling session; kept after stop so it can still be exported.
  let perfSession = null
  // Perfetto capture state (traces land under .brighttest/studio/profiling).
  const perfettoDir = profilingDir(rootDir)
  let perfetto = null
  // The capture is keyed by the selected device's ESN (its serial) so the enable survives a Studio restart,
  // and it re-enables and reopens the stream after a dropped connection (bounded, see perfetto.js).
  // perfettoOpts is a test seam (stateDir, restart timings).
  const getPerfetto = async () => {
    if (!perfetto || perfetto.host !== current.host) {
      let esn = null
      try {
        esn = (await needDevice().deviceCapabilities()).serial || null
      } catch {
        /* unreachable: no persistence */
      }
      if (perfetto && perfetto.host === current.host) return perfetto // a concurrent call built it first
      perfetto = new PerfettoCapture({
        host: current.host,
        channelId: app || 'dev',
        dir: perfettoDir,
        esn,
        autoRestart: true,
        ...perfettoOpts,
      })
    }
    return perfetto
  }
  releaseProfilingOnYield(sl, { getPerfSession: () => perfSession, getPerfetto: () => perfetto })
  const hubCtl = attachHubControl({ sl, net, host, cfg, opts })
  // opts.treeSeam: a test hook that hands back the write counter and the paths that bump it without an HTTP write.
  if (typeof opts.treeSeam === 'function')
    opts.treeSeam({ writeGen: () => localWriteGen, gotLease: (l, how) => sl.gotLease(l, how), setActiveRun })
  // Another holder may have driven the device while Studio did not hold the lease: forget any stored tree.
  const gotLeaseWithHub = sl.gotLease.bind(sl)
  sl.gotLease = (l, how) => {
    treeReuse.clear()
    bumpWrites() // a read in flight across a release and re-acquire must not be stored
    gotLeaseWithHub(l, how)
  }
  // One lease board view (with its shared reach prober) per Studio server, made on the first request, closed with the server.
  let boardView = null
  const leaseView = () => {
    if (!boardView) {
      const ao = leaseOpts.acquireOpts || {}
      boardView = deviceLeaseView.createView({
        dir: ao.dir,
        env: process.env,
        cfg,
        now: leaseOpts.now,
        prober: (leaseOpts.createProber || deviceLeaseView.createProber)(),
      })
    }
    return boardView
  }
  const stateExtra = { rootDir, actionSnaps: new Map(), hubRead: !!sim, simState: sim ? () => sim.info().state : null }
  const dispatchRoute = routeTable.createDispatcher(
    createRouteTable({
      sl,
      sim,
      current,
      hostSource,
      rootDir,
      flowsRoot,
      cfg,
      opts,
      app,
      hubCtl,
      net,
      portFallback,
      port,
      runsDir,
      perfettoDir,
      perfettoSummaryOpts,
      netStreams,
      feedBridge,
      stateExtra,
      leaseView,
      treePayloads,
      serverPort: () => /** @type {import('net').AddressInfo} */ (server.address()).port, // a TCP server: never a pipe path
      getDevice: () => device,
      setDevice: (d) => {
        device = d
        screen = null
      },
      learnScreen: (info) => learnScreen(info),
      rememberStartupHost: (info) => rememberStartupHost(info),
      safeFlow: (rel, requireYaml) => safeFlow(rel, requireYaml),
      getTree: () => getTree(),
      getAgentTree: () => getAgentTree(),
      readLayers: (o) => readLayers(o),
      getShot: () => getShot(),
      ensureScreen: () => ensureScreen(),
      needDevice: () => needDevice(),
      getLastTree: () => lastTree,
      setLastTree: (t) => {
        lastTree = t
      },
      getPerfSession: () => perfSession,
      setPerfSession: (s) => {
        perfSession = s
      },
      getPerfetto: () => getPerfetto(),
      getActiveRun: () => activeRun,
      setActiveRun,
      getBuilds: () => builds,
      getSummaryPool: () => summaryPool,
      parseBsprof: (buf) => parseBsprof(buf),
    }),
  )
  const closeLeaseView = () => {
    if (boardView) {
      try {
        boardView.close()
      } catch {
        /* ignore */
      }
      boardView = null
    }
  }
  const leaseTimer = setInterval(() => sl.tick(), leaseOpts.tickMs || 1000)
  if (leaseTimer.unref) leaseTimer.unref()
  const learnScreen = (info) => {
    screen = coords.screenFromUiResolution(info && info.uiResolution) || screen
  }
  const ensureScreen = async () => {
    if (screen || !device) return screen
    try {
      const info = await device.deviceInfo()
      learnScreen(info)
      rememberStartupHost(info)
    } catch {
      /* fall back to the tree heuristic */
    }
    return screen
  }

  // Resolve a client-supplied flow path against flowsRoot; refuse anything escaping it (path traversal).
  const safeFlow = (rel, requireYaml) => {
    const full = path.resolve(flowsRoot, rel || '')
    if (full !== flowsRoot && !full.startsWith(flowsRoot + path.sep)) {
      throw Object.assign(new Error('path outside flows dir'), { code: 'EPATH' })
    }
    if (requireYaml && !/\.e2e\.ya?ml$/i.test(full)) {
      throw Object.assign(new Error('only *.e2e.yaml files can be saved'), { code: 'EPATH' })
    }
    return full
  }

  const summaryPool = createSummaryPool()
  const parseBsprof = (buf) => (opts.bsprofParse || ((b) => bsprof.parseIsolated(b, { pool: summaryPool })))(buf) // opts.bsprofParse: test seam
  // Studio Builds routes (STUDIO-BUILDS-T3): the store, upload, install job and the device's dev channel.
  const builds = buildsRoutes.create({
    cfg,
    rootDir,
    sl,
    seams: opts.buildsOpts || {},
    d: {
      sim: () => !!sim,
      device: () => device,
      host: () => current.host,
      hasTarget: () => !!device || !!sl.pool,
      password: () =>
        current.host && current.host === host && password
          ? password
          : current.host
            ? memberPassword(current.host, opts)
            : null,
      activeRun: () => activeRun,
      onActiveChange: () => bumpWrites(),
      leaseDir: (leaseOpts.acquireOpts || {}).dir,
    },
  })
  const server = http.createServer(
    createRequestListener({
      getServer: () => server,
      sl,
      sim,
      dispatchRoute,
      onWrite: bumpWrites,
    }),
  )
  const removeGuards =
    opts.processGuards === false
      ? () => {}
      : installProcessGuards({
          ...(opts.processGuardOpts || {}),
          log: (m) => sl.log(m),
          release: () => sl.release('studio crashed'),
        })

  return listenOnPorts({
    server,
    ports: [port, ...(portFallback || [])],
    sl,
    app,
    host,
    hubCtl,
    sim,
    net,
    cfg,
    opts,
    cachedCount,
    builds,
    summaryPool,
    netStreams,
    feedBridge,
    getDevice: () => device,
    closeLeaseView,
    removeGuards,
    leaseTimer,
  })
}

// Bind the first free port of `ports` (one port when --port was given), wire the server's close to the cleanup of everything
// it owns, and resolve with the listening server. A port in use by another process fails fast with an error naming that process.
function listenOnPorts(c) {
  const {
    server,
    ports,
    sl,
    app,
    host,
    hubCtl,
    sim,
    net,
    cfg,
    opts,
    cachedCount,
    builds,
    summaryPool,
    netStreams,
    feedBridge,
    getDevice,
    closeLeaseView,
    removeGuards,
    leaseTimer,
  } = c
  return new Promise((resolve, reject) => {
    const closeServer = server.close.bind(server)
    server.close = (...a) => {
      builds.close()
      summaryPool.terminateAll()
      closeLeaseView()
      return closeServer(...a)
    }
    server.on('close', () => {
      removeGuards()
      summaryPool.terminateAll()
      closeLeaseView()
      clearInterval(leaseTimer)
      for (const stop of [...netStreams]) stop()
      feedBridge.close().catch(() => {})
      sl.cancel()
      sl.release('studio stopped')
      if (hubCtl) hubCtl.stop()
      if (sim) sim.stop()
    })
    const tryPort = (i) => {
      const onError = (e) => {
        server.removeListener('listening', onListening)
        if (e.code === 'EADDRINUSE' && i + 1 < ports.length) return tryPort(i + 1)
        clearInterval(leaseTimer)
        if (e.code === 'EADDRINUSE') {
          const who = portHolder(ports[i])
          const tried = ports.length > 1 ? `ports ${ports[0]}-${ports[ports.length - 1]} are` : `port ${ports[i]} is`
          const err = Object.assign(
            new Error(`${tried} in use${who ? ` (port ${ports[i]}: ${who})` : ''}; pass a free one with --port <n>`),
            { code: 'EADDRINUSE', port: ports[i], holder: who },
          )
          return reject(err)
        }
        reject(e)
      }
      const onListening = async () => {
        server.removeListener('error', onError)
        sl.port = /** @type {import('net').AddressInfo} */ (server.address()).port
        if (app && (getDevice() || sl.pool)) {
          if (await sl.ensure({ user: true })) {
            if (hubCtl) await hubCtl.ready()
            getDevice()
              .launch(app, {})
              .catch(() => {})
          } else
            sl.log(
              `[brighttest lease] ${host || 'every pool device'} is in use; not launching ${app} (see brighttest device status)`,
            )
        }
        if (sim) server.sim = sim
        server.feedBridge = feedBridge
        sweepLeftovers({ dir: opts.feedDir, log: (m) => sl.log(m) }).catch(() => {})
        if (cfg && cfg.studio && cfg.studio.feedWarning) sl.log(`[brighttest studio] ${cfg.studio.feedWarning}`)
        if (cachedCount > 1)
          server.cachedNotice = `${cachedCount} cached devices; pick one in the Devices tab or pass --host <ip>`
        if (!net || sim)
          server.hubNotice = hubNotice({
            host,
            cfg,
            env: (opts.hubOpts && opts.hubOpts.env) || process.env,
            pool: !!sl.pool,
            sim: !!sim,
          })
        resolve(server)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(ports[i], '127.0.0.1')
    }
    tryPort(0)
  })
}

// Which process listens on a local TCP port ("pid 123 (node)"), from the OS; null when unknown.
function portHolder(port) {
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 3000 })
      const line = (r.stdout || '').split(/\r?\n/).find((l) => new RegExp(`:${port}\\s+\\S+\\s+LISTENING`).test(l))
      const pid = line && line.trim().split(/\s+/).pop()
      return pid ? `pid ${pid}` : null
    }
    const r = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc'], { encoding: 'utf8', timeout: 3000 })
    const pid = /^p(\d+)/m.exec(r.stdout || '')
    const cmd = /^c(.+)$/m.exec(r.stdout || '')
    return pid ? `pid ${pid[1]}${cmd ? ` (${cmd[1]})` : ''}` : null
  } catch {
    return null
  }
}

module.exports = {
  memberPassword,
  hubNotice,
  start,
  coalesce,
  portHolder,
  resolveStudioTarget,
  _test: {
    failResponse,
    installProcessGuards,
    serveTraceDownload,
    maskPublished,
    maskNodes,
    maskStep,
    maskAgent,
    studioHub,
  },
}
