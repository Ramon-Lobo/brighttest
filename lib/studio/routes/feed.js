'use strict'
// Capture feed routes: device listing, bridge status/select/restart, the MJPEG stream and the latest frame. None takes
// the device lease or calls the Roku; labels only (refs, argv, env and raw stderr never leave the server).
const { defineRoute } = require('./table')

const FEED_LIST_TTL_MS = 10000

// `list` is an optional async () => ({ devices, note? }) (tests); the default asks the platform. The answer, or the
// run in flight, is shared for 10 s so concurrent requests cause one ffmpeg run.
function buildFeedRoutes({ sendJson, readBody, bridge, list, now = () => Date.now() }) {
  let cache = null // { at, promise }
  const load = () => {
    const t = now()
    if (!cache || t - cache.at > FEED_LIST_TTL_MS) {
      const run = list || require('../feed-devices').listDevices
      const entry = { at: t, promise: Promise.resolve().then(() => run()) }
      entry.promise.catch(() => {
        if (cache === entry) cache = null
      })
      cache = entry
    }
    return cache.promise
  }
  const mjpg = async (req, res) => {
    await bridge.probe()
    if (bridge.available === false) return sendJson(res, 503, { code: 'FEED_NO_FFMPEG' })
    let ready = true
    let headersSent = false
    let failedCode = null // a start failure before the headers go out is answered as 503, not an empty 200
    const sub = bridge.subscribe(
      (buf) => {
        if (!ready || res.destroyed) return
        ready = res.write(`--btframe\r\nContent-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`)
        res.write(buf)
        res.write('\r\n')
        if (!ready) res.once('drain', () => (ready = true))
      },
      (code) => {
        if (!headersSent) failedCode = code || 'FEED_EXITED'
        else if (!res.destroyed) res.end()
      },
    )
    if (!sub) return sendJson(res, 429, { code: 'FEED_BUSY' })
    res.on('close', () => sub.release())
    await bridge.ensure()
    if (res.destroyed) return
    const st = bridge.status()
    if (failedCode || (st.state !== 'starting' && st.state !== 'live' && st.state !== 'stalled')) {
      sub.release()
      return sendJson(res, 503, { code: failedCode || st.code || 'FEED_EXITED' })
    }
    headersSent = true
    res.writeHead(200, {
      'Content-Type': 'multipart/x-mixed-replace; boundary=btframe',
      'Cache-Control': 'no-store',
      Connection: 'close',
    })
    res.flushHeaders()
  }
  const latest = async (_req, res) => {
    await bridge.probe()
    if (bridge.available === false) return sendJson(res, 503, { code: 'FEED_NO_FFMPEG' })
    bridge.touch()
    try {
      const f = await bridge.waitFrame(5000)
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': f.buf.length,
        'Cache-Control': 'no-store',
        'X-Frame-Age-Ms': String(Math.max(0, now() - f.at)),
      })
      res.end(f.buf)
    } catch (e) {
      sendJson(res, 503, { code: (e && e.code) || 'FEED_EXITED' })
    }
  }
  const bridgeRoutes = bridge
    ? [
        defineRoute({
          method: 'GET',
          path: '/api/feed/status',
          gate: 'none',
          handler: async (_req, res) => {
            await bridge.probe()
            sendJson(res, 200, bridge.status())
          },
        }),
        defineRoute({
          method: 'POST',
          path: '/api/feed/select',
          gate: 'none',
          handler: async (req, res) => {
            const body = await readBody(req)
            const r = await bridge.select(body && body.device)
            if (r.code) return sendJson(res, r.code === 'FEED_DEVICE_NOT_FOUND' ? 404 : 400, { code: r.code })
            sendJson(res, 200, bridge.status())
          },
        }),
        defineRoute({
          method: 'POST',
          path: '/api/feed/restart',
          gate: 'none',
          handler: async (_req, res) => {
            await bridge.restart()
            sendJson(res, 200, bridge.status())
          },
        }),
        defineRoute({ method: 'GET', path: '/api/feed.mjpg', gate: 'none', handler: mjpg }),
        defineRoute({ method: 'GET', path: '/api/feed/latest.jpg', gate: 'none', handler: latest }),
      ]
    : []
  return [
    ...bridgeRoutes,
    defineRoute({
      method: 'GET',
      path: '/api/feed/devices',
      gate: 'none',
      handler: async (_req, res) => {
        const { devices, note } = await load()
        const out = { devices: devices.map((d) => ({ label: d.label })) }
        if (note) out.note = note
        sendJson(res, 200, out)
      },
    }),
  ]
}

module.exports = { buildFeedRoutes }
