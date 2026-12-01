'use strict'
// The lease and settings routes of the Studio server, moved out of its request router with their behavior unchanged:
// same statuses, headers and body shapes (including the bare {error} bodies). None of them takes the lease gate.
// Everything the handlers need comes in through `deps`; values that change while Studio runs are passed as the live
// object or a function so a request always reads the current one.

const fs = require('fs')
const path = require('path')
const deviceLease = require('../../device-lease')
const studioSettings = require('../settings')
const doctor = require('../../doctor')
const envWriter = require('../../env-writer')
const devices = require('../../devices')
const { StudioLease } = require('../lease')
const { defineRoute } = require('./table')

// /api/lease answered every method before the table existed, so it is registered for each method a client can send.
const LEASE_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']

// deps: sendJson, readBody, sl (the Studio lease), sim, current ({host}), hostSource, settings inputs
// (rootDir, flowsRoot, cfg, app, opts, hubCtl, net, portFallback, port, publicDir), serverPort() -> bound port.
function buildLeaseSettingsRoutes(deps) {
  const {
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
    publicDir,
    serverPort,
  } = deps

  const lease = async (req, res) => {
    if (req.method === 'POST') {
      const body = await readBody(req)
      const { action } = body
      if (action === 'acquire' && body.wait != null && body.wait !== 0 && body.wait !== '0') {
        // Long-poll: 200 once Studio holds the device, 423 + status when the wait ends first; capped at deviceLease.wait.
        let waitMs
        try {
          waitMs = deviceLease.parseDuration(body.wait)
        } catch (e) {
          return sendJson(res, 400, { error: e.message, code: 'BAD_WAIT' })
        }
        if (waitMs > sl.settings.waitMs)
          return sendJson(res, 400, {
            error: `wait ${body.wait} is longer than the limit (deviceLease.wait, ${deviceLease.formatDuration(sl.settings.waitMs)})`,
            code: 'BAD_WAIT',
          })
        const gone = new AbortController()
        const onClose = () => {
          if (!res.writableEnded) gone.abort()
        }
        res.on('close', onClose)
        let ok
        try {
          ok = await sl.acquireWithin(waitMs, { signal: gone.signal })
        } finally {
          res.off('close', onClose)
        }
        if (gone.signal.aborted) return
        const info = await sl.info()
        return ok
          ? sendJson(res, 200, info)
          : sendJson(res, 423, { error: StudioLease.describe(info), code: 'LOCKED', lease: info })
      }
      if (action === 'acquire') {
        if (!(await sl.ensure({ user: true }))) sl.takeOver()
      } else if (action === 'release') {
        sl.release('released from the UI')
        sl.yielded = true
      } else return sendJson(res, 400, { error: 'action must be "acquire" or "release"' })
    }
    return sendJson(res, 200, await sl.info())
  }

  // Settings page: read-only and masked; no device call, no lease. Test connection reads device-info only.
  const settings = (_req, res) =>
    sendJson(
      res,
      200,
      studioSettings.buildSettings({
        rootDir,
        flowsRoot,
        cfg,
        host: current.host,
        hostSource: hostSource.value,
        connected: hostSource.connected,
        model: hostSource.model,
        flagPassword: opts.password,
        sim,
        pool: sl.pool,
        poolHosts: sl.pool || [],
        port: serverPort(),
        portFallback: portFallback && serverPort() !== port,
        app,
        hubCtl,
        hubNet: net || (hubCtl && hubCtl.net()),
        hubEnv: (opts.hubOpts && opts.hubOpts.env) || process.env,
        holding: sl.holding,
        uiBuilt: fs.existsSync(path.join(publicDir, 'index.html')),
      }),
    )

  const settingsCheck = async (_req, res) => {
    if (sim)
      return sendJson(res, 409, {
        error: 'The target is the simulator: there is no device to check.',
        code: 'SIMULATOR_TARGET',
      })
    if (!current.host)
      return sendJson(res, 409, {
        error: 'No device is selected: connect one on the Devices page or start Studio with --host.',
        code: 'NO_DEVICE',
      })
    const r = await doctor.inspectDevice(current.host, devices.resolveEcpPort(null), opts.doctorDeps || {})
    const { serial, ...safe } = r
    void serial // never the serial
    return sendJson(res, 200, safe)
  }

  // Save as project default: writes ROKU_HOST to <rootDir>/.env through the shared writer. Only the current target or a
  // cached device may be saved; the running target is not changed. Never reads or writes a password.
  const settingsHost = async (req, res) => {
    const { host: h } = await readBody(req)
    if (typeof h !== 'string' || !envWriter.validHost(h))
      return sendJson(res, 400, {
        error: 'host must be one bare IPv4 address or host name (no port, password or list)',
        code: 'BAD_HOST',
      })
    if (h !== current.host && !devices.cachedDevices().some((d) => d.host === h))
      return sendJson(res, 403, {
        error: 'only the current device or a cached device can be saved as the project default',
        code: 'HOST_NOT_ALLOWED',
      })
    try {
      return sendJson(res, 200, envWriter.writeProjectHost(rootDir, h))
    } catch (e) {
      return sendJson(res, 500, { error: `could not write .env: ${e.message}` })
    }
  }

  return [
    ...LEASE_METHODS.map((method) => defineRoute({ method, path: '/api/lease', gate: 'none', handler: lease })),
    defineRoute({ method: 'GET', path: '/api/settings', gate: 'none', handler: settings }),
    defineRoute({ method: 'POST', path: '/api/settings/check', gate: 'none', handler: settingsCheck }),
    defineRoute({ method: 'POST', path: '/api/settings/host', gate: 'none', handler: settingsHost }),
  ]
}

module.exports = { buildLeaseSettingsRoutes, LEASE_METHODS }
