'use strict'
// The device and flow-file routes of the Studio server, moved out of its request router with their behavior unchanged:
// same statuses, headers and body shapes (including the bare {error} bodies). None of them takes the lease gate; the
// simulator guard in front of the table still applies. Everything the handlers need comes in through `deps`; the
// device and screen change while Studio runs, so they are read and written through functions.

const fs = require('fs')
const path = require('path')
const devices = require('../../devices')
const deviceInstalled = require('../../device-installed')
const flowLib = require('../../e2e/flow')
const { STEP_CATALOG } = require('../../e2e/step-catalog')
const { createDevice } = require('../../e2e/ecp')
const { defineRoute } = require('./table')
const { LEASE_METHODS } = require('./lease-settings')

// deps: sendJson, readBody, sim, sl (the Studio lease), current ({host}), hostSource, app, hubCtl, flowsRoot,
// getDevice() -> the current device or null, getActiveRun() -> the run in flight or null, getBuilds() -> the build store (active() names an install in flight), setDevice(device) (also forgets the cached screen size),
// learnScreen(info), rememberStartupHost(info), safeFlow(rel, requireYaml).
function buildDeviceRoutes(deps) {
  const {
    sendJson,
    readBody,
    sim,
    sl,
    current,
    hostSource,
    app,
    hubCtl,
    flowsRoot,
    getDevice,
    getActiveRun,
    getBuilds,
    setDevice,
    learnScreen,
    rememberStartupHost,
    safeFlow,
  } = deps

  // The installed-build record from the lease dir (null when absent: an old device or an install outside brighttest).
  const installedOf = () => {
    try {
      const e = deviceInstalled.readInstalled({
        keys: deviceInstalled.keysForHost(current.host, devices.resolveEcpPort(null)),
      })
      return e ? { ...e, text: deviceInstalled.describeInstalled(e) } : null
    } catch {
      return null
    }
  }

  const device = async (_req, res) => {
    if (sim) return sendJson(res, 200, { connected: true, target: 'simulator', ...sim.info() })
    const dev = getDevice()
    if (!dev) return sendJson(res, 200, { connected: false })
    try {
      const info = await dev.deviceInfo()
      learnScreen(info)
      rememberStartupHost(info)
      return sendJson(res, 200, { connected: true, host: current.host, ...info, installed: installedOf() })
    } catch (e) {
      return sendJson(res, 200, { connected: false, host: current.host, error: e.message, installed: installedOf() })
    }
  }

  const discover = async (_req, res) => sendJson(res, 200, await devices.discover({ timeoutMs: 3500 }))

  const cached = (_req, res) => sendJson(res, 200, devices.cachedDevices())

  // Switching the device under a running flow or an install would send its steps to the new one: refuse and leave
  // the work alone. Answers true when it refused.
  const refuseWhileBusy = (res) => {
    if (getActiveRun && getActiveRun()) {
      sendJson(res, 409, {
        error: 'a run is in progress; stop it before connecting to a device',
        code: 'RUN_IN_PROGRESS',
      })
      return true
    }
    const builds = getBuilds && getBuilds()
    if (builds && builds.active()) {
      sendJson(res, 409, {
        error: 'a build install is in progress; wait for it before connecting to a device',
        code: 'INSTALL_IN_PROGRESS',
      })
      return true
    }
    return false
  }

  const connect = async (req, res) => {
    const { host: h, password: pw } = await readBody(req)
    if (!h) return sendJson(res, 400, { error: 'host required' })
    if (refuseWhileBusy(res)) return
    const secret = pw || devices.cachedPassword(h)
    const cand = createDevice({ host: h, password: secret })
    try {
      const info = await cand.deviceInfo()
      if (refuseWhileBusy(res)) return // a run or install may have started while the device answered
      setDevice(cand)
      current.host = h
      if (hubCtl && hubCtl.rebind) hubCtl.rebind(h)
      learnScreen(info)
      devices.rememberDevice(h, secret, info.model)
      sl.setHost(h)
      hostSource.value = 'connect'
      hostSource.connected = true
      hostSource.model = info.model || null
      if (app && (await sl.ensure({ user: true }))) {
        if (hubCtl) await hubCtl.ready()
        getDevice()
          .launch(app, {})
          .catch(() => {})
      }
      return sendJson(res, 200, { connected: true, host: h, ...info })
    } catch (e) {
      return sendJson(res, 400, { error: `could not reach ${h}: ${e.message}` })
    }
  }

  const steps = (_req, res) => sendJson(res, 200, { steps: STEP_CATALOG })

  const flows = (_req, res) => {
    let files = []
    try {
      files = flowLib.collectFlowFiles([flowsRoot])
    } catch {
      /* dir may not exist yet */
    }
    return sendJson(res, 200, {
      dir: flowsRoot,
      files: files.map((f) => ({ name: path.basename(f), rel: path.relative(flowsRoot, f) })),
    })
  }

  const flowRead = (_req, res, url) => {
    const rel = url.searchParams.get('file')
    const text = fs.readFileSync(safeFlow(rel), 'utf8')
    return sendJson(res, 200, { rel, text })
  }

  const flowSave = async (req, res) => {
    const { file: rel, text } = await readBody(req)
    const full = safeFlow(rel, true)
    try {
      flowLib.parseFlow(String(text))
    } catch (e) {
      return sendJson(res, 400, { error: e.message })
    }
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, String(text))
    return sendJson(res, 200, { ok: true, rel: path.relative(flowsRoot, full) })
  }

  // These three answered every method before the table existed, so they are registered for each method a client can send.
  const anyMethod = (p, handler) =>
    LEASE_METHODS.map((method) => defineRoute({ method, path: p, gate: 'none', handler }))
  return [
    ...anyMethod('/api/device', device),
    ...anyMethod('/api/discover', discover),
    ...anyMethod('/api/cached', cached),
    defineRoute({ method: 'POST', path: '/api/connect', gate: 'none', handler: connect }),
    defineRoute({ method: 'GET', path: '/api/steps', gate: 'none', handler: steps }),
    ...anyMethod('/api/flows', flows),
    defineRoute({ method: 'GET', path: '/api/flow', gate: 'none', handler: flowRead }),
    defineRoute({ method: 'POST', path: '/api/flow', gate: 'none', handler: flowSave }),
  ]
}

module.exports = { buildDeviceRoutes }
