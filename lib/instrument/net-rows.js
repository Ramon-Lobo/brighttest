// @ts-check
'use strict'
// One row builder for the proxy's request log, used by MCP net_requests and Studio /api/net/requests.
// A row is { id, method, url, status, ms, bytes, source, mocked, rule, error, headers } (plus host and path with
// `split`, and body fields when asked). With a redactor the URL has its userinfo stripped and is redacted, and the headers are redacted; with
// no redactor the entry is returned as logged (Studio's raw=1 view).

const USERINFO = /^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i

function stripUserinfo(u) {
  return String(u).replace(USERINFO, '$1')
}

function hostPath(u) {
  try {
    const x = new URL(u)
    return { host: x.host, path: x.pathname + x.search }
  } catch {
    return { host: '', path: String(u) }
  }
}

function contentType(h) {
  for (const k of Object.keys(h || {})) if (k.toLowerCase() === 'content-type') return String(h[k])
  return ''
}

/**
 * @param {*} entry one item of proxy.requests()
 * @param {{ redactor?: *, sizes?: Map<string, number>, body?: { max: number } | null, reqBytes?: boolean, split?: boolean }} [o]
 *   sizes: response bytes by id (from proxy.exchanges()); body: include the request body, redacted whole and then cut
 *   at `max`; reqBytes: include the request body length; split: add host and path.
 */
function requestRow(entry, { redactor = null, sizes = undefined, body = null, reqBytes = false, split = false } = {}) {
  const e = entry
  const url = redactor ? redactor.url(stripUserinfo(e.url)) : String(e.url)
  const row = {
    id: e.id,
    method: e.method,
    url,
    ...(split ? hostPath(url) : {}),
    status: e.status === undefined ? null : e.status,
    ms: e.ms === undefined ? null : e.ms,
    bytes: sizes && sizes.has(e.id) ? sizes.get(e.id) : null,
    source: e.source || null,
    mocked: e.source === 'mock',
    rule: e.rule || null,
    error: e.error || null,
    headers: redactor ? redactor.headers(e.headers) : e.headers,
  }
  const text = e.body === undefined || e.body === null ? '' : e.body
  if (reqBytes) /** @type {*} */ (row).reqBytes = Buffer.byteLength(text)
  if (body) {
    const shown = redactor ? redactor.body(text, contentType(e.headers)) : text
    Object.assign(row, {
      body: shown.length > body.max ? shown.slice(0, body.max) : shown,
      bodyTruncated: text.length > body.max,
    })
  }
  return row
}

function tooLarge(bytes, cap) {
  const err = /** @type {*} */ (
    new Error(
      `the request list is ${bytes} bytes, over the ${cap}-byte cap; nothing was truncated. Lower limit or add method, url or status filters`,
    )
  )
  err.code = 'NET_OUTPUT_TOO_LARGE'
  err.data = { bytes, cap }
  return err
}

/**
 * Newest `limit` rows of a proxy's log. `proxy` needs requests(filter) and exchanges().
 * Returns { total, rows, truncated }; total counts the entries after filter and hidden, before limit.
 * maxBytes: throws an error with code NET_OUTPUT_TOO_LARGE (data { bytes, cap }) instead of truncating.
 * @param {*} proxy
 * @param {{ filter?: object, limit?: number, maxBytes?: number, hidden?: Set<string>, redactor?: *, body?: { max: number } | null, reqBytes?: boolean, split?: boolean }} [o]
 */
function listRows(proxy, { filter = {}, limit = 100, maxBytes = undefined, hidden = undefined, ...rowOpts } = {}) {
  const sizes = new Map(proxy.exchanges().map((x) => [x.id, x.resBytes]))
  let all = proxy.requests(filter)
  if (hidden && hidden.size) all = all.filter((x) => !hidden.has(x.id))
  const rows = all.slice(-limit).map((x) => requestRow(x, { ...rowOpts, sizes }))
  if (maxBytes !== undefined) {
    const bytes = Buffer.byteLength(JSON.stringify(rows), 'utf8')
    if (bytes > maxBytes) throw tooLarge(bytes, maxBytes)
  }
  return { total: all.length, rows, truncated: all.length > rows.length }
}

module.exports = { requestRow, listRows, stripUserinfo }
