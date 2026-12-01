'use strict'
// The run routes of the Studio server (run, run/stop, the run list and one run, trace frame), moved out of its request
// router with their behavior unchanged: the same statuses, headers and body shapes (bare {error} bodies, the run SSE
// stream, plain-text 404s). /api/run takes the lease itself, after it has reserved the one run slot, so it is registered
// ungated and uses the `gate` the dispatcher hands to handlers. The run history (the runs list and its step files) stays
// with the server module; the handlers reach it through `deps`. The run in flight and the builds store change while
// Studio runs, so they are read and written through functions.

const fs = require('fs')
const { defineRoute } = require('./table')
const { LEASE_METHODS } = require('./lease-settings')

// deps: sendJson, readBody, sl (the Studio lease), net, cfg, app, hubCtl, runsDir, getDevice() -> the current device or
// null, ensureScreen(), getBuilds() -> the builds routes ({active()}), getActiveRun() / setActiveRun(ctl) for the run in
// flight ({id, ac} or null), and the module helpers runs (the history array), findRun, readRunStep, runFramePath,
// stepSummary, runFlowSSE, safeFlow, statePaths.
function buildRunRoutes(deps) {
  const {
    sendJson,
    readBody,
    sl,
    net,
    cfg,
    app,
    hubCtl,
    runsDir,
    getDevice,
    ensureScreen,
    getBuilds,
    getActiveRun,
    setActiveRun,
    runs,
    findRun,
    readRunStep,
    runFramePath,
    stepSummary,
    runFlowSSE,
    safeFlow,
    statePaths,
  } = deps

  const stop = async (req, res) => {
    // No lease gate: stopping never touches the device. The run keeps the lease.
    const { runId } = await readBody(req)
    const activeRun = getActiveRun()
    if (!activeRun || activeRun.id == null || Number(runId) !== activeRun.id)
      return sendJson(res, 409, { error: 'no such run is active', code: 'NOT_RUNNING' })
    activeRun.ac.abort('stopped by user')
    return sendJson(res, 200, { ok: true, stopping: true })
  }

  const run = async (_req, res, url, gate) => {
    const device = getDevice()
    if (!device) return sendJson(res, 400, { error: 'no device connected' })
    // One run at a time per Studio: the reservation is taken before any await so two requests cannot both pass.
    const active = getActiveRun()
    if (active)
      return sendJson(res, 409, { error: 'a run is already in progress', code: 'RUN_IN_PROGRESS', runId: active.id })
    const builds = getBuilds()
    if (builds.active())
      return sendJson(res, 409, {
        error: 'a build install is in progress',
        code: 'INSTALL_IN_PROGRESS',
        jobId: builds.active().jobId,
      })
    const ctl = { id: null, ac: new AbortController() }
    setActiveRun(ctl)
    try {
      if (!(await gate(true))) return
      const rel = url.searchParams.get('file')
      const scr = await ensureScreen()
      // Studio's own hub (or the explicit opts.net), as the state and net routes take it; pool mode / no token: none.
      let runNet = net
      if ((!runNet || !runNet.hub) && hubCtl) {
        await hubCtl.ready()
        runNet = hubCtl.net()
      }
      const hubInfo = { net: runNet, cfg, message: hubCtl ? () => hubCtl.message() : null }
      // The browser closed the stream (tab closed, reload, network): stop the run, as Stop does.
      res.on('close', () => {
        if (!res.writableFinished) ctl.ac.abort('client disconnected')
      })
      if (res.destroyed) ctl.ac.abort('client disconnected') // it closed while we were setting up
      return await sl.during((leaseSignal) =>
        runFlowSSE({
          res,
          full: safeFlow(rel),
          rel,
          device,
          app,
          runsDir,
          screen: scr,
          signal: AbortSignal.any([leaseSignal, ctl.ac.signal]),
          maskPaths: (net && net.redactPaths) || statePaths(cfg),
          hubInfo,
          ctl,
        }),
      )
    } finally {
      if (getActiveRun() === ctl) setActiveRun(null)
    }
  }

  const list = async (_req, res) =>
    sendJson(
      res,
      200,
      runs
        .slice()
        .reverse()
        .map((r) => ({
          id: r.id,
          flow: r.flow,
          startedAt: r.startedAt,
          ok: r.ok,
          total: r.steps.length,
          passed: r.steps.filter((s) => s.status === 'pass').length,
          failed: r.steps.filter((s) => s.status === 'fail').length,
          ...(r.stopped ? { stopped: true } : {}),
        })),
    )

  const one = async (_req, res, url) => {
    const r = findRun(Number(url.pathname.slice('/api/runs/'.length)))
    if (!r) {
      res.writeHead(404)
      return res.end('no run')
    }
    const redact = (net && net.redactPaths) || statePaths(cfg)
    const want = url.searchParams.get('step')
    if (want != null) {
      // one step on demand, masked with the redact paths in force now
      const st = readRunStep(runsDir, r, Number(want), redact)
      if (!st) {
        res.writeHead(404)
        return res.end('no step')
      }
      return sendJson(res, 200, st)
    }
    return sendJson(res, 200, {
      id: r.id,
      flow: r.flow,
      startedAt: r.startedAt,
      ok: r.ok,
      steps: r.steps.map((st) => {
        const { nodesFile, legacyNodes, ...pub } = st
        return stepSummary(pub)
      }),
    }) // summary only; nodes and appState come per step
  }

  const frame = async (_req, res, url) => {
    const step = Number(url.searchParams.get('step'))
    const rid = Number(url.searchParams.get('run')) || (runs.length ? runs[runs.length - 1].id : 0)
    try {
      const buf = fs.readFileSync(runFramePath(runsDir, rid, step))
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' })
      return res.end(buf)
    } catch {
      res.writeHead(404)
      return res.end('no frame')
    }
  }

  // These answered every method before the table existed; stop answered POST only. `/api/runs/<id>` matches by prefix.
  const anyMethod = (p, handler, extra = {}) =>
    LEASE_METHODS.map((method) => defineRoute({ method, path: p, gate: 'none', handler, ...extra }))
  return [
    defineRoute({ method: 'POST', path: '/api/run/stop', gate: 'none', handler: stop }),
    ...anyMethod('/api/run', run),
    ...anyMethod('/api/runs', list),
    ...anyMethod('/api/runs/', one, { prefix: true }),
    ...anyMethod('/api/trace/frame', frame),
  ]
}

module.exports = { buildRunRoutes }
