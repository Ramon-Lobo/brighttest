'use strict'
// Capture-device listing route: read-only, no lease, no Roku call. Labels only; refs stay server-side.
const { defineRoute } = require('./table')

const FEED_LIST_TTL_MS = 10000

// `list` is an optional async () => ({ devices, note? }) (tests); the default asks the platform. The answer, or the
// run in flight, is shared for 10 s so concurrent requests cause one ffmpeg run.
function buildFeedRoutes({ sendJson, list, now = () => Date.now() }) {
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
  return [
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
