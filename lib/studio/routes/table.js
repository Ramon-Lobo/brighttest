'use strict'
// The Studio route table: each entry is {method, path, gate, handler}. `gate` is 'none' (no lease), 'read' (confirm the
// lease without taking the device for the user) or 'write' (the request touches the device). The dispatcher matches
// method and exact path (or, for a route defined with `prefix`, the path's start, tried after the exact routes), applies
// the gate, then calls handler(req, res, url, gate); a handler that takes the lease itself later uses the `gate` it is given. Handlers stay with the code that owns them.

const GATES = Object.freeze(['none', 'read', 'write'])

function defineRoute({ method, path, gate = 'none', handler, prefix = false }) {
  if (typeof method !== 'string' || !method) throw new TypeError('route needs a method')
  if (typeof path !== 'string' || !path.startsWith('/')) throw new TypeError('route needs an absolute path')
  if (!GATES.includes(gate)) throw new TypeError(`route ${method} ${path}: unknown gate ${gate}`)
  if (typeof handler !== 'function') throw new TypeError(`route ${method} ${path}: handler must be a function`)
  return Object.freeze({ method: method.toUpperCase(), path, gate, handler, prefix: !!prefix })
}

// The entries this layer owns. `ctx.leaseView` is the lease board's view factory.
function buildRoutes(ctx) {
  return [
    // The lease board: read-only, no lease gate, no device call on the request path.
    defineRoute({
      method: 'GET',
      path: '/api/lease/board',
      gate: 'none',
      handler: (_req, res) => ctx.sendJson(res, 200, ctx.leaseView().snapshot()),
    }),
  ]
}

// Returns async dispatch(req, res, url, gate) resolving true when a route handled the request. `gate(user)` is the
// per-request lease check; it resolves true when the request may go on (it has already answered 423 otherwise).
function createDispatcher(routes) {
  const byKey = new Map()
  const prefixed = []
  for (const r of routes) {
    const key = `${r.method} ${r.path}`
    if (r.prefix) {
      prefixed.push(r)
      continue
    }
    if (byKey.has(key)) throw new Error(`duplicate route ${key}`)
    byKey.set(key, r)
  }
  return async function dispatch(req, res, url, gate) {
    const r =
      byKey.get(`${req.method} ${url.pathname}`) ||
      prefixed.find((x) => x.method === req.method && url.pathname.startsWith(x.path))
    if (!r) return false
    if (r.gate !== 'none' && !(await gate(r.gate === 'write'))) return true
    await r.handler(req, res, url, gate)
    return true
  }
}

module.exports = { GATES, defineRoute, buildRoutes, createDispatcher }
