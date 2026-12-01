'use strict'
// The live-device routes of the Studio server (tree, screenshot, keypress, launch), moved out of its request router with
// their behavior unchanged: the same lease gates, statuses, headers and body shapes (the 503 retryable tree body
// included). Errors a handler throws still reach the router's catch, which answers them as before. Everything the
// handlers need comes in through `deps`; the device, the last good tree and the profiling session change while Studio
// runs, so they are read and written through functions.

const coords = require('../coords')
const appstate = require('../../e2e/appstate')
const { defineRoute } = require('./table')
const { LEASE_METHODS } = require('./lease-settings')

// deps: sendJson, readBody, current ({host}), net, cfg, app, hubCtl, getDevice() -> the current device or null,
// getTree(), getShot(), ensureScreen(), treePayloads (the tree payload cache), getLastTree(), setLastTree(entry),
// getPerfSession() -> the profiling session or null, and the module helpers statePaths, maskNodes, safeApp,
// agentLayers, maskAgent, isTransientTreeError.
function buildLiveRoutes(deps) {
  const {
    sendJson,
    readBody,
    current,
    net,
    cfg,
    app,
    hubCtl,
    getDevice,
    getTree,
    getShot,
    ensureScreen,
    treePayloads,
    getLastTree,
    setLastTree,
    getPerfSession,
    statePaths,
    maskNodes,
    safeApp,
    agentLayers,
    maskAgent,
    isTransientTreeError,
  } = deps

  const tree = async (_req, res, url) => {
    const maskPaths = (net && net.redactPaths) || statePaths(cfg)
    const build = async (tree) => {
      const proj = coords.project(tree.roots, {
        screen: await ensureScreen(),
        layout: appstate.extractLayoutHints(tree.roots),
      })
      return {
        ...proj,
        nodes: maskNodes(proj.nodes, maskPaths),
        appState: safeApp(tree.roots, maskPaths),
        agent: (() => {
          try {
            return maskAgent(agentLayers(tree.roots), maskPaths)
          } catch {
            return { present: true, seq: null, error: 'unreadable', code: null, layers: {}, truncated: [] }
          }
        })(),
        // Dropped-tag notes from the tree read, same shape as the e2e output (array of strings); absent when none.
        ...(tree.warnings && tree.warnings.length ? { warnings: tree.warnings } : {}),
      }
    }
    const built = async (tree) => treePayloads.get(tree, await ensureScreen(), build)
    const have = url.searchParams.get('have')
    let t
    try {
      t = await getTree()
    } catch (e) {
      if (process.env.BRIGHTTEST_DEBUG)
        console.error(
          `[studio] /api/tree read failed: code=${e.code || e.cause?.code || e.name || 'none'} ${e.message}`,
        )
      if (!isTransientTreeError(e)) throw e
      const last = getLastTree()
      if (last && last.host === current.host) {
        // Fresh trees carry no `stale` key; only a served-from-cache tree has stale:true + staleSince.
        return sendJson(res, 200, { ...(await built(last.tree)).payload, stale: true, staleSince: last.at })
      }
      res.setHeader('Retry-After', '1')
      return sendJson(res, 503, { error: e.message, code: e.code || null, retryable: true })
    }
    setLastTree({ tree: t, host: current.host, at: new Date().toISOString() })
    const out = await built(t)
    // The client already holds this exact payload: a tiny answer, no serialisation.
    if (have && have === out.rev) return sendJson(res, 200, { unchanged: true, rev: out.rev })
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    return res.end(out.body)
  }

  const screenshot = async (_req, res) => {
    const shot = await getShot()
    res.writeHead(200, { 'Content-Type': shot.ext === 'png' ? 'image/png' : 'image/jpeg', 'Cache-Control': 'no-store' })
    return res.end(shot.buffer)
  }

  const keypress = async (req, res) => {
    const { key, count } = await readBody(req)
    // A remote press during a live profiling session becomes a chart marker, so CPU/memory spikes
    // line up with what the operator did.
    const perfSession = getPerfSession()
    if (perfSession && perfSession.running) perfSession.mark(`key: ${key}`)
    await getDevice().keypressSeq(String(key), Number(count) || 1)
    return sendJson(res, 200, { ok: true })
  }

  const launch = async (req, res) => {
    const { app: appId, contentId, mediaType } = await readBody(req)
    if (hubCtl) await hubCtl.ready()
    await getDevice().launch(appId || app || 'dev', contentId ? { contentId, mediaType } : {})
    return sendJson(res, 200, { ok: true })
  }

  // The tree and screenshot routes answered every method before the table existed, so they are registered for each
  // method a client can send; keypress and launch answered POST only.
  const anyMethod = (p, gate, handler) => LEASE_METHODS.map((method) => defineRoute({ method, path: p, gate, handler }))
  return [
    ...anyMethod('/api/tree', 'read', tree),
    ...anyMethod('/api/screenshot', 'read', screenshot),
    defineRoute({ method: 'POST', path: '/api/keypress', gate: 'write', handler: keypress }),
    defineRoute({ method: 'POST', path: '/api/launch', gate: 'write', handler: launch }),
  ]
}

module.exports = { buildLiveRoutes }
