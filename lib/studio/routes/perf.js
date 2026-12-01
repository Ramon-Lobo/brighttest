'use strict'
// The profiling routes of the Studio server (/api/perf/*: sampling sessions, the texture inventory, the debug console,
// Perfetto capture and trace summary/download, and the .bsprof import and device pull), moved out of its request router
// with their behavior unchanged: the same gates, statuses, headers and body shapes (bare {error} bodies, 413 for an
// oversized .bsprof). Routes that answered every method before the table existed still do. Handlers that check the
// device before taking the lease (console, Perfetto, bsprof pull) are registered ungated and use the `gate` the
// dispatcher hands them. The session and the Perfetto capture change while Studio runs, so they are reached through
// functions.

const perf = require('../perf')
const sgdebug = require('../sgdebug')
const perfettoState = require('../perfetto-state')
const { resolveTraceFile } = require('../perfetto')
const { summarizeIsolated } = require('../perfetto-summary-run')
const { defaultQueue } = require('../../e2e/ecpq')
const { queueKey } = require('../../e2e/ecp')
const { defineRoute } = require('./table')
const { LEASE_METHODS } = require('./lease-settings')

// deps: sendJson, readBody, current (the host holder), needDevice() -> the device or throws NO_DEVICE,
// getPerfSession() / setPerfSession(s), getPerfetto() -> the Perfetto capture, perfettoDir, perfettoSummaryOpts,
// getSummaryPool(), parseBsprof(buf), and the module helpers serveTraceDownload, readRawBody, sendBsprof, BSPROF_MAX_BYTES.
function buildPerfRoutes(deps) {
  const {
    sendJson,
    readBody,
    current,
    needDevice,
    getPerfSession,
    setPerfSession,
    getPerfetto,
    perfettoDir,
    perfettoSummaryOpts,
    getSummaryPool,
    parseBsprof,
    serveTraceDownload,
    readRawBody,
    sendBsprof,
    BSPROF_MAX_BYTES,
  } = deps

  const start = async (req, res) => {
    const { intervalMs } = await readBody(req)
    if (getPerfSession()) getPerfSession().stop()
    setPerfSession(new perf.PerfSession(needDevice(), { intervalMs }).start())
    const s = getPerfSession()
    return sendJson(res, 200, { ok: true, startedAt: s.startedAt, intervalMs: s.intervalMs })
  }

  const stop = async (_req, res) => {
    if (getPerfSession()) getPerfSession().stop()
    return sendJson(res, 200, { ok: true })
  }

  const marker = async (req, res) => {
    const { label } = await readBody(req)
    const perfSession = getPerfSession()
    if (!perfSession) return sendJson(res, 400, { error: 'no session' })
    perfSession.mark(label)
    return sendJson(res, 200, { ok: true })
  }

  const session = async (_req, res, url) => {
    const perfSession = getPerfSession()
    if (!perfSession) return sendJson(res, 200, { exists: false })
    // `since` lets the client poll incrementally instead of re-downloading the whole session.
    const since = Number(url.searchParams.get('since')) || 0
    return sendJson(res, 200, {
      exists: true,
      running: perfSession.running,
      stopReason: perfSession.stopReason || null,
      startedAt: perfSession.startedAt,
      intervalMs: perfSession.intervalMs,
      effectiveIntervalMs: perfSession.effectiveIntervalMs,
      error: perfSession.lastError,
      total: perfSession.samples.length,
      samples: perfSession.samples.slice(since),
      markers: perfSession.markers,
    })
  }

  const exportSession = async (_req, res, url) => {
    const perfSession = getPerfSession()
    if (!perfSession) return sendJson(res, 400, { error: 'no session to export' })
    const fmt = url.searchParams.get('format') === 'csv' ? 'csv' : 'json'
    const stamp = new Date(perfSession.startedAt).toISOString().replace(/[:.]/g, '-')
    res.writeHead(200, {
      'Content-Type': fmt === 'csv' ? 'text/csv' : 'application/json',
      'Content-Disposition': `attachment; filename="perf-${stamp}.${fmt}"`,
      'Cache-Control': 'no-store',
    })
    return res.end(fmt === 'csv' ? perfSession.toCSV() : JSON.stringify(perfSession.toJSON(), null, 2))
  }

  const textures = async (_req, res) => {
    // One-shot texture inventory (separate from sessions — the full bitmap list is too heavy per-sample).
    const { text } = await needDevice().ecpGet('/query/r2d2-bitmaps')
    const r = perf.parseR2d2(text)
    if (!r.ok) return sendJson(res, 502, { error: r.error })
    return sendJson(res, 200, { ...r, bitmaps: r.bitmaps.slice(0, 100) })
  }

  const consoleCmd = async (req, res, _url, gate) => {
    // SceneGraph debug console (telnet :8080), whitelisted commands only.
    const { command } = await readBody(req)
    if (!sgdebug.COMMANDS[command])
      return sendJson(res, 400, { error: `unknown command (allowed: ${Object.keys(sgdebug.COMMANDS).join(', ')})` })
    if (!current.host) return sendJson(res, 400, { error: 'no device connected' })
    if (!(await gate(true))) return
    // Targeted commands (sgperf, loaded_textures, chanperf, ...) need the console `target` set to the
    // channel in front; the title comes from the active-app ECP query.
    let channel = null
    if (sgdebug.TARGETED.has(command)) {
      let app
      try {
        app = await needDevice().activeApp()
      } catch (e) {
        return sendJson(res, 502, { error: `cannot read active app to pick the console target: ${e.message}` })
      }
      if (app.home || !app.name)
        return sendJson(res, 409, {
          error: 'no channel in front (Home or unknown app): launch the channel before running this console command',
        })
      channel = app.name
    }
    try {
      return sendJson(res, 200, await sgdebug.query(current.host, command, { channel }))
    } catch (e) {
      const notFound = /console target not found/.test(e.message)
      return sendJson(res, notFound ? 409 : 502, {
        error: e.message,
        ...(e.status ? { status: e.status, reason: e.reason } : {}),
        ...(notFound ? { code: 'TARGET_NOT_FOUND', channel } : {}),
      })
    }
  }

  const perfettoSummary = async (_req, res, url) => {
    // Read-only, local, no device. Summarizes a saved trace in a worker thread (timeout + 32 MiB inflated bound).
    const name = String(url.searchParams.get('file') || '')
    let full
    try {
      full = resolveTraceFile(perfettoDir, name)
    } catch (e) {
      if (e.code === 'ENOENT')
        full = e.path // missing file or dir: the summarizer reports E_TRACE_READ (404)
      else
        return sendJson(res, 400, {
          ok: false,
          error: { code: 'E_BAD_FILE', message: 'bad trace file name', offset: null },
        })
    }
    const ac = new AbortController()
    res.on('close', () => {
      if (!res.writableFinished) ac.abort()
    })
    const r = await summarizeIsolated(full, { ...perfettoSummaryOpts, pool: getSummaryPool(), signal: ac.signal })
    if (ac.signal.aborted) return
    const status = r.ok
      ? 200
      : r.error.code === 'E_TRACE_BUSY'
        ? 503
        : r.error.code === 'E_TRACE_READ'
          ? 404
          : r.error.code === 'E_TRACE_TIMEOUT'
            ? 504
            : r.error.code === 'E_TRACE_WORKER'
              ? 500
              : r.error.code === 'E_TRACE_TOO_LARGE'
                ? 413
                : 422
    return sendJson(res, status, r)
  }

  // Local file read: no device, no lease. Missing file answers 404; headers go out only after a successful stat.
  const perfettoDownload = async (_req, res, url) => serveTraceDownload(res, perfettoDir, url.searchParams.get('file'))

  const perfettoAction = async (req, res, url, gate) => {
    if (!current.host) return sendJson(res, 400, { error: 'no device connected' })
    const pf = await getPerfetto()
    const action = url.pathname.slice('/api/perf/perfetto/'.length)
    if (req.method === 'POST' && !(await gate(true))) return
    try {
      if (action === 'status') {
        const info = { ...pf.status() }
        // What brighttest recorded (never the device state, which cannot be queried); no ESN in the payload.
        info.brighttestRecord = perfettoState.describeState(
          perfettoState.readState(pf.esn, { dir: pf.stateDir, staleMs: Infinity }),
        )
        // staleMs: Infinity on purpose: display shows any record; the 6 h window only drives perfetto.js's re-enable.
        // Studio reports supported only on firmware 15.2 or later (the gate roku-debug applies, not a Roku-published minimum); perfetto.js asserts no minimum.
        try {
          const fw = String((await needDevice().deviceInfo()).firmware || '')
          const [maj, min] = fw.split('.').map(Number)
          info.supported = maj > 15 || (maj === 15 && min >= 2)
          info.firmware = fw
        } catch {
          info.supported = null
        }
        return sendJson(res, 200, info)
      }
      if (action === 'enable' && req.method === 'POST') return sendJson(res, 200, await pf.ensureEnabled())
      if (action === 'start' && req.method === 'POST') return sendJson(res, 200, await pf.start())
      if (action === 'stop' && req.method === 'POST') return sendJson(res, 200, await pf.stop())
      if (action === 'heap-snapshot' && req.method === 'POST') return sendJson(res, 200, await pf.heapSnapshot())
    } catch (e) {
      return sendJson(res, 502, { error: e.message })
    }
    return sendJson(res, 404, { error: 'unknown perfetto action' })
  }

  const bsprofImport = async (req, res) => {
    // Import a .bsprof produced by Roku's BrightScript Profiler (raw binary body). Parsed in a worker.
    let buf
    try {
      buf = await readRawBody(req, BSPROF_MAX_BYTES)
    } catch (e) {
      if (e && e.status === 413) return sendJson(res, 413, { error: e.message, code: 'TOO_LARGE' })
      throw e
    }
    return sendBsprof(res, await parseBsprof(buf), 'could not parse .bsprof')
  }

  const bsprofPull = async (_req, res, _url, gate) => {
    // With manifest `bsprof_data_dest=network`, the device streams the profile on port 8090.
    // Best-effort: a channel without profiling enabled simply refuses the connection.
    const h = current.host
    if (!h) return sendJson(res, 400, { error: 'no device connected' })
    if (!(await gate(true))) return
    try {
      // Share the device's queue lane so the pull never overlaps ECP polls; one attempt only.
      const r = await defaultQueue.run(
        queueKey(h),
        'other',
        async () => {
          const resp = await fetch(`http://${h}:8090/bsprof/channel.bsprof`, { signal: AbortSignal.timeout(15000) })
          if (!resp.ok) return { status: resp.status, ok: false, buf: null }
          const declared = Number(resp.headers.get('content-length'))
          if (Number.isFinite(declared) && declared > BSPROF_MAX_BYTES) {
            await resp.body?.cancel().catch(() => {})
            return { ok: true, tooLarge: true }
          }
          // Stream with a running byte count so an endless or oversized answer is cut off, not buffered.
          const chunks = []
          let n = 0
          if (resp.body) {
            const reader = resp.body.getReader()
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              n += value.length
              if (n > BSPROF_MAX_BYTES) {
                await reader.cancel().catch(() => {})
                return { ok: true, tooLarge: true }
              }
              chunks.push(value)
            }
          }
          return { status: resp.status, ok: true, buf: Buffer.concat(chunks) }
        },
        { idempotent: false },
      )
      if (r.tooLarge)
        return sendJson(res, 413, { error: `device profile exceeds ${BSPROF_MAX_BYTES} bytes`, code: 'TOO_LARGE' })
      if (!r.ok) return sendJson(res, 502, { error: `device answered HTTP ${r.status}` })
      return sendBsprof(res, await parseBsprof(r.buf), 'could not parse profile')
    } catch (e) {
      return sendJson(res, 502, {
        error: `could not pull profile from ${h}:8090 — is the channel built with bsprof_enable=1 and bsprof_data_dest=network? (${e.message})`,
      })
    }
  }

  // Routes that answered every method before the table existed are registered for each method; the Perfetto actions
  // match by prefix (the exact summary and download routes win).
  const anyMethod = (p, handler, extra = {}) =>
    LEASE_METHODS.map((method) => defineRoute({ method, path: p, gate: 'none', handler, ...extra }))
  return [
    defineRoute({ method: 'POST', path: '/api/perf/start', gate: 'write', handler: start }),
    defineRoute({ method: 'POST', path: '/api/perf/stop', gate: 'none', handler: stop }),
    defineRoute({ method: 'POST', path: '/api/perf/marker', gate: 'none', handler: marker }),
    ...anyMethod('/api/perf/session', session),
    ...anyMethod('/api/perf/export', exportSession),
    ...LEASE_METHODS.map((method) =>
      defineRoute({ method, path: '/api/perf/textures', gate: 'write', handler: textures }),
    ),
    defineRoute({ method: 'POST', path: '/api/perf/console', gate: 'none', handler: consoleCmd }),
    defineRoute({ method: 'GET', path: '/api/perf/perfetto-summary', gate: 'none', handler: perfettoSummary }),
    defineRoute({ method: 'GET', path: '/api/perf/perfetto/download', gate: 'none', handler: perfettoDownload }),
    ...anyMethod('/api/perf/perfetto/', perfettoAction, { prefix: true }),
    defineRoute({ method: 'POST', path: '/api/perf/bsprof', gate: 'none', handler: bsprofImport }),
    ...anyMethod('/api/perf/bsprof-pull', bsprofPull),
  ]
}

module.exports = { buildPerfRoutes }
