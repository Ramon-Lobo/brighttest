'use strict'
// The Network panel and instrument-stream routes of the Studio server, moved out of its request router with their
// behavior unchanged: the same statuses, headers and body shapes (bare {error} bodies, 404 unknown route, 405 with Allow,
// 503 NO_HUB, 413 caps, the SSE stream framing). The request-method and lease-gate logic stays in handleNet, which
// decides per route when to take the lease, so the entries are registered ungated and use the `gate` the dispatcher
// hands to handlers.

const { sse } = require('../../instrument/hub')
const { redactEvent } = require('../../instrument/events')
const netRules = require('../../instrument/net-rules')
const netDetail = require('../net-detail')
const { createNetCtl } = require('../../instrument/net-ctl')
const { defineRoute } = require('./table')
const { LEASE_METHODS } = require('./lease-settings')

// ---- Network panel ----------------------------------------------
// `opts.net` = { proxy, events?, log?, redact?, redactPaths?, version? }: the hub's net proxy (createNetProxy) plus the
// hub's event bus and log (hub.events emits 'event', hub.log.since(seq)). Without `opts.net` Studio starts the hub
// itself while it holds the device lease (see studioHub below); with no hub every /api/net/* and /api/bt/stream route
// answers 503 NO_HUB. Every route needs the device lease (423
// otherwise, like the other device routes) and every payload is redacted with the same redactor the HAR writer uses;
// only GET /api/net/requests?raw=1 returns raw values (the panel's "show secrets" toggle). Hub tokens never appear here.
const NET_LIST_MAX = 500 // newest entries returned by /api/net/requests
const NET_BODY_MAX = 64 * 1024 // request body shown per entry
const NET_MOCK_BODY_MAX = 256 * 1024 // largest response body "Mock this" will inline into a rule
const NET_HAR_MAX_BYTES = 16 * 1024 * 1024 // response bodies in one HAR export; older entries are dropped past this
const NET_STREAMS_MAX = 8
const NET_RULE_BODY_MAX = 256 * 1024

function netHostPath(u) {
  try {
    const x = new URL(u)
    return { host: x.host, path: x.pathname + x.search }
  } catch {
    return { host: '', path: String(u) }
  }
}
const ctOf = (h) => {
  for (const k of Object.keys(h || {})) if (k.toLowerCase() === 'content-type') return String(h[k])
  return ''
}

// Rule JSON for "Mock this": the captured response of a completed exchange, redacted. Query values the redactor
// replaced become `*` so the rule still matches; only content-type is kept as a header.
function mockRuleFor(ex, red) {
  const bodyBuf = ex.resBody()
  if (bodyBuf && bodyBuf.length > NET_MOCK_BODY_MAX) {
    const e = new Error(
      `response body is ${bodyBuf.length} bytes (limit ${NET_MOCK_BODY_MAX}); export the HAR and use net convert`,
    )
    e.code = 'TOO_LARGE'
    throw e
  }
  let url = ex.url
  const red1 = red.url(url)
  if (red1 !== url) {
    const q = red1.indexOf('?')
    if (q >= 0) {
      const hash = red1.indexOf('#')
      const qs = red1
        .slice(q + 1, hash < 0 ? undefined : hash)
        .split('&')
        .map((pair) => (/(^|=)(%3Credacted|<redacted)/i.test(pair) ? `${pair.slice(0, pair.indexOf('='))}=*` : pair))
        .join('&')
      url = red1.slice(0, q + 1) + qs
    } else url = red1
  }
  const rule = { method: ex.method, url, status: ex.status }
  const ct = ctOf(ex.resHeaders)
  if (ct) rule.headers = { 'content-type': ct }
  if (bodyBuf && bodyBuf.length) {
    const isText = !bodyBuf.includes(0)
    if (!isText) rule.bodyBase64 = bodyBuf.toString('base64')
    else {
      const text = red.responseBody(bodyBuf.toString('utf8'), ct)
      let parsed
      let isJson = false
      if (/(^|[/+])json\b/i.test(ct)) {
        try {
          parsed = JSON.parse(text)
          isJson = true
        } catch {
          /* keep as text */
        }
      }
      if (isJson) rule.json = parsed
      else rule.body = text
    }
  }
  return rule
}

// Returns true when the request was a net/stream route (answered here), false to fall through.
/** @typedef {{ p: string, req: object, res: object, url: URL, net: object|null, gate: function(boolean): Promise<boolean>, streams: object, hubCtl: object|null, noHubMsg: function, sendJson: function, readRawBody: function }} HandleNetOptions */
/** @param {HandleNetOptions} o */
async function handleNet({ p, req, res, url, net, gate, streams, hubCtl, noHubMsg, sendJson, readRawBody }) {
  const isStream = p === '/api/bt/stream'
  if (!isStream && !(p === '/api/net' || p.startsWith('/api/net/'))) return false
  const known = {
    '/api/bt/stream': ['GET'],
    '/api/net/requests': ['GET'],
    '/api/net/mock-this': ['GET'],
    '/api/net/entry': ['GET'],
    '/api/net/body': ['GET'],
    '/api/net/har': ['GET'],
    '/api/net/rules': ['GET', 'POST', 'DELETE'],
  }[p]
  if (!known) {
    sendJson(res, 404, { error: `unknown route ${p}`, code: 'NOT_FOUND' })
    return true
  }
  if (!known.includes(req.method)) {
    res.writeHead(405, { Allow: known.join(', '), 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'method not allowed', code: 'METHOD' }))
    return true
  }
  if ((!net || !net.proxy) && hubCtl) {
    // Studio's own hub exists only while Studio holds the lease: take it (a poll acquires like any other), then wait for the hub.
    if (!(await gate(false))) return true
    await hubCtl.ready()
    net = hubCtl.net()
  }
  if (!net || (!net.proxy && !(isStream && net.events))) {
    sendJson(res, 503, {
      error: (hubCtl && hubCtl.message()) || noHubMsg || 'no instrument hub is running in this Studio session',
      code: 'NO_HUB',
    })
    return true
  }
  const write = req.method !== 'GET'
  if (!(await gate(write))) return true
  const proxy = net.proxy
  let red
  try {
    red = netRules.makeRedactor({ ...(net.redact || {}) })
  } catch (e) {
    sendJson(res, 400, { error: e.message, code: 'NET_RULE' })
    return true
  }
  const q = url.searchParams

  if (isStream) {
    if (streams.size >= NET_STREAMS_MAX) {
      sendJson(res, 429, { error: 'too many open streams', code: 'BUSY' })
      return true
    }
    const after = Number(q.get('after')) || 0
    const out = sse(res, { retryMs: 3000 })
    const paths = net.redactPaths || []
    const push = (ev) => out.send(redactEvent(ev, paths))
    const live = []
    let replaying = true
    const onEvent = (ev) => {
      if (replaying) live.push(ev)
      else push(ev)
    }
    if (net.events) net.events.on('event', onEvent)
    let lastSeq = after
    if (net.log)
      for (const ev of net.log.since(after)) {
        push(ev)
        lastSeq = Math.max(lastSeq, ev.seq || 0)
      }
    replaying = false
    for (const ev of live) if (!(ev.seq <= lastSeq)) push(ev)
    out.comment('ready')
    const beat = setInterval(() => out.comment('hb'), 15000)
    const stop = () => {
      clearInterval(beat)
      streams.delete(stop)
      if (net.events) net.events.removeListener('event', onEvent)
      out.close()
    }
    streams.add(stop)
    res.on('close', stop)
    return true
  }

  if (p === '/api/net/requests') {
    const raw = q.get('raw') === '1'
    const limit = Math.max(1, Math.min(NET_LIST_MAX, Number(q.get('limit')) || NET_LIST_MAX))
    const sizes = new Map(proxy.exchanges().map((e) => [e.id, e.resBytes]))
    const all = proxy.requests()
    const lite = q.get('lite') === '1' // rows without request bodies (reqBytes instead): the panel's poll
    const list = all.slice(-limit).map((e) => {
      const ct = ctOf(e.headers)
      if (lite) {
        return {
          id: e.id,
          method: e.method,
          ...netHostPath(raw ? e.url : red.url(e.url)),
          url: raw ? e.url : red.url(e.url),
          status: e.status,
          ms: e.ms,
          source: e.source,
          rule: e.rule,
          error: e.error,
          bytes: sizes.has(e.id) ? sizes.get(e.id) : null,
          headers: raw ? e.headers : red.headers(e.headers),
          reqBytes: Buffer.byteLength(e.body),
        }
      }
      const cut = (b) => (b.length > NET_BODY_MAX ? b.slice(0, NET_BODY_MAX) : b)
      const body = raw ? cut(e.body) : cut(red.body(e.body, ct)) // redact the whole body first, then truncate
      return {
        id: e.id,
        method: e.method,
        ...netHostPath(raw ? e.url : red.url(e.url)),
        url: raw ? e.url : red.url(e.url),
        status: e.status,
        ms: e.ms,
        source: e.source,
        rule: e.rule,
        error: e.error,
        bytes: sizes.has(e.id) ? sizes.get(e.id) : null,
        headers: raw ? e.headers : red.headers(e.headers),
        body,
        bodyTruncated: e.body.length > NET_BODY_MAX,
      }
    })
    // hellos / lastHelloAt: whether the app ever dialled the hub (null when the hub reports none). No token here.
    // hellos is agent hellos + net-thread hellos (one per app thread), so it can exceed /api/state `hellos`, which counts
    // agent hellos only. agentHellos / netHellos give the split; agentHellos always equals /api/state `hellos`.
    const hello = typeof net.hello === 'function' ? net.hello() : null
    sendJson(res, 200, {
      raw,
      total: all.length,
      hellos: hello ? hello.hellos : null,
      agentHellos: hello && hello.agentHellos !== undefined ? hello.agentHellos : null,
      netHellos: hello && hello.netHellos !== undefined ? hello.netHellos : null,
      lastHelloAt: hello ? hello.lastHelloAt : null,
      requests: list,
    })
    return true
  }

  // Details of one entry and its bodies (ADR 0051). raw=1 (or body=raw) skips redaction, as on the list.
  if (p === '/api/net/entry' || p === '/api/net/body') {
    const id = q.get('id')
    const raw = q.get('raw') === '1' || q.get('body') === 'raw'
    if (!id) {
      sendJson(res, 400, { error: 'missing id', code: 'BAD_REQUEST' })
      return true
    }
    const side = q.get('side')
    if (p === '/api/net/body' && side !== 'req' && side !== 'res') {
      sendJson(res, 400, { error: 'side must be req or res', code: 'BAD_REQUEST' })
      return true
    }
    const e = proxy.entry(id)
    if (!e) {
      sendJson(res, 404, { error: `no request ${id} in the log`, code: 'NOT_FOUND' })
      return true
    }
    if (p === '/api/net/entry') {
      sendJson(res, 200, netDetail.entryDetail(e, red, raw))
      return true
    }
    const d = netDetail.bodyDownload(e, side, red, raw)
    if (d.error) {
      sendJson(res, d.status, { error: d.error, code: d.status === 413 ? 'TOO_LARGE' : 'NOT_FOUND' })
      return true
    }
    res.writeHead(200, {
      'Content-Type': d.contentType,
      'Content-Length': String(d.buf.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `attachment; filename="${d.name.replace(/[^\w.-]/g, '_')}"`,
    })
    res.end(d.buf)
    return true
  }

  if (p === '/api/net/mock-this') {
    const id = q.get('id')
    const ex = id ? proxy.exchanges({ id })[0] : null
    if (!ex) {
      sendJson(res, 404, { error: `no completed request ${id || '(missing id)'} in the log`, code: 'NOT_FOUND' })
      return true
    }
    try {
      const rule = mockRuleFor(ex, red)
      netRules.createRuleSet().add({ ...rule }) // fail here, not later in the flow
      sendJson(res, 200, { rule, step: `- mockHttp: ${JSON.stringify(rule)}` })
    } catch (e) {
      sendJson(res, e.code === 'TOO_LARGE' ? 413 : 400, { error: e.message, code: e.code || 'BAD_RULE' })
    }
    return true
  }

  if (p === '/api/net/har') {
    const all = proxy.exchanges()
    const picked = []
    let bytes = 0
    let truncated = false
    for (let i = all.length - 1; i >= 0; i--) {
      // newest first until the budget is spent
      const ex = all[i]
      if (bytes + ex.resBytes > NET_HAR_MAX_BYTES) {
        truncated = true
        break
      }
      bytes += ex.resBytes
      picked.unshift({ ...ex, resBody: ex.resBody() })
    }
    const har = netRules.buildHar(picked, { redact: { ...(net.redact || {}) }, version: net.version || '0' })
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Content-Disposition': 'attachment; filename="brighttest-network.har"',
      ...(truncated ? { 'X-Brighttest-Truncated': '1' } : {}),
    })
    res.end(JSON.stringify(har))
    return true
  }

  // /api/net/rules
  const ctl = createNetCtl({ proxy })
  if (req.method === 'GET') {
    sendJson(res, 200, { rules: proxy.ruleSet.list(), recording: !!proxy.recording })
    return true
  }
  if (req.method === 'DELETE') {
    const r = ctl.handle('reset', '')
    sendJson(res, r.status, { ...r.json, rules: proxy.ruleSet.list() })
    return true
  }
  let text
  try {
    text = await readRawBody(req, NET_RULE_BODY_MAX).then((b) => b.toString('utf8'))
  } catch (e) {
    sendJson(res, 413, { error: e.message, code: 'TOO_LARGE' })
    return true
  }
  let rule
  try {
    rule = JSON.parse(text || '{}')
  } catch {
    sendJson(res, 400, { error: 'body is not valid JSON' })
    return true
  }
  const isFault = rule && typeof rule === 'object' && (rule.kind !== undefined || rule.fault !== undefined)
  const r = ctl.handle(isFault ? 'fault' : 'mock', text)
  sendJson(res, r.status, { ...r.json, ...(r.status === 200 ? { rules: proxy.ruleSet.list() } : {}) })
  return true
}

// deps: sendJson, readRawBody (capped raw body reader), net (an explicitly passed hub net or null), hubCtl (Studio's own hub or null), noHubMsg (the 503 text
// when there is no hub, or null), streams (the open stream stoppers, shared with the server's close).
function buildNetRoutes(deps) {
  const { sendJson, readRawBody, net, hubCtl, noHubMsg, streams } = deps
  const handler = (req, res, url, gate) =>
    handleNet({ p: url.pathname, req, res, url, net, gate, streams, hubCtl, noHubMsg, sendJson, readRawBody })
  // These answered every method before the table existed (the handler answers 405 itself); /api/net/<anything> matches by prefix.
  const anyMethod = (p, extra = {}) =>
    LEASE_METHODS.map((method) => defineRoute({ method, path: p, gate: 'none', handler, ...extra }))
  return [...anyMethod('/api/bt/stream'), ...anyMethod('/api/net'), ...anyMethod('/api/net/', { prefix: true })]
}

module.exports = { buildNetRoutes }
