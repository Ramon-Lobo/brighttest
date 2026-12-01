'use strict'
// One place that turns an error code into an HTTP status and a JSON body for Studio's routes. Every mapping here
// reproduces what the route code answered before it was gathered, so a client sees the same status and body.

const httpBody = require('../http-body')

// Agent refusal code (`"<CODE>: message"`) to HTTP status for GET /api/state/node; an unlisted code is passed through as 502.
const NODE_REFUSALS = {
  NODE_NOT_FOUND: 404,
  M_NOT_AVAILABLE: 409,
  M_PATH_FORBIDDEN: 409,
  PATH_UNDER_NODE: 400,
  STATE_TOO_LARGE: 413,
  BAD_PATH: 400,
  BAD_COMMAND: 400,
  BAD_LAYER: 400,
  TYPE_MISMATCH: 400,
  FIELD_NOT_FOUND: 404,
}

function nodeRefusalStatus(code) {
  return Object.prototype.hasOwnProperty.call(NODE_REFUSALS, code) ? NODE_REFUSALS[code] : 502
}

// A thrown error to {status, body}: a BodyError carries its own status (400 bad JSON, 413 too large), anything else
// (including NO_DEVICE from a route that needs a device) is 502. The body is always {error, code} with code null when absent.
function mapError(e) {
  const msg = (e && e.message) || String(e)
  return { status: e instanceof httpBody.BodyError ? e.status : 502, body: { error: msg, code: (e && e.code) || null } }
}

// A state-route write failure: an oversize snapshot or body is 413, a full store 409, everything else 400.
function stateWriteStatus(e) {
  return e && (e.code === 'STATE_TOO_LARGE' || e.code === 'TOO_LARGE') ? 413 : e && e.code === 'STORE_FULL' ? 409 : 400
}

// A failed .bsprof parse or import to {status, body}. PARSE is a bare {error} at 400; BUSY is 503; any other code is 500.
function bsprofFailure(r, prefix) {
  if (r.code === 'PARSE') return { status: 400, body: { error: `${prefix}: ${r.message}` } }
  return { status: r.code === 'BUSY' ? 503 : 500, body: { error: `${prefix}: ${r.message}`, code: r.code } }
}

module.exports = { NODE_REFUSALS, nodeRefusalStatus, mapError, stateWriteStatus, bsprofFailure }
