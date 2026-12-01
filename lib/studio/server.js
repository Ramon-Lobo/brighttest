'use strict';
const http = require('http');
const httpBody = require('../http-body');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const path = require('path');
const { createDevice, queueKey } = require('../e2e/ecp');
const { defaultQueue } = require('../e2e/ecpq');
const devices = require('../devices');
const sg = require('../e2e/sgnodes');
const appstate = require('../e2e/appstate');
const flowLib = require('../e2e/flow');
const { STEP_CATALOG } = require('../e2e/step-catalog');
const { execStep, guardDevice } = require('../e2e/run');
const coords = require('./coords');
const { createTreePayloadCache } = require('./tree-payload');
const perf = require('./perf');
const bsprof = require('./bsprof');
const sgdebug = require('./sgdebug');
const { PerfettoCapture, profilingDir, resolveTraceFile } = require('./perfetto');
const perfettoState = require('./perfetto-state');
const { summarizeIsolated, createPool: createSummaryPool } = require('./perfetto-summary-run');
const { StudioLease } = require('./lease');
const { sse, hubAddress, hubTokenFromEnv, HUB_TOKEN_ENV, startLanHub, QUIET_PREFIX } = require('../instrument/hub');
const { createNetProxy } = require('../instrument/net-proxy');
const { redactEvent, redact: redactData } = require('../instrument/events');
const stateSteps = require('../e2e/state-steps');
const netSteps = require('../e2e/net-steps');
const { diffLayers } = require('../instrument/state-ops');
const netRules = require('../instrument/net-rules');
const netDetail = require('./net-detail');
const { netBlock, POLICIES } = require('../instrument/net-headless');
const { createNetCtl } = require('../instrument/net-ctl');
const { startSimulator } = require('./simulator');
const deviceCommand = require('../device-command');
const deviceLeaseView = require('../device-lease-view');
const buildsRoutes = require('./builds-routes');
const deviceLease = require('../device-lease');
const studioSettings = require('./settings');
const doctor = require('../doctor');
const envWriter = require('../env-writer');
const deviceInstalled = require('../device-installed');

// Device-only routes answer 409 SIMULATOR_TARGET when Studio runs against the local simulator (--simulator).
const SIM_DEVICE_ONLY = /^\/api\/(tree|screenshot|keypress|run|connect|launch|perf(\/.*)?)$/;
const SIM_NO_NET = 'The simulator build is state-only: the Network panel needs a device (start Studio with --host).';

// Read-only view of the agent snapshot (__bt_agent) for the AppState panel: { present, seq, error, layers:
// { <name>: { state, truncated: [entries] } }, truncated: [all entries] }. The agent records every cut as
// "<layer>.<path>:<kind>" (or "*:bytes"); each layer gets its own entries so the panel marks them instead of
// showing a silently shortened value. An over-limit document is reported as an error, never cut here.
function agentLayers(roots) {
  let a;
  try { a = appstate.extractAgentState(roots); }
  catch (e) { return { present: true, seq: null, error: e.message, code: e.code || null, layers: {}, truncated: [] }; }
  const layers = {};
  for (const [name, state] of Object.entries(a.layers)) {
    const mine = a.truncated.filter((t) => typeof t === 'string' && (t.startsWith(name + '.') || t.startsWith(name + ':')));
    layers[name] = { state, truncated: mine };
  }
  return { present: a.present, seq: a.seq, error: a.error, layers, truncated: a.truncated };
}

// Mask agent layers like the live /api/state view: built-in sensitive key names plus the configured
// instrument.state.redact.paths. Applied to every read-only copy of the published state (/api/tree, run traces).
function maskAgent(agent, paths) {
  if (!agent || !agent.layers) return agent;
  const masked = redactData({ layers: Object.fromEntries(Object.entries(agent.layers).map(([k, v]) => [k, v.state])) }, paths || []).layers;
  const layers = {};
  for (const [k, v] of Object.entries(agent.layers)) layers[k] = { ...v, state: masked[k] };
  return { ...agent, layers };
}
// __bt_state (legacy published state) carries app values too: same key and path masks over its parsed `state`.
// Fails closed: the raw text is always dropped, a parse error loses the quoted input, a non-object state is hidden.
function maskPublished(pub, paths) {
  if (!pub) return pub;
  const { raw, ...rest } = pub;
  if (rest.error) rest.error = String(rest.error).replace(/^invalid JSON[\s\S]*/, 'invalid JSON');
  if (rest.state == null) return rest;
  return typeof rest.state === 'object' ? { ...rest, state: redactData(rest.state, paths || []) } : { ...rest, state: '<redacted:text>' };
}

// The published-state nodes also sit in the projected node list with their JSON in `text` and `attrs.text`: mask that
// copy too. Anything that is not the expected JSON shape becomes a placeholder, never the raw text.
function maskNodes(nodes, paths) {
  if (!Array.isArray(nodes)) return nodes;
  const PH = '<redacted:text>';
  const mask = (t, agent) => {
    try {
      const doc = JSON.parse(t);
      if (!doc || typeof doc !== 'object') return PH;
      if (!agent) return JSON.stringify(redactData(doc, paths || []));
      if (!doc.snapshot || typeof doc.snapshot !== 'object' || !doc.snapshot.layers || typeof doc.snapshot.layers !== 'object') return PH;
      const { snapshot, ...others } = doc;
      const { layers, ...snapRest } = snapshot;
      return JSON.stringify({ ...redactData(others, []), snapshot: { ...redactData(snapRest, []), layers: redactData({ layers }, paths || []).layers } });
    } catch { return PH; }
  };
  return nodes.map((n) => {
    if (!n || (n.id !== '__bt_agent' && n.id !== '__bt_state')) return n;
    const out = { ...n };
    const agent = n.id === '__bt_agent';
    if (typeof out.text === 'string') out.text = mask(out.text, agent);
    if (out.attrs && typeof out.attrs.text === 'string') out.attrs = { ...out.attrs, text: out.attrs.text === n.text && typeof out.text === 'string' ? out.text : mask(out.attrs.text, agent) };
    return out;
  });
}
// extractAppState + maskPublished that never throws (a deeply nested document must not turn into a 502 or leak raw).
function safeApp(roots, paths) {
  try { return maskPublished(appstate.extractAppState(roots), paths); }
  catch { return { present: true, state: null, error: 'unreadable' }; }
}
// A persisted or served run step: mask nodes and appState; a step that cannot be masked is shown without them.
function maskStep(step, paths) {
  const out = { ...step };
  try { out.nodes = maskNodes(step.nodes, paths); } catch { out.nodes = null; }
  try { out.appState = maskPublished(step.appState, paths); } catch { out.appState = null; }
  return out;
}

// brighttest studio — local web app that mirrors a running Roku (screenshot + resolved sgnodes overlay).
// Phase 0/1: visualize. A tiny zero-dep Node server serving static files + a JSON API over the e2e driver.
// ECP hits the device's single render thread, so all device reads go through one serialized queue.

const PUBLIC = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

// Coalesce a read: while one call is in flight, every caller shares that same promise instead of queuing
// another device round-trip. This keeps the near-instant tree and the slow (~1.1s) screenshot on
// INDEPENDENT lanes — the tree never waits behind a screenshot — while preventing either from stacking up
// under rapid polling. The page asks for a screenshot on demand (after a key press, after the tree changed, every
// 5 s idle, and from the refresh button), not on a fixed timer. (The two lanes can hit the render thread concurrently; sgnodes already retries.)
function coalesce(fn) {
  let inflight = null;
  return () => {
    if (inflight) return inflight;
    inflight = Promise.resolve().then(fn).finally(() => { inflight = null; });
    return inflight;
  };
}

// Errors the tree read can raise while the render thread is busy or the device is briefly unreachable.
// These are retryable, so /api/tree answers them with the last good tree (stale) or 503, never 502.
const TRANSIENT_TREE_CODES = new Set(['RPC_TIMEOUT', 'SGNODES_FAILED', 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED',
  'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT']);
function isTransientTreeError(e) {
  if (!e) return false;
  if (TRANSIENT_TREE_CODES.has(e.code) || (e.cause && TRANSIENT_TREE_CODES.has(e.cause.code))) return true;
  return e.name === 'TimeoutError' || e.name === 'AbortError'; // fetch AbortSignal.timeout from ecpGet
}

// Stream a saved trace as a download. Confinement + existence via resolveTraceFile; stat before headers;
// a stream error ends the response instead of throwing. `open` is injectable for tests.
function serveTraceDownload(res, dir, name, open = fs.createReadStream) {
  let full;
  try { full = resolveTraceFile(dir, name); }
  catch (e) {
    if (e.code === 'ENOENT') return sendJson(res, 404, { error: 'trace file not found' });
    return sendJson(res, 400, { error: 'bad trace file name' });
  }
  let st;
  try { st = fs.statSync(full); } catch { return sendJson(res, 404, { error: 'trace file not found' }); }
  if (!st.isFile()) return sendJson(res, 404, { error: 'trace file not found' });
  const rs = open(full);
  rs.on('error', () => {
    if (!res.headersSent) sendJson(res, 500, { error: 'could not read trace file' });
    else res.destroy();
  });
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': st.size,
    'Content-Disposition': `attachment; filename="${path.basename(full)}"`,
  });
  res.on('close', () => rs.destroy());
  rs.pipe(res);
}

function sendJson(res, code, obj) {
  if (res.headersSent) { try { res.end(); } catch { /* already closed */ } return; }
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}

const JSON_BODY_MAX = 1024 * 1024; // largest JSON request body a route accepts (no cap existed before)
// JSON request body (shared capped reader). Bad JSON throws a BodyError (400); an over-cap body throws one too (413).
const readBody = (req) => httpBody.readJson(req, { max: JSON_BODY_MAX });

const BSPROF_MAX_BYTES = 64 * 1024 * 1024; // largest .bsprof accepted by the import and the device pull
function sendBsprof(res, r, prefix) {
  if (r.ok) return sendJson(res, 200, r.result);
  if (r.code === 'PARSE') return sendJson(res, 400, { error: `${prefix}: ${r.message}` });
  return sendJson(res, r.code === 'BUSY' ? 503 : 500, { error: `${prefix}: ${r.message}`, code: r.code });
}

// Read a raw (binary) request body with a hard size cap — used for .bsprof imports and net rules.
async function readRawBody(req, maxBytes) {
  const got = await httpBody.readBody(req, { max: maxBytes });
  if (got.over) throw new httpBody.BodyError('TOO_LARGE', `body exceeds ${maxBytes} bytes`, 413);
  return got.buf;
}

// ---- Network panel (NET-N-T10; design network-interception.md 4.8) ----------------------------------------------
// `opts.net` = { proxy, events?, log?, redact?, redactPaths?, version? }: the hub's net proxy (createNetProxy) plus the
// hub's event bus and log (hub.events emits 'event', hub.log.since(seq)). Without `opts.net` Studio starts the hub
// itself while it holds the device lease (see studioHub below); with no hub every /api/net/* and /api/bt/stream route
// answers 503 NO_HUB. Every route needs the device lease (423
// otherwise, like the other device routes) and every payload is redacted with the same redactor the HAR writer uses;
// only GET /api/net/requests?raw=1 returns raw values (the panel's "show secrets" toggle). Hub tokens never appear here.
const NET_LIST_MAX = 500;          // newest entries returned by /api/net/requests
const NET_BODY_MAX = 64 * 1024;    // request body shown per entry
const NET_MOCK_BODY_MAX = 256 * 1024; // largest response body "Mock this" will inline into a rule
const NET_HAR_MAX_BYTES = 16 * 1024 * 1024; // response bodies in one HAR export; older entries are dropped past this
const NET_STREAMS_MAX = 8;
const NET_RULE_BODY_MAX = 256 * 1024;

function netHostPath(u) {
  try { const x = new URL(u); return { host: x.host, path: x.pathname + x.search }; } catch { return { host: '', path: String(u) }; }
}
const ctOf = (h) => { for (const k of Object.keys(h || {})) if (k.toLowerCase() === 'content-type') return String(h[k]); return ''; };

// Rule JSON for "Mock this": the captured response of a completed exchange, redacted. Query values the redactor
// replaced become `*` so the rule still matches; only content-type is kept as a header.
function mockRuleFor(ex, red) {
  const bodyBuf = ex.resBody();
  if (bodyBuf && bodyBuf.length > NET_MOCK_BODY_MAX) {
    const e = new Error(`response body is ${bodyBuf.length} bytes (limit ${NET_MOCK_BODY_MAX}); export the HAR and use net convert`); e.code = 'TOO_LARGE'; throw e;
  }
  let url = ex.url;
  const red1 = red.url(url);
  if (red1 !== url) {
    const q = red1.indexOf('?');
    if (q >= 0) {
      const hash = red1.indexOf('#');
      const qs = red1.slice(q + 1, hash < 0 ? undefined : hash).split('&').map((pair) => (/(^|=)(%3Credacted|<redacted)/i.test(pair) ? `${pair.slice(0, pair.indexOf('='))}=*` : pair)).join('&');
      url = red1.slice(0, q + 1) + qs;
    } else url = red1;
  }
  const rule = { method: ex.method, url, status: ex.status };
  const ct = ctOf(ex.resHeaders);
  if (ct) rule.headers = { 'content-type': ct };
  if (bodyBuf && bodyBuf.length) {
    const isText = !bodyBuf.includes(0);
    if (!isText) rule.bodyBase64 = bodyBuf.toString('base64');
    else {
      const text = red.responseBody(bodyBuf.toString('utf8'), ct);
      let parsed; let isJson = false;
      if (/(^|[/+])json\b/i.test(ct)) { try { parsed = JSON.parse(text); isJson = true; } catch { /* keep as text */ } }
      if (isJson) rule.json = parsed; else rule.body = text;
    }
  }
  return rule;
}

// Returns true when the request was a net/stream route (answered here), false to fall through.
async function handleNet(p, req, res, url, net, gate, streams, hubCtl = null, noHubMsg = null) {
  const isStream = p === '/api/bt/stream';
  if (!isStream && !(p === '/api/net' || p.startsWith('/api/net/'))) return false;
  const known = { '/api/bt/stream': ['GET'], '/api/net/requests': ['GET'], '/api/net/mock-this': ['GET'], '/api/net/entry': ['GET'], '/api/net/body': ['GET'], '/api/net/har': ['GET'], '/api/net/rules': ['GET', 'POST', 'DELETE'] }[p];
  if (!known) { sendJson(res, 404, { error: `unknown route ${p}`, code: 'NOT_FOUND' }); return true; }
  if (!known.includes(req.method)) { res.writeHead(405, { Allow: known.join(', '), 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'method not allowed', code: 'METHOD' })); return true; }
  if ((!net || !net.proxy) && hubCtl) {
    // Studio's own hub exists only while Studio holds the lease: take it (a poll acquires like any other), then wait for the hub.
    if (!(await gate(false))) return true;
    await hubCtl.ready();
    net = hubCtl.net();
  }
  if (!net || (!net.proxy && !(isStream && net.events))) { sendJson(res, 503, { error: (hubCtl && hubCtl.message()) || noHubMsg || 'no instrument hub is running in this Studio session', code: 'NO_HUB' }); return true; }
  const write = req.method !== 'GET';
  if (!(await gate(write))) return true;
  const proxy = net.proxy;
  let red;
  try { red = netRules.makeRedactor({ ...(net.redact || {}) }); } catch (e) { sendJson(res, 400, { error: e.message, code: 'NET_RULE' }); return true; }
  const q = url.searchParams;

  if (isStream) {
    if (streams.size >= NET_STREAMS_MAX) { sendJson(res, 429, { error: 'too many open streams', code: 'BUSY' }); return true; }
    const after = Number(q.get('after')) || 0;
    const out = sse(res, { retryMs: 3000 });
    const paths = net.redactPaths || [];
    const push = (ev) => out.send(redactEvent(ev, paths));
    const live = [];
    let replaying = true;
    const onEvent = (ev) => { if (replaying) live.push(ev); else push(ev); };
    if (net.events) net.events.on('event', onEvent);
    let lastSeq = after;
    if (net.log) for (const ev of net.log.since(after)) { push(ev); lastSeq = Math.max(lastSeq, ev.seq || 0); }
    replaying = false;
    for (const ev of live) if (!(ev.seq <= lastSeq)) push(ev);
    out.comment('ready');
    const beat = setInterval(() => out.comment('hb'), 15000);
    const stop = () => { clearInterval(beat); streams.delete(stop); if (net.events) net.events.removeListener('event', onEvent); out.close(); };
    streams.add(stop);
    res.on('close', stop);
    return true;
  }

  if (p === '/api/net/requests') {
    const raw = q.get('raw') === '1';
    const limit = Math.max(1, Math.min(NET_LIST_MAX, Number(q.get('limit')) || NET_LIST_MAX));
    const sizes = new Map(proxy.exchanges().map((e) => [e.id, e.resBytes]));
    const all = proxy.requests();
    const lite = q.get('lite') === '1'; // rows without request bodies (reqBytes instead): the panel's poll
    const list = all.slice(-limit).map((e) => {
      const ct = ctOf(e.headers);
      if (lite) {
        return {
          id: e.id, method: e.method, ...netHostPath(raw ? e.url : red.url(e.url)), url: raw ? e.url : red.url(e.url),
          status: e.status, ms: e.ms, source: e.source, rule: e.rule, error: e.error, bytes: sizes.has(e.id) ? sizes.get(e.id) : null,
          headers: raw ? e.headers : red.headers(e.headers), reqBytes: Buffer.byteLength(e.body),
        };
      }
      const cut = (b) => (b.length > NET_BODY_MAX ? b.slice(0, NET_BODY_MAX) : b);
      const body = raw ? cut(e.body) : cut(red.body(e.body, ct)); // redact the whole body first, then truncate
      return {
        id: e.id, method: e.method, ...netHostPath(raw ? e.url : red.url(e.url)), url: raw ? e.url : red.url(e.url),
        status: e.status, ms: e.ms, source: e.source, rule: e.rule, error: e.error, bytes: sizes.has(e.id) ? sizes.get(e.id) : null,
        headers: raw ? e.headers : red.headers(e.headers), body, bodyTruncated: e.body.length > NET_BODY_MAX,
      };
    });
    // hellos / lastHelloAt: whether the app ever dialled the hub (null when the hub reports none). No token here.
    // hellos is agent hellos + net-thread hellos (one per app thread), so it can exceed /api/state `hellos`, which counts
    // agent hellos only. agentHellos / netHellos give the split; agentHellos always equals /api/state `hellos`.
    const hello = typeof net.hello === 'function' ? net.hello() : null;
    sendJson(res, 200, { raw, total: all.length, hellos: hello ? hello.hellos : null, agentHellos: hello && hello.agentHellos !== undefined ? hello.agentHellos : null, netHellos: hello && hello.netHellos !== undefined ? hello.netHellos : null, lastHelloAt: hello ? hello.lastHelloAt : null, requests: list });
    return true;
  }

  // Details of one entry and its bodies (ADR 0051). raw=1 (or body=raw) skips redaction, as on the list.
  if (p === '/api/net/entry' || p === '/api/net/body') {
    const id = q.get('id');
    const raw = q.get('raw') === '1' || q.get('body') === 'raw';
    if (!id) { sendJson(res, 400, { error: 'missing id', code: 'BAD_REQUEST' }); return true; }
    const side = q.get('side');
    if (p === '/api/net/body' && side !== 'req' && side !== 'res') { sendJson(res, 400, { error: 'side must be req or res', code: 'BAD_REQUEST' }); return true; }
    const e = proxy.entry(id);
    if (!e) { sendJson(res, 404, { error: `no request ${id} in the log`, code: 'NOT_FOUND' }); return true; }
    if (p === '/api/net/entry') { sendJson(res, 200, netDetail.entryDetail(e, red, raw)); return true; }
    const d = netDetail.bodyDownload(e, side, red, raw);
    if (d.error) { sendJson(res, d.status, { error: d.error, code: d.status === 413 ? 'TOO_LARGE' : 'NOT_FOUND' }); return true; }
    res.writeHead(200, {
      'Content-Type': d.contentType, 'Content-Length': String(d.buf.length), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `attachment; filename="${d.name.replace(/[^\w.-]/g, '_')}"`,
    });
    res.end(d.buf);
    return true;
  }

  if (p === '/api/net/mock-this') {
    const id = q.get('id');
    const ex = id ? proxy.exchanges({ id })[0] : null;
    if (!ex) { sendJson(res, 404, { error: `no completed request ${id || '(missing id)'} in the log`, code: 'NOT_FOUND' }); return true; }
    try {
      const rule = mockRuleFor(ex, red);
      netRules.createRuleSet().add({ ...rule }); // fail here, not later in the flow
      sendJson(res, 200, { rule, step: `- mockHttp: ${JSON.stringify(rule)}` });
    } catch (e) {
      sendJson(res, e.code === 'TOO_LARGE' ? 413 : 400, { error: e.message, code: e.code || 'BAD_RULE' });
    }
    return true;
  }

  if (p === '/api/net/har') {
    const all = proxy.exchanges();
    const picked = []; let bytes = 0; let truncated = false;
    for (let i = all.length - 1; i >= 0; i--) { // newest first until the budget is spent
      const ex = all[i];
      if (bytes + ex.resBytes > NET_HAR_MAX_BYTES) { truncated = true; break; }
      bytes += ex.resBytes; picked.unshift({ ...ex, resBody: ex.resBody() });
    }
    const har = netRules.buildHar(picked, { redact: { ...(net.redact || {}) }, version: net.version || '0' });
    res.writeHead(200, {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Disposition': 'attachment; filename="brighttest-network.har"',
      ...(truncated ? { 'X-Brighttest-Truncated': '1' } : {}),
    });
    res.end(JSON.stringify(har));
    return true;
  }

  // /api/net/rules
  const ctl = createNetCtl({ proxy });
  if (req.method === 'GET') { sendJson(res, 200, { rules: proxy.ruleSet.list(), recording: !!proxy.recording }); return true; }
  if (req.method === 'DELETE') { const r = ctl.handle('reset', ''); sendJson(res, r.status, { ...r.json, rules: proxy.ruleSet.list() }); return true; }
  let text;
  try { text = await readRawBody(req, NET_RULE_BODY_MAX).then((b) => b.toString('utf8')); } catch (e) { sendJson(res, 413, { error: e.message, code: 'TOO_LARGE' }); return true; }
  let rule;
  try { rule = JSON.parse(text || '{}'); } catch { sendJson(res, 400, { error: 'body is not valid JSON' }); return true; }
  const isFault = rule && typeof rule === 'object' && (rule.kind !== undefined || rule.fault !== undefined);
  const r = ctl.handle(isFault ? 'fault' : 'mock', text);
  sendJson(res, r.status, { ...r.json, ...(r.status === 200 ? { rules: proxy.ruleSet.list() } : {}) });
  return true;
}

// ---- State inspector (STA-S-T8; design app-state-devtools.md 4.9) -----------------------------------------------
// Routes over the in-process hub (net.hub: push, stateOps, log), all behind the device lease like the net routes:
//   GET    /api/state[?id=<cmd id>][&raw=1]   last state.snapshot, recent commands (ack phase), snapshot names, hellos
//   GET    /api/state/node?id=&layer=node|m[&path=][&depth=][&raw=1]   one node's fields or a component's m through the agent `get` op (quiet, 4 s)
//   POST   /api/state/cmd                     one edit { layer?, path, value, node?, ack? } (or { ops: [...] }); 202 {id, seq, session, step}
//   GET    /api/state/snapshots[?name=][&raw=1]   names, or one snapshot's layers (the export)
//   POST   /api/state/snapshots               { action: save|restore|import, name, layers? }
//   DELETE /api/state/snapshots?name=
//   GET    /api/state/diff?a=&b=[&raw=1]      layer-scoped diff of two stored snapshots
//   GET    /api/state/actions[?raw=1]         action log: state.action events (oldest first) with hashBefore/hashAfter and the recorded snapshot name
//   POST   /api/state/actions                 { action: record, entry? } snapshot the live state onto the newest entry
//                                             { action: travel, entry }  restore the snapshot recorded on that entry
//   GET    /api/state/fixtures                names of <root>/fixtures/state/*.json
//   POST   /api/state/fixtures                { action: save, name, snapshot?, raw? } write a stored snapshot; { action: load, name } read one back into the store
// Edits go through the flow step validator (state-steps), so Studio and flows accept the same paths, layers and sizes.
// Everything is redacted like the event stream; only ?raw=1 (the panel's "show raw" toggle) returns raw values.
const STATE_BODY_MAX = 256 * 1024;
const STATE_CMDS_SHOWN = 50;
const STATE_WAIT_MS = 12000;
const STATE_READ_WAIT_MS = 4000; // simulator read: one hub snapshot round trip per GET /api/state
const NODE_ID_MAX = 256, NODE_PATH_MAX = 1024;
// Agent refusal code (`"<CODE>: message"`) to HTTP status for GET /api/state/node; an unlisted code is passed through as 502.
const NODE_REFUSALS = { NODE_NOT_FOUND: 404, M_NOT_AVAILABLE: 409, M_PATH_FORBIDDEN: 409, PATH_UNDER_NODE: 400, STATE_TOO_LARGE: 413, BAD_PATH: 400, BAD_COMMAND: 400, BAD_LAYER: 400, TYPE_MISMATCH: 400, FIELD_NOT_FOUND: 404 };
const STATE_LAYERS = ['global', 'scene', 'node', 'registry']; // the layers restore and set accept

const STATE_ROUTES = { '/api/state': ['GET'], '/api/state/node': ['GET'], '/api/state/cmd': ['POST'], '/api/state/snapshots': ['GET', 'POST', 'DELETE'], '/api/state/diff': ['GET'], '/api/state/actions': ['GET', 'POST'], '/api/state/fixtures': ['GET', 'POST'] };
const STATE_ACTIONS_SHOWN = 200;
const STATE_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const stateNameOk = (n) => typeof n === 'string' && STATE_NAME_RE.test(n) && !/^\.+$/.test(n) && n !== '__proto__';

const readCapped = (req, max) => httpBody.readBody(req, { max });
// The agent already masks secret-looking keys with "<redacted:key>" before publishing, so a placeholder is never a real value.
const hasPlaceholder = (v) => /"<redacted:[^"]*>"/.test(JSON.stringify(v === undefined ? null : v));
const countPlaceholders = (v) => (JSON.stringify(v).match(/"<redacted:[^"]*>"/g) || []).length;
const stateSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quoteYaml = (v) => JSON.stringify(v);

async function handleState(p, req, res, url, net, gate, hubCtl = null, readLayers = null, extra = {}) {
  const known = STATE_ROUTES[p];
  if (!(p === '/api/state' || p.startsWith('/api/state/'))) return false;
  if (!known) { sendJson(res, 404, { error: `unknown route ${p}`, code: 'NOT_FOUND' }); return true; }
  if (!known.includes(req.method)) { res.writeHead(405, { Allow: known.join(', '), 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'method not allowed', code: 'METHOD' })); return true; }
  if ((!net || !net.hub) && hubCtl) {
    if (!(await gate(false))) return true;
    await hubCtl.ready();
    net = hubCtl.net();
  }
  if (!net || !net.hub || !net.hub.stateOps) { sendJson(res, 503, { error: (hubCtl && hubCtl.message()) || 'no instrument hub is running in this Studio session', code: 'NO_HUB' }); return true; }
  if (!(await gate(req.method !== 'GET'))) return true;
  const hub = net.hub;
  const ops = hub.stateOps;
  const paths = net.redactPaths || [];
  const q = url.searchParams;
  const raw = q.get('raw') === '1';
  const shown = (v) => (raw ? v : redactData(v, paths));
  // A command's `result` can carry whole layers (snapshot, get): mask it with the configured paths, like the log does.
  const showCmd = (c) => (raw || !c || c.result === undefined ? c : { ...c, result: redactData(c.result, paths) });
  const showLayers = (L) => {
    return raw ? L : maskAgent({ layers: L }, paths).layers;
  };
  const fail = (status, code, message) => { sendJson(res, status, { error: message, code }); return true; };

  if (p === '/api/state') {
    if (typeof hub.watch === 'function') hub.watch(); // a viewer is polling state: ask the agent for its fast cadence
    const timed = ops.tick(Date.now());
    const id = q.get('id');
    if (id) {
      const c = ops.get(id);
      return c ? (sendJson(res, 200, { session: hub.sessionId, command: showCmd(c) }), true) : fail(404, 'NOT_FOUND', `no command ${id}`);
    }
    // The live tree is the app's __bt_agent node read over ECP (the agent only posts acks), the same source as /api/tree.
    let agent = null, readFail = null;
    if (readLayers) { try { agent = await readLayers(); } catch (e) { readFail = { message: e.message || String(e), code: e.code || null }; } }
    else if (extra.hubRead) {
      // Simulator: there is no ECP node to read, so ask the app through the hub with its existing `snapshot` op (the one
      // the snapshot routes use). The read is quiet (`sr-` id): it is not logged, not streamed, not listed, and its record
      // is dropped once consumed, so a refresh loop cannot evict the action log or the state commands.
      const simState = typeof extra.simState === 'function' ? extra.simState() : null;
      if (!(hub.hellos > 0) || (simState !== 'settling' && simState !== 'running')) {
        readFail = { message: `the simulator is not connected (state: ${simState || 'unknown'})`, code: 'SIM_NOT_CONNECTED' };
      } else {
        let full = null;
        try {
          const d = ops.prepare({ op: 'snapshot', args: {}, ack: 'applied' });
          full = hub.push({ op: d.op, args: d.args, ack: d.ack }, { ack: d.ack, quiet: true });
          const deadline = Date.now() + STATE_READ_WAIT_MS;
          let c;
          for (;;) {
            ops.tick(Date.now());
            c = ops.get(full.id);
            if (c && c.status !== 'pending') break;
            if (Date.now() >= deadline) throw Object.assign(new Error('no ack from the simulated app in time'), { code: 'ACK_TIMEOUT' });
            await stateSleep(25);
          }
          const L = c.status === 'done' && c.result && c.result.layers;
          if (!L || typeof L !== 'object') throw Object.assign(new Error(c.error || 'the simulated app returned no layers'), { code: 'CMD_FAILED' });
          const cut = Array.isArray(c.result.truncated) ? c.result.truncated.filter((t) => typeof t === 'string') : [];
          agent = { present: true, seq: null, error: null, truncated: cut, layers: Object.fromEntries(Object.entries(L).map(([k, v]) => [k, { state: v, truncated: cut.filter((t) => t.startsWith(k + '.') || t.startsWith(k + ':')) }])) };
        } catch (e) { readFail = { message: e.message || String(e), code: e.code || null }; }
        finally { if (full) ops.forget(full.id); }
      }
    }
    sendJson(res, 200, {
      session: hub.sessionId, hellos: hub.hellos || 0, lastHelloAt: hub.lastHelloAt == null ? null : hub.lastHelloAt, raw, timedOut: timed.length,
      layers: agent && agent.present && !agent.error ? showLayers(agent.layers || {}) : null,
      agentError: readFail ? readFail.message : agent && agent.error ? agent.error : null,
      agentReadFailed: !!readFail, agentCode: readFail ? readFail.code : null,
      commands: ops.list().filter((c) => !String(c.id).startsWith(QUIET_PREFIX)).slice(-STATE_CMDS_SHOWN).map(showCmd), gaps: ops.gaps, snapshots: ops.listSnapshots(),
    });
    return true;
  }

  // Action log: the app's state.action events (greenfield BTStore / config-named dispatch wrap), oldest first. An entry
  // knows the state hash before and after; a recorded entry also names the stored snapshot that time travel restores.
  const actionSnaps = extra.actionSnaps || (extra.actionSnaps = new Map()); // `${session}:${seq}` -> snapshot name
  const actionEntries = () => {
    const evs = hub.log && hub.log.since ? hub.log.since(0).filter((e) => e.kind === 'state.action') : [];
    return evs.slice(-STATE_ACTIONS_SHOWN).map((e) => {
      const d = e.data || {};
      // BrightScript AA literal keys lose their case on a device (`hashbefore`), so accept both spellings; always answer camelCase.
      const pick = (a, b) => (d[a] !== undefined ? d[a] : d[b] !== undefined ? d[b] : null);
      const hb = pick('hashBefore', 'hashbefore'), ha = pick('hashAfter', 'hashafter');
      const snap = actionSnaps.get(`${e.session || hub.sessionId}:${e.seq}`) || null;
      return { entry: e.seq, ts: e.ts, source: d.source || null, type: d.type === undefined ? null : d.type, payload: d.payload === undefined ? null : shown(d.payload),
        hashBefore: hb, hashAfter: ha, changed: hb !== null && ha !== null ? hb !== ha : null,
        snapshot: snap && ops.getSnapshot(snap) ? snap : null };
    });
  };

  if (p === '/api/state/actions' && req.method === 'GET') {
    sendJson(res, 200, { session: hub.sessionId, raw, actions: actionEntries() });
    return true;
  }

  const fixturesDir = path.join(extra.rootDir || process.cwd(), 'fixtures', 'state');
  if (p === '/api/state/fixtures' && req.method === 'GET') {
    let names = [];
    try { names = fs.readdirSync(fixturesDir).filter((f) => /\.json$/.test(f)).map((f) => f.slice(0, -5)).filter(stateNameOk).sort(); } catch { /* no fixtures yet */ }
    sendJson(res, 200, { fixtures: names });
    return true;
  }

  if (p === '/api/state/diff') {
    const a = q.get('a'), b = q.get('b');
    const la = a && ops.getSnapshot(a), lb = b && ops.getSnapshot(b);
    if (!la || !lb) return fail(404, 'NOT_FOUND', `snapshot not found: ${!la ? a : b}`);
    const wrap = (l) => ({ layers: shown(l) });
    sendJson(res, 200, { a, b, raw, diff: diffLayers(wrap(la).layers, wrap(lb).layers) });
    return true;
  }

  let body = {};
  if (req.method === 'POST') {
    const got = await readCapped(req, STATE_BODY_MAX);
    if (got.over) return fail(413, 'STATE_TOO_LARGE', `body exceeds ${STATE_BODY_MAX} bytes`);
    const text = got.buf.toString('utf8');
    try { body = JSON.parse(text || '{}'); } catch { return fail(400, 'BAD_COMMAND', 'body is not valid JSON'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, 'BAD_COMMAND', 'body must be a JSON object');
  }

  // Queue a command; a wait=true caller gets the settled command back.
  const queue = (op, args, ack) => {
    const draft = ops.prepare({ op, args, ack });
    return hub.push({ op: draft.op, args: draft.args, ack: draft.ack }, { ack: draft.ack });
  };
  const settle = async (id) => {
    const deadline = Date.now() + STATE_WAIT_MS;
    for (;;) {
      ops.tick(Date.now());
      const c = ops.get(id);
      if (c && c.status === 'done') return c;
      if (c && c.status !== 'pending') throw Object.assign(new Error(`${c.error || c.status} (ack phase reached: ${c.phase || 'none'})`), { code: 'CMD_FAILED' });
      if (Date.now() >= deadline) throw Object.assign(new Error('no ack from the app in time'), { code: 'ACK_TIMEOUT' });
      await stateSleep(25);
    }
  };
  const typed = (e) => fail(e && (e.code === 'STATE_TOO_LARGE' || e.code === 'TOO_LARGE') ? 413 : e && e.code === 'STORE_FULL' ? 409 : 400, (e && e.code) || 'BAD_COMMAND', e.message);

  // One node's fields (layer node) or one component's `m`, read through the agent's existing `get` op (ADR 0048). Quiet like
  // the simulator read: not logged, not streamed, record dropped after use. No ECP request, no device-queue slot.
  if (p === '/api/state/node') {
    const id = q.get('id'), layer = q.get('layer'), pth = q.get('path'), depthRaw = q.get('depth');
    if (!id) return fail(400, 'BAD_COMMAND', 'id is required');
    if (id.length > NODE_ID_MAX) return fail(400, 'BAD_COMMAND', `id is over ${NODE_ID_MAX} characters`);
    if (layer !== 'node' && layer !== 'm') return fail(400, 'BAD_COMMAND', 'layer must be node or m');
    if (pth !== null && (pth.length > NODE_PATH_MAX || !pth || /(^\.|\.$|\.\.)/.test(pth))) return fail(400, 'BAD_COMMAND', pth && pth.length > NODE_PATH_MAX ? `path is over ${NODE_PATH_MAX} characters` : 'path must be a dotted path like user.tier');
    let depth;
    if (depthRaw !== null) {
      depth = /^\d{1,3}$/.test(depthRaw) ? Number(depthRaw) : 0;
      if (depth < 1) return fail(400, 'BAD_COMMAND', 'depth must be a positive integer');
    }
    if (!(hub.hellos > 0)) return fail(409, 'STATE_NOT_INSTRUMENTED', 'no agent.hello seen: the app build is not instrumented or has not connected to the hub yet');
    const args = { layer, node: { id } };
    if (pth) args.path = pth;
    if (depth !== undefined) args.depth = depth;
    let full = null;
    try {
      const d = ops.prepare({ op: 'get', args, ack: 'applied' });
      full = hub.push({ op: d.op, args: d.args, ack: d.ack }, { ack: d.ack, quiet: true });
      const deadline = Date.now() + STATE_READ_WAIT_MS;
      let c;
      for (;;) {
        ops.tick(Date.now());
        c = ops.get(full.id);
        if (c && c.status !== 'pending') break;
        if (Date.now() >= deadline) return fail(504, 'ACK_TIMEOUT', 'no answer from the app in time');
        await stateSleep(25);
      }
      if (c.status === 'timeout') return fail(504, 'ACK_TIMEOUT', c.error || 'no answer from the app in time');
      if (c.status !== 'done') {
        const m = /^([A-Z][A-Z0-9_]*): ?([\s\S]*)$/.exec(String(c.error || ''));
        const code = m ? m[1] : 'CMD_FAILED';
        return fail(m && NODE_REFUSALS[code] ? NODE_REFUSALS[code] : 502, code, m ? m[2] : String(c.error || 'the app refused the read'));
      }
      const r = c.result && typeof c.result === 'object' ? c.result : {};
      const found = r.found === true;
      const root = [layer, ...(pth ? pth.split('.') : [])];
      // Mask rooted the way the agent roots it (node.<path>, m.<path>) so a configured path hits the same keys here.
      const mask = (v) => {
        if (raw) return v;
        let cur = redactData(root.reduceRight((acc, seg) => ({ [seg]: acc }), v), paths);
        for (const seg of root) cur = cur && typeof cur === 'object' ? cur[seg] : cur;
        return cur;
      };
      const value = found ? mask(r.value === undefined ? null : r.value) : null;
      sendJson(res, 200, {
        id, layer, path: pth || '', found, value,
        truncated: Array.isArray(r.truncated) ? r.truncated.filter((t) => typeof t === 'string') : [],
        depth: Number.isInteger(r.depth) ? r.depth : null,
        redacted: found && hasPlaceholder(value),
      });
    } catch (e) { return typed(e); }
    finally { if (full) ops.forget(full.id); }
    return true;
  }

  if (p === '/api/state/cmd') {
    let step;
    try {
      const arg = { ...body };
      if (arg.layer === undefined) arg.layer = 'global';
      step = stateSteps.normalizeStep('setState', arg, 0, class extends Error {});
    } catch (e) { return fail(400, 'BAD_COMMAND', String(e.message).replace(/^line 0: /, '')); }
    if (hasPlaceholder([step.value, step.ops])) return fail(400, 'REDACTED_VALUE', 'the value is a <redacted:...> placeholder (a masked field, not a real value); writing it would put that text into the app. Enter the real value');
    if (step.layer === 'registry' && step.path && step.path.split('.').length !== 2) return fail(400, 'BAD_COMMAND', 'registry edits are one <section>.<key> value at a time; a nested path would write the wrong key. Edit the whole value instead');
    if (!(hub.hellos > 0)) return fail(409, 'STATE_NOT_INSTRUMENTED', 'no agent.hello seen: the app build is not instrumented or has not connected to the hub yet');
    try {
      const cmd = stateSteps.setStateCommand(step);
      const full = queue(cmd.op, cmd.args, step.ack || 'applied');
      const { line, op, ...flow } = step; // eslint-disable-line no-unused-vars
      const text = `- setState: { ${Object.entries(flow).map(([k, v]) => `${k}: ${quoteYaml(v)}`).join(', ')} }`;
      sendJson(res, 202, { id: full.id, seq: full.seq, session: hub.sessionId, step: text });
    } catch (e) { return typed(e); }
    return true;
  }

  if (p === '/api/state/actions') {
    const list = actionEntries();
    const entry = body.entry === undefined ? null : Number(body.entry);
    if (body.action === 'record') {
      const newest = list[list.length - 1];
      if (!newest) return fail(404, 'NOT_FOUND', 'the action log is empty');
      if (entry !== null && entry !== newest.entry) return fail(409, 'STALE_ENTRY', `the live state is the state after the newest entry (${newest.entry}); older entries cannot be recorded now`);
      if (!(hub.hellos > 0)) return fail(409, 'STATE_NOT_INSTRUMENTED', 'no agent.hello seen: the app build is not instrumented or has not connected to the hub yet');
      const snapName = `act-${newest.entry}`;
      try {
        const c = await settle(queue('snapshot', { name: snapName }, 'applied').id);
        const layers = c.result && c.result.layers;
        if (!layers || typeof layers !== 'object') return fail(502, 'CMD_FAILED', 'the agent returned no layers');
        ops.saveSnapshot(snapName, layers, Date.now());
      } catch (e) {
        if (e && (e.code === 'CMD_FAILED' || e.code === 'ACK_TIMEOUT')) return fail(502, e.code, e.message);
        return typed(e);
      }
      actionSnaps.set(`${hub.sessionId}:${newest.entry}`, snapName);
      sendJson(res, 200, { ok: true, entry: newest.entry, snapshot: snapName, actions: actionEntries() });
      return true;
    }
    if (body.action === 'travel') {
      const found = entry !== null && list.find((a) => a.entry === entry);
      if (!found) return fail(404, 'NOT_FOUND', `no action log entry ${body.entry}`);
      if (!found.snapshot) return fail(409, 'NO_SNAPSHOT', `entry ${found.entry} has no recorded snapshot; record one while it is the newest entry`);
      if (!(hub.hellos > 0)) return fail(409, 'STATE_NOT_INSTRUMENTED', 'no agent.hello seen: the app build is not instrumented or has not connected to the hub yet');
      const layers = ops.getSnapshot(found.snapshot);
      const skipped = countPlaceholders(layers);
      const full = queue('restore', { name: found.snapshot, layers }, body.ack === 'reflected' ? 'reflected' : 'applied');
      sendJson(res, 202, { id: full.id, seq: full.seq, session: hub.sessionId, entry: found.entry, snapshot: found.snapshot, hashAfter: found.hashAfter,
        note: `restores the recorded state only; effects of later actions (network, registry, tasks) are not undone${skipped ? `; ${skipped} redacted value${skipped === 1 ? '' : 's'} will be skipped` : ''}` });
      return true;
    }
    return fail(400, 'BAD_COMMAND', 'action must be record or travel');
  }

  if (p === '/api/state/fixtures') {
    if (!stateNameOk(body.name)) return fail(400, 'BAD_COMMAND', 'name must be 1-64 letters, digits, "_", "-" or ".", and not "." / ".." / "__proto__"');
    const file = path.join(fixturesDir, `${body.name}.json`);
    if (body.action === 'save') {
      const layers = ops.getSnapshot(body.snapshot === undefined ? body.name : body.snapshot);
      if (!layers) return fail(404, 'NOT_FOUND', `snapshot not found: ${body.snapshot === undefined ? body.name : body.snapshot}`);
      const out = body.raw === true ? layers : redactData({ layers }, paths).layers; // redacted by default, like the export
      fs.mkdirSync(fixturesDir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ v: 1, name: body.name, layers: out }, null, 2) + '\n');
      sendJson(res, 200, { ok: true, name: body.name, file: `fixtures/state/${body.name}.json`, redacted: body.raw !== true });
      return true;
    }
    if (body.action === 'load') {
      let doc;
      try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fail(404, 'NOT_FOUND', e && e.code === 'ENOENT' ? `fixture not found: ${body.name}` : `fixture ${body.name} is not valid JSON`); }
      const layers = doc && doc.layers;
      if (!layers || typeof layers !== 'object' || Array.isArray(layers)) return fail(400, 'BAD_COMMAND', `fixture ${body.name} has no layers object`);
      const bad = Object.keys(layers).filter((k) => !STATE_LAYERS.includes(k));
      if (bad.length) return fail(400, 'BAD_COMMAND', `fixture: unknown layer ${bad.map((k) => JSON.stringify(k)).join(', ')} (allowed: ${STATE_LAYERS.join(', ')})`);
      try { ops.saveSnapshot(body.name, layers, Date.now()); } catch (e) { return typed(e); }
      sendJson(res, 200, { ok: true, name: body.name, snapshots: ops.listSnapshots() });
      return true;
    }
    return fail(400, 'BAD_COMMAND', 'action must be save or load');
  }

  // /api/state/snapshots
  if (req.method === 'GET') {
    const name = q.get('name');
    if (!name) { sendJson(res, 200, { snapshots: ops.listSnapshots() }); return true; }
    const layers = ops.getSnapshot(name);
    if (!layers) return fail(404, 'NOT_FOUND', `snapshot not found: ${name}`);
    sendJson(res, 200, { name, raw, layers: shown(layers) });
    return true;
  }
  if (req.method === 'DELETE') {
    const name = q.get('name');
    if (!name || !ops.deleteSnapshot(name)) return fail(404, 'NOT_FOUND', `snapshot not found: ${name}`);
    sendJson(res, 200, { ok: true, snapshots: ops.listSnapshots() });
    return true;
  }
  const NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
  const name = body.name;
  if (typeof name !== 'string' || !NAME_RE.test(name) || /^\.+$/.test(name) || name === '__proto__') return fail(400, 'BAD_COMMAND', 'name must be 1-64 letters, digits, "_", "-" or ".", and not "." / ".." / "__proto__"');
  try {
    if (body.action === 'import') {
      if (!body.layers || typeof body.layers !== 'object' || Array.isArray(body.layers)) return fail(400, 'BAD_COMMAND', 'import needs layers: { <layer>: ... }');
      const bad = Object.keys(body.layers).filter((k) => !STATE_LAYERS.includes(k));
      if (bad.length) return fail(400, 'BAD_COMMAND', `import: unknown layer ${bad.map((k) => JSON.stringify(k)).join(', ')} (allowed: ${STATE_LAYERS.join(', ')})`);
      ops.saveSnapshot(name, body.layers, Date.now());
      sendJson(res, 200, { ok: true, name, snapshots: ops.listSnapshots() });
      return true;
    }
    if (!(hub.hellos > 0)) return fail(409, 'STATE_NOT_INSTRUMENTED', 'no agent.hello seen: the app build is not instrumented or has not connected to the hub yet');
    if (body.action === 'save') {
      const c = await settle(queue('snapshot', { name }, 'applied').id);
      const layers = c.result && c.result.layers;
      if (!layers || typeof layers !== 'object') return fail(502, 'CMD_FAILED', 'the agent returned no layers');
      ops.saveSnapshot(name, layers, Date.now());
      sendJson(res, 200, { ok: true, name, snapshots: ops.listSnapshots() });
      return true;
    }
    if (body.action === 'restore') {
      const layers = ops.getSnapshot(name);
      if (!layers) return fail(404, 'NOT_FOUND', `snapshot not found: ${name}`);
      const skipped = countPlaceholders(layers);
      const full = queue('restore', { name, layers }, body.ack === 'reflected' ? 'reflected' : 'applied');
      sendJson(res, 202, { id: full.id, seq: full.seq, session: hub.sessionId, step: `- restore: ${quoteYaml(name)}`,
        ...(skipped ? { note: `${skipped} redacted value${skipped === 1 ? '' : 's'} (<redacted:...> markers) will be skipped on restore` } : {}) });
      return true;
    }
    return fail(400, 'BAD_COMMAND', 'action must be save, restore or import');
  } catch (e) {
    if (e && (e.code === 'CMD_FAILED' || e.code === 'ACK_TIMEOUT')) return fail(502, e.code, e.message);
    return typed(e);
  }
}

// The error path of a request handler. Before headers it answers JSON; after them the status line is gone, so the
// stream is ended (or the socket destroyed when it is no longer writable) and the failure is logged once. Never throws.
function failResponse(res, e, log) {
  try {
    const msg = (e && e.message) || String(e);
    if (res.headersSent) {
      if (log) log(`[brighttest studio] handler failed after the response started: ${msg}`);
      if (res.writableEnded) return;
      if (res.writable === false || res.destroyed) { if (res.destroy) res.destroy(); } else res.end();
      return;
    }
    sendJson(res, e instanceof httpBody.BodyError ? e.status : 502, { error: msg, code: (e && e.code) || null });
  } catch { try { if (res.destroy) res.destroy(); } catch { /* nothing left to do */ } }
}

// Process-level safety net while Studio runs: log, release the device lease through `release`, then exit non-zero.
// `proc` and `exit` are injectable; the exit is bounded by `timeoutMs` in case the release hangs. Returns a remover.
function installProcessGuards({ proc = process, log, release, exit = (c) => process.exit(c), timeoutMs = 2000, setTimer = setTimeout } = {}) {
  let handling = false;
  const handle = (kind) => (err) => {
    if (handling) return;
    handling = true;
    try { log(`[brighttest studio] ${kind}: ${(err && err.stack) || err}`); } catch { /* keep going */ }
    let done = false;
    const finish = () => { if (done) return; done = true; exit(1); };
    setTimer(finish, timeoutMs);
    try { Promise.resolve(release()).then(finish, finish); } catch { finish(); }
  };
  const onRej = handle('unhandled rejection');
  const onExc = handle('uncaught exception');
  proc.on('unhandledRejection', onRej);
  proc.on('uncaughtException', onExc);
  return () => { proc.removeListener('unhandledRejection', onRej); proc.removeListener('uncaughtException', onExc); };
}

function serveStatic(res, urlPath) {
  const file = urlPath === '/' ? 'index.html' : urlPath.replace(/^\//, '');
  const full = path.join(PUBLIC, path.normalize(file));
  if (!full.startsWith(PUBLIC)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    res.end(data);
  });
}

// Run traces for the time-travel viewer, PERSISTED to disk under <rootDir>/.brighttest/studio/runs so
// they survive restarts: each run is a dir <id>/ with meta.json (run fields + one summary per step), a
// <step>.jpg frame and a <step>.nodes.json (the step's nodes and app state). Memory holds only the summaries;
// frames and node files are read from disk when a request asks for them, and masked with the redact paths in
// force at that moment. Runs stored by the older layout (nodes inside meta.json) are still served from there.
let traceSeq = 0;
const MAX_RUNS = 20;
const runs = []; // oldest → newest (metadata and step summaries only)
const findRun = (id) => runs.find((r) => r.id === id);
const runFramePath = (dir, id, step) => path.join(dir, String(id), `${step}.jpg`);
const runNodesPath = (dir, id, step) => path.join(dir, String(id), `${step}.nodes.json`);
// Atomic: write to <file>.tmp then rename, so a crash never leaves a truncated file.
const writeMetaFile = (file, text) => { fs.writeFileSync(file + '.tmp', text); fs.renameSync(file + '.tmp', file); };
const writeMeta = (dir, run) => { try { writeMetaFile(path.join(dir, String(run.id), 'meta.json'), JSON.stringify({ id: run.id, flow: run.flow, startedAt: run.startedAt, ok: run.ok, steps: run.steps, ...(run.stopped ? { stopped: true, stoppedAt: run.stoppedAt, reason: run.reason } : {}) })); } catch {} };
// A step as kept in memory and in meta.json: everything except the (large) nodes and appState.
const stepSummary = (st) => { const { nodes, appState, ...rest } = st; return rest; };
// Store a captured step: its nodes and appState go to their own file, the run keeps the summary.
function addRunStep(dir, run, rec) {
  const summary = stepSummary(rec);
  if (rec.nodes != null || rec.appState != null) {
    try { writeMetaFile(runNodesPath(dir, run.id, rec.index), JSON.stringify({ nodes: rec.nodes == null ? null : rec.nodes, appState: rec.appState == null ? null : rec.appState })); summary.nodesFile = true; } catch {}
  }
  run.steps.push(summary);
}
// One step with its nodes and appState read from disk and masked now. Unknown step: null.
function readRunStep(dir, run, index, paths) {
  const st = run.steps.find((x) => x.index === index);
  if (!st) return null;
  let stored = {};
  try {
    if (st.nodesFile) stored = JSON.parse(fs.readFileSync(runNodesPath(dir, run.id, st.index), 'utf8'));
    else if (st.legacyNodes) { const old = JSON.parse(fs.readFileSync(path.join(dir, String(run.id), 'meta.json'), 'utf8')); stored = (old.steps || []).find((x) => x && x.index === index) || {}; }
  } catch { stored = {}; }
  const { nodesFile, legacyNodes, ...pub } = st;
  return maskStep({ ...pub, nodes: stored.nodes == null ? null : stored.nodes, appState: stored.appState == null ? null : stored.appState }, paths);
}

// Startup reads the meta.json of the newest MAX_RUNS runs only: older runs are never opened, step files are not
// opened and nothing is re-masked (masking happens on serve). Their ids stay reserved through traceSeq.
function loadRuns(dir) {
  runs.length = 0; traceSeq = 0;
  let ids;
  try { ids = fs.readdirSync(dir).filter((n) => /^\d+$/.test(n)).map(Number).sort((a, b) => a - b); } catch { return; }
  if (ids.length) traceSeq = ids[ids.length - 1];
  for (const id of ids.slice(-MAX_RUNS)) {
    try {
      const run = JSON.parse(fs.readFileSync(path.join(dir, String(id), 'meta.json'), 'utf8'));
      traceSeq = Math.max(traceSeq, id);
      if (!Array.isArray(run.steps)) continue; // not a run trace: skip, but keep its id reserved
      // Older layout: nodes sit inside meta.json. Drop them from memory and remember to read them from there.
      run.steps = run.steps.map((st) => ('nodes' in st || 'appState' in st) && !st.nodesFile ? { ...stepSummary(st), legacyNodes: true } : st);
      runs.push(run);
    }
    catch { /* skip corrupt */ }
  }
}
function pruneRuns(dir) {
  while (runs.length > MAX_RUNS) {
    const old = runs.shift();
    try { fs.rmSync(path.join(dir, String(old.id)), { recursive: true, force: true }); } catch {}
  }
}

// Ops whose command may already be queued on the hub when Stop returns (the app can still apply it).
const STOP_MAY_APPLY = new Set(['setState', 'snapshot', 'restore', 'callFunc']);

// Run a flow on the device, streaming per-step results over SSE. Reuses the e2e runner's execStep so studio
// playback matches `brighttest e2e run`. After each step it writes a frame (screenshot) to disk + captures
// the node tree so the run can be scrubbed later (persisted). Stops at the first failure.
// A launch step against a dev channel that is already running does nothing on a device (ECP ignores a launch of the
// resident app), so a stale channel would be reused and a net or state step then fails with a handshake error. Press
// Home first, as the CLI's hygiene does, so the launch starts the channel cold. A failure here is the real cause and
// is reported as such. An unreadable active-app query is not a failure: the launch goes ahead as before.
const RELAUNCH_SETTLE_MS = 800;
async function relaunchRunningDev(ctx) {
  const appId = ctx.opts.app || ctx.flow.appId || 'dev';
  if (appId !== 'dev') return;
  let front;
  try { front = await ctx.device.activeApp(); } catch { return; }
  if (!front || front.home || front.id !== 'dev') return;
  try {
    await ctx.device.keypress('Home');
    await new Promise((r) => setTimeout(r, RELAUNCH_SETTLE_MS));
  } catch (e) {
    if (ctx.signal && ctx.signal.aborted) throw e;
    throw new Error(`relaunch of the running dev channel failed: ${e.message}`);
  }
}

async function runFlowSSE(res, full, rel, device, app, runsDir, screen, signal, maskPaths = [], hubInfo = {}, ctl = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
  let flow;
  try { flow = flowLib.loadFlow(full); }
  catch (e) { send({ type: 'error', error: e.message }); return res.end(); }

  // The step context carries the abort signal and a guarded device: once the lease is lost or released,
  // every device call (inside a count press, a poll, a sub-flow) throws instead of reaching the device.
  const gdev = guardDevice(device, signal); // per-step capture goes through the same guard
  const ctx = {
    device: gdev, signal,
    stepTimeoutMs: (flow.config && flow.config.timeout ? flow.config.timeout : 10) * 1000,
    opts: { app }, flow, launchParams: {},
    noSystemDialog: !!(flow.config && flow.config.noSystemDialog === true),
    deviceInfo: null,
  };
  try { ctx.deviceInfo = await device.deviceInfo(); } catch { /* unknown values make requires: unmet, with that reason */ }
  if (flow.requires) { // flow-level requires: skip before the first step; no device call beyond the info read above
    const why = flowLib.checkRequires(flow.requires, ctx.deviceInfo);
    if (why) { send({ type: 'skipped', reason: why }); send({ type: 'done', ok: true, skipped: why }); return res.end(); }
  }
  // State and network steps run through Studio's hub, set up exactly as `e2e run` does. A flow that needs the hub
  // when there is none fails here, before step 1, with the hub's own message.
  const hubNet = hubInfo.net || null;
  const hubCfg = hubInfo.cfg || {};
  const prevUnmatched = hubNet && hubNet.proxy ? hubNet.proxy.unmatched : undefined; // beginFlow overwrites it
  const begunNet = netSteps.beginFlow(flow, hubNet && hubNet.proxy ? { proxy: hubNet.proxy } : null, hubNet && hubNet.hub, hubCfg);
  const restoreUnmatched = () => { if (begunNet.net) { try { hubNet.proxy.setUnmatched(prevUnmatched); } catch { /* best-effort */ } } };
  const noHubMsg = () => (hubInfo.message && hubInfo.message()) || null;
  if (begunNet.error) {
    restoreUnmatched(); netSteps.endFlow(begunNet.net);
    send({ type: 'error', error: (!hubNet && noHubMsg()) || begunNet.error, code: /^config\.net/.test(begunNet.error) ? 'NET_CONFIG' : 'NO_HUB' });
    return res.end();
  }
  const begunState = stateSteps.beginFlow(flow, hubNet && hubNet.hub, hubCfg, 'studio', { helloBase: 0 });
  if (begunState.error) {
    restoreUnmatched(); netSteps.endFlow(begunNet.net);
    send({ type: 'error', error: (!(hubNet && hubNet.hub) && noHubMsg()) || begunState.error, code: /callable/.test(begunState.error) ? 'STATE_CALLABLE' : 'NO_HUB' });
    return res.end();
  }
  ctx.net = begunNet.net; ctx.state = begunState.state;
  const endRun = () => { netSteps.endFlow(ctx.net); stateSteps.endFlow(ctx.state); restoreUnmatched(); };
  try { return await runFlowBody(); } finally { endRun(); }

  async function runFlowBody() {
  const runId = ++traceSeq;
  ctl.id = runId; // the stop route matches on it
  const run = { id: runId, flow: rel || path.basename(full), startedAt: Date.now(), ok: null, steps: [] };
  runs.push(run);
  try { fs.mkdirSync(path.join(runsDir, String(runId)), { recursive: true }); } catch {}

  send({ type: 'start', runId, flow: run.flow, steps: flow.steps.map((s, i) => ({ index: i, op: s.op, line: s.line })) });

  // The device lease was lost or released: stop at once, touch the device no more, end the stream.
  const userStopped = () => !!(ctl.ac && ctl.ac.signal.aborted);
  // The user pressed Stop (or closed the stream): the run is saved as "stopped" at step i, the lease stays held.
  const stopRun = (i, midStep) => {
    const reason = String(ctl.ac.signal.reason || 'stopped');
    const step = flow.steps[i];
    const needsAck = midStep && step && STOP_MAY_APPLY.has(step.op);
    const detail = !midStep ? 'stopped before the step ran'
      : needsAck ? 'stopped while waiting for the ack; the command may still apply' : 'stopped while the step was running';
    const rec = { index: i, op: step ? step.op : null, status: 'stopped', detail, selector: (step && step.selector) || null, scene: null, nodes: null, appState: null, frame: false };
    addRunStep(runsDir, run, rec);
    run.ok = false; run.stopped = true; run.stoppedAt = i; run.reason = reason;
    writeMeta(runsDir, run); pruneRuns(runsDir);
    send({ type: 'step', ...rec, error: null, runId });
    send({ type: 'stopped', runId, index: i, reason });
    send({ type: 'done', ok: false, stopped: true, runId });
    return res.end();
  };
  const abortRun = (i, midStep) => {
    if (userStopped()) return stopRun(i, midStep);
    const reason = String((signal && signal.reason) || 'device lease lost');
    run.ok = false; writeMeta(runsDir, run); pruneRuns(runsDir);
    send({ type: 'aborted', reason, runId });
    send({ type: 'done', ok: false, aborted: true, runId });
    return res.end();
  };
  const aborted = signal ? new Promise((r) => { if (signal.aborted) r('aborted'); else signal.addEventListener('abort', () => r('aborted'), { once: true }); }) : null;

  for (let i = 0; i < flow.steps.length; i++) {
    if (signal && signal.aborted) return abortRun(i, false);
    const step = flow.steps[i];
    send({ type: 'step', index: i, op: step.op, status: 'running', selector: step.selector || null });

    let status = 'pass', detail = '', error = null;
    try {
      const exec = Promise.resolve(step.op === 'launch' ? relaunchRunningDev(ctx).then(() => execStep(step, ctx)) : execStep(step, ctx));
      if (aborted) exec.catch(() => {}); // an abandoned step's late failure is not reported
      const r = aborted ? await Promise.race([exec, aborted]) : await exec;
      if (r === 'aborted' && signal.aborted) return abortRun(i, true);
      detail = (r && r.detail) || '';
    }
    catch (e) {
      if (e && e.code === 'REQUIRES_UNMET') { // a skip, not a failed step
        run.ok = true; writeMeta(runsDir, run); pruneRuns(runsDir);
        send({ type: 'step', index: i, op: step.op, status: 'skipped', detail: e.message, runId });
        send({ type: 'done', ok: true, skipped: e.message, runId });
        return res.end();
      }
      status = 'fail'; error = e.message;
    }
    if (signal && signal.aborted) return abortRun(i, true);

    // Capture the resulting state for the trace (best-effort — a capture failure never fails the run).
    let scene = null, nodes = null, appState = null, frame = false;
    try {
      const tree = await sg.fetchTree(gdev, { retries: 2, backoffMs: 150 });
      const proj = coords.project(tree.roots, { screen, layout: appstate.extractLayoutHints(tree.roots) });
      scene = proj.scene;
      nodes = maskNodes(proj.nodes, maskPaths);
      appState = safeApp(tree.roots, maskPaths);
    } catch {}
    // The dev screenshot endpoint 404s momentarily during transitions — retry once so fewer steps are frameless.
    for (let a = 0; a < 2 && !frame; a++) {
      try { const shot = await gdev.screenshot(); fs.writeFileSync(runFramePath(runsDir, runId, i), shot.buffer); frame = true; }
      catch { await new Promise((r) => setTimeout(r, 300)); }
    }

    const rec = { index: i, op: step.op, status, detail: error || detail, selector: step.selector || null, scene, nodes, appState, frame };
    addRunStep(runsDir, run, rec);
    send({ type: 'step', ...rec, error, runId });
    if (status === 'fail') { run.ok = false; writeMeta(runsDir, run); pruneRuns(runsDir); send({ type: 'done', ok: false, runId }); return res.end(); }
  }
  run.ok = true;
  writeMeta(runsDir, run); pruneRuns(runsDir);
  send({ type: 'done', ok: true, runId });
  res.end();
  }
}

// Loopback-only request guard (DNS rebinding, cross-site form posts, no-cors fetches).
// Returns null if the request may proceed, else { code, error }.
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const hostnameOf = (hostHeader) => {
  const m = /^(\[[^\]]*\]|[^:]*)(?::\d+)?$/.exec(String(hostHeader || '').trim().toLowerCase());
  return m ? m[1].replace(/\.$/, '') : null; // drop port and one trailing dot
};
function guardRequest(req, port) {
  const host = hostnameOf(req.headers.host);
  if (!host || !LOOPBACK_HOSTS.has(host)) return { code: 403, error: 'forbidden host' };
  const sfs = req.headers['sec-fetch-site'];
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') return { code: 403, error: 'cross-site request refused' };
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let ok = false;
    try { const o = new URL(origin); ok = o.protocol === 'http:' && LOOPBACK_HOSTS.has(o.hostname.replace(/\.$/, '')) && Number(o.port || 80) === port; } catch { /* "null" etc. */ }
    if (!ok) return { code: 403, error: 'forbidden origin' };
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const urlPath = req.url.split('?')[0];
    const raw = (urlPath === '/api/perf/bsprof' && ct === 'application/octet-stream') // .bsprof import
      || (req.method === 'POST' && urlPath === '/api/builds' && (ct === 'application/zip' || ct === 'application/octet-stream')); // build upload
    if (ct !== 'application/json' && !raw) return { code: 415, error: 'content-type must be application/json' };
  }
  return null;
}

// Start the studio server. Returns the http.Server (for tests/shutdown). `rootDir`/`flowsDir` scope the
// real project flow files the studio reads and writes (defaults: cwd and cwd/flows).
// Resolve Studio's device with the same rules as the CLI lanes (lib/device-command.js): an explicit host is
// kept as given; with none, ROKU_HOST/ROKU_PASSWORD or exactly one cached device is used, several cached
// devices start Studio with no device (never a guess; { cachedCount } says so, the Devices page connects), and a host with no known password fails like the lanes do. Nothing known: device-less.
// A pool member's password, by the same rule as the pool preflight (flag, ROKU_PASSWORD, .env, device cache).
function memberPassword(host, opts = {}) { return devices.resolveDevice({ host, password: opts.password }).password; }

function resolveStudioTarget({ host, password } = {}) {
  if (host) {
    // Explicit host kept as given; its password comes from the flag, then ROKU_PASSWORD/.env/cache (as the lanes).
    const p = deviceCommand.resolveTarget({ host, password }).password;
    if (!p) throw new Error(`no password for device ${host}: pass --password or set ROKU_PASSWORD`);
    return { host, password: p };
  }
  // Several cached devices and nothing chosen: device-less, unlike the lanes (which exit 2). Never pick one.
  if (deviceCommand.ambiguousHostMessage({})) return { host: null, password: null, cachedCount: devices.cachedDevices().length };
  const t = deviceCommand.resolveTarget({ password });
  if (!t.host) return { host: null, password: null };
  if (!t.password) throw new Error(`no password for device ${t.host}: pass --password or set ROKU_PASSWORD`);
  return { host: t.host, password: t.password };
}

// Studio's instrument hub (STUDIO-HUB-WIRE). Started while Studio holds the device lease, stopped when the lease is
// released or lost and when the server stops. Host and port come from instrument.hub.* (hubAddress), the token from
// BRIGHTTEST_HUB_TOKEN (32 lowercase hex); the token is never logged or returned. The Studio-side proxy emits into
// the hub log so the Network panel sees its traffic. `seam` = { startLanHub, env, log } (tests).
// instrument.state.redact.paths from brighttest.json: the masks the agent and the hub log apply to state values.
function statePaths(cfg) {
  const r = cfg && cfg.instrument && cfg.instrument.state && cfg.instrument.state.redact;
  return r && Array.isArray(r.paths) ? r.paths.filter((v) => typeof v === 'string') : [];
}

// The one-line hub state Studio prints at startup (and any warning), decided from what is known before the lease:
// { line, warn }. The hub itself starts later, while Studio holds the device lease. `why` names a missing hub.
function hubNotice({ host, cfg, env = process.env, pool = false, sim = false } = {}) {
  if (sim) return { line: 'hub: on (simulator)', warn: null };
  if (pool) return { line: 'hub: off (device pool: the hub is bound to one host; start with --host <ip>)', warn: null };
  if (!host) return { line: 'hub: off (no device)', warn: null };
  if (!hubTokenFromEnv(env)) {
    const set = typeof env[HUB_TOKEN_ENV] === 'string' && env[HUB_TOKEN_ENV] !== '';
    return { line: `hub: off (${set ? `${HUB_TOKEN_ENV} is malformed, it must be 32 lowercase hex characters` : `${HUB_TOKEN_ENV} not set`})`, warn: null };
  }
  let addr;
  try { addr = hubAddress(cfg); } catch (e) { return { line: `hub: off (${e.message})`, warn: null }; }
  const nb = netBlock(cfg);
  const hosts = Array.isArray(nb.upstreamHosts) ? nb.upstreamHosts.length : 0;
  const warn = hosts === 0 && nb.unmatched !== 'fail'
    ? 'warning: passthrough allow-list is empty (instrument.net.upstreamHosts): every passthrough request is refused (403) unless a flow\'s config.net.upstreamHosts adds hosts'
    : null;
  return { line: `hub: on (port ${addr.port}, passthrough to ${hosts} host${hosts === 1 ? '' : 's'})`, warn };
}

function studioHub({ host, cfg, seam = {}, log = () => {} }) {
  const env = seam.env || process.env;
  const start = seam.startLanHub || startLanHub;
  let cur = null;       // { hub, proxy, net }
  let pending = null;
  let gen = 0;
  let message = null;
  const noToken = `no instrument hub: Studio could not start one because ${HUB_TOKEN_ENV} is missing or not 32 lowercase hex characters; set it (the same value the app was built with via instrument build --net) and restart Studio`;
  const shutdown = async () => {
    const c = cur; cur = null;
    if (!c) return;
    try { c.proxy.close(); } catch { /* best-effort */ }
    try { await c.hub.stop(); } catch { /* best-effort */ }
    rmBodyDir();
  };
  // Bodies over 1 MB spill to a per-session temp dir (ADR 0051); removed when the hub stops and on process exit.
  const bodyDir = seam.bodyDir || path.join(os.tmpdir(), `brighttest-studio-${process.pid}`, 'net-bodies');
  const rmBodyDir = () => { try { fs.rmSync(path.dirname(bodyDir) === path.join(os.tmpdir(), `brighttest-studio-${process.pid}`) ? path.dirname(bodyDir) : bodyDir, { recursive: true, force: true }); } catch { /* best-effort */ } };
  process.once('exit', rmBodyDir);
  const begin = async (lease, my) => {
    const token = hubTokenFromEnv(env);
    if (!token) { message = noToken; return; } // shown in the Network panel; Studio users without a hub get no log noise
    let addr;
    try { addr = hubAddress(cfg); } catch (e) { message = `no instrument hub: ${e.message}`; log(`[brighttest hub] ${message}`); return; }
    let hub = null;
    let proxy;
    let netRedact = {};
    try {
      // Same reading and error text as the headless lane (net-headless.js prepare). `record` stays off in Studio and
      // `fixtures` are not loaded: live rules are Studio's rule surface.
      const nb = netBlock(cfg);
      if (nb.unmatched !== undefined && !POLICIES.includes(nb.unmatched)) throw new netRules.NetRuleError('instrument.net.unmatched must be "fail" or "passthrough"');
      netRedact = nb.redact || {};
      proxy = createNetProxy({
        root: (cfg && cfg.rootDir) || process.cwd(), redact: netRedact, bodyDir,
        upstreamHosts: Array.isArray(nb.upstreamHosts) ? nb.upstreamHosts : [], unmatched: nb.unmatched,
        emit: (kind, data) => { if (hub && hub.emitLocal) { try { hub.emitLocal(kind, { ...data, lane: 'studio' }); } catch { /* best-effort */ } } },
      });
    } catch (e) { message = `net config: ${e.message}`; log(`[brighttest hub] ${message}`); return; }
    try {
      hub = await start({ deviceHost: host, lease, tokens: [token], port: addr.port, netProxy: proxy, redactPaths: statePaths(cfg), env, log });
    } catch (e) {
      proxy.close();
      const inUse = e && e.code === 'EADDRINUSE';
      message = `no instrument hub: ${inUse ? `port ${addr.port} is already in use; free it or set instrument.hub.port in brighttest.json` : String(e.message || e).split(token).join('<token>')}`;
      log(`[brighttest hub] ${message}`);
      return;
    }
    if (my !== gen) { proxy.close(); try { await hub.stop(); } catch { /* best-effort */ } return; }
    message = null;
    cur = { hub, proxy, net: { proxy, hub, redactPaths: statePaths(cfg), events: hub.events, log: hub.log, hello: () => ({ hellos: (hub.hellos || 0) + (hub.netHellos || 0), agentHellos: hub.hellos || 0, netHellos: hub.netHellos || 0, lastHelloAt: Math.max(hub.lastHelloAt || 0, hub.lastNetHelloAt || 0) || null }), redact: netRedact } };
    log(`[brighttest hub] studio started the instrument hub on port ${hub.port}`);
  };
  return {
    // The lease was just acquired: (re)start the hub.
    started(lease) {
      const my = ++gen;
      const prev = pending;
      pending = (async () => { try { await prev; } catch { /* ignore */ } await shutdown(); await begin(lease, my); })().catch(() => {});
    },
    stop() { gen++; const prev = pending; pending = (async () => { try { await prev; } catch { /* ignore */ } await shutdown(); })(); return pending; },
    ready() { return pending || Promise.resolve(); },
    net() { return cur ? cur.net : null; },
    message() { return message || 'no instrument hub is running in Studio: it starts while Studio holds the device lease'; },
  };
}

// The built UI bundle is generated (npm run studio:build). With requireUi the server refuses to start without it
// instead of binding a port that can only answer 404. Never builds anything itself.
function uiBuildError(dir) {
  const e = new Error(`studio UI bundle not found at ${path.join(dir, 'index.html')}. Run: npm run studio:build`);
  e.code = 'UI_NOT_BUILT';
  return e;
}

function start(opts = {}) {
  if (opts.requireUi && !fs.existsSync(path.join(opts.publicDir || PUBLIC, 'index.html'))) return Promise.reject(uiBuildError(opts.publicDir || PUBLIC));
  if (opts.simulator === true && !opts._sim) {
    const usage = (m) => Object.assign(new Error(m), { code: 'USAGE' });
    if (opts.host) throw usage('--simulator cannot be combined with --host');
    let sp;
    try { sp = deviceCommand.poolOf(opts.cfg || null, { devicePool: true, host: opts.host }); } catch (e) { throw usage(`--simulator: ${e.message}`); }
    if (sp && sp.length) throw usage('--simulator cannot be combined with a device pool (deviceLease.pool)');
    const sim0 = opts.simStart || startSimulator;
    return Promise.resolve(sim0({ cfg: opts.cfg, rootDir: opts.rootDir || process.cwd(), log: opts.simLog || (() => {}), seam: opts.simSeam }))
      .then((sim) => Promise.resolve().then(() => start({ ...opts, _sim: sim, net: sim.net })).catch(async (e) => { try { await sim.stop(); } catch { /* best-effort */ } throw e; }));
  }
  const sim = opts._sim || null;
  const { port = 8700, app = null, rootDir = process.cwd(), flowsDir = null, cfg = null, leaseOpts = {}, portFallback = null, perfettoOpts = {}, perfettoSummaryOpts = {}, net = null } = opts;
  const netStreams = new Set();
  // deviceLease.pool with no --host: Studio binds one free pool member when it takes the lease (see ./lease.js).
  const pool = sim ? null : deviceCommand.poolOf(cfg, { devicePool: true, host: opts.host });
  if (pool && pool.length) { const bad = deviceCommand.poolPreflight(pool, opts); if (bad) throw new Error(bad.replace('--device any: ', '')); }
  const { host, password, cachedCount = 0 } = sim || (pool && pool.length) ? { host: null, password: null } : resolveStudioTarget(opts);
  // The active device can be (re)connected at runtime from the Devices page, so it's mutable.
  let device = host ? createDevice({ host, password }) : null;
  const current = { host: host || null };
  // Where the target came from, for the Settings page: flag | env | dotenv | cache | connect (Devices page) | none.
  const hostSource = { value: opts.host ? 'flag' : host ? (devices.resolveDevice({ cwd: rootDir }).source || 'unknown') : 'none', connected: false, model: null };
  // The startup host is cached only after the first successful device-info read (an unreachable or mistyped
  // host must not become the cached "last device" the CLI lanes would then pick).
  let startupRemembered = !host;
  const rememberStartupHost = (info) => {
    if (startupRemembered || current.host !== host) return;
    startupRemembered = true;
    devices.rememberDevice(host, password, info && info.model);
  };
  const flowsRoot = path.resolve(rootDir, flowsDir || 'flows');
  const runsDir = path.join(rootDir, '.brighttest', 'studio', 'runs');
  try { fs.mkdirSync(runsDir, { recursive: true }); } catch {}
  loadRuns(runsDir); // restore persisted run history across restarts
  // Device lease: Studio holds it only while in use; see ./lease.js.
  let activeRun = null; // { id, ac } of the run in flight (one at a time)
  const sl = new StudioLease({
    host, cfg, acquireOpts: leaseOpts.acquireOpts, now: leaseOpts.now, log: leaseOpts.log, pool,
    // A pool member was chosen: that is the device Studio talks to until it releases and picks again.
    onBind: (h) => { device = createDevice({ host: h, password: memberPassword(h, opts) }); current.host = h; screen = null; },
  });
  const needDevice = () => { if (!device) throw Object.assign(new Error('no device connected'), { code: 'NO_DEVICE' }); return device; };
  // Independent coalesced lanes: the fast tree read never queues behind the slow screenshot. Fewer sgnodes
  // retries than the e2e default so a stale read fails fast and the next poll (≈300ms later) tries again.
  const getTree = coalesce(() => sg.fetchTree(needDevice(), { retries: 3, backoffMs: 150, serveCached: true }));
  // The inspector's own read: never a cached large tree, so an ack chip cannot be confirmed from a stale tree.
  const getAgentTree = coalesce(() => sg.fetchTree(needDevice(), { retries: 2, backoffMs: 150 }));
  const treePayloads = createTreePayloadCache();
  let lastTree = null; // last good tree { tree, host, at } for stale answers when the render thread is busy
  const getShot = coalesce(() => needDevice().screenshot());

  // The UI coordinate space the overlay draws into, from the device's ui-resolution. Cached per device
  // (it can't change without a reconnect) and refreshed on /api/connect. Null until the first successful
  // read, in which case coords falls back to finding a full-screen node in the tree.
  let screen = null;
  // The active (or last) profiling session; kept after stop so it can still be exported.
  let perfSession = null;
  // Perfetto capture state (traces land under .brighttest/studio/profiling).
  const perfettoDir = profilingDir(rootDir);
  let perfetto = null;
  // The capture is keyed by the selected device's ESN (its serial) so the enable survives a Studio restart,
  // and it re-enables and reopens the stream after a dropped connection (bounded, see perfetto.js).
  // perfettoOpts is a test seam (stateDir, restart timings).
  const getPerfetto = async () => {
    if (!perfetto || perfetto.host !== current.host) {
      let esn = null;
      try { esn = (await needDevice().deviceCapabilities()).serial || null; } catch { /* unreachable: no persistence */ }
      if (perfetto && perfetto.host === current.host) return perfetto; // a concurrent call built it first
      perfetto = new PerfettoCapture({ host: current.host, channelId: app || 'dev', dir: perfettoDir, esn, autoRestart: true, ...perfettoOpts });
    }
    return perfetto;
  };
  // A running profiling session neither counts as activity nor holds the lease: when Studio yields (idle,
  // queued waiter, lost lease, released from the UI) the session is stopped cleanly and says why.
  sl.onRelease = (why) => {
    if (perfSession && perfSession.running) {
      perfSession.stop(`profiling stopped: Studio released the device (${why})`);
      sl.log(`[brighttest lease] studio stopped the profiling session (${why})`);
      sl.note(`profiling stopped: Studio released the device (${why})`);
    }
    // A Perfetto capture holds a WebSocket to the device: close it too (the stream goes quiet, the file is kept).
    // A capture waiting out a restart delay has no socket but would reconnect, so stop it as well.
    if (perfetto && (perfetto.tracing || perfetto.restarting)) {
      perfetto.stop().catch(() => {});
      sl.log(`[brighttest lease] studio stopped the Perfetto capture (${why})`);
      sl.note(`perfetto capture stopped: Studio released the device (${why})`);
    }
  };
  // Studio's own instrument hub lives inside the lease window (not with an explicitly passed opts.net).
  // Pool mode: the hub is bound to one host at start, so none runs; the routes explain why instead of "no hub".
  const poolHubCtl = { started() {}, stop() {}, ready() { return Promise.resolve(); }, net() { return null; }, message() { return 'The instrument hub is not started when Studio uses a device pool (deviceLease.pool). Start Studio with --host <ip> to use the Network and State panels.'; } };
  const hubCtl = net ? null : sl.pool ? poolHubCtl : !host ? null : studioHub({ host, cfg, seam: opts.hubOpts || {}, log: (s) => sl.log(s) });
  if (hubCtl) {
    const gotLease = sl.gotLease.bind(sl);
    sl.gotLease = (l, how) => { gotLease(l, how); hubCtl.started(l); };
    const prevRelease = sl.onRelease;
    sl.onRelease = (why) => { hubCtl.stop(); prevRelease(why); };
  }
  // One lease board view (with its shared reach prober) per Studio server, made on the first request, closed with the server.
  let boardView = null;
  const leaseView = () => {
    if (!boardView) {
      const ao = leaseOpts.acquireOpts || {};
      boardView = deviceLeaseView.createView({ dir: ao.dir, env: process.env, cfg, now: leaseOpts.now, prober: (leaseOpts.createProber || deviceLeaseView.createProber)() });
    }
    return boardView;
  };
  const closeLeaseView = () => { if (boardView) { try { boardView.close(); } catch { /* ignore */ } boardView = null; } };
  const leaseTimer = setInterval(() => sl.tick(), leaseOpts.tickMs || 1000);
  if (leaseTimer.unref) leaseTimer.unref();
  const learnScreen = (info) => { screen = coords.screenFromUiResolution(info && info.uiResolution) || screen; };
  const ensureScreen = async () => {
    if (screen || !device) return screen;
    try { const info = await device.deviceInfo(); learnScreen(info); rememberStartupHost(info); } catch { /* fall back to the tree heuristic */ }
    return screen;
  };

  // Resolve a client-supplied flow path against flowsRoot; refuse anything escaping it (path traversal).
  const safeFlow = (rel, requireYaml) => {
    const full = path.resolve(flowsRoot, rel || '');
    if (full !== flowsRoot && !full.startsWith(flowsRoot + path.sep)) { const e = new Error('path outside flows dir'); e.code = 'EPATH'; throw e; }
    if (requireYaml && !/\.e2e\.ya?ml$/i.test(full)) { const e = new Error('only *.e2e.yaml files can be saved'); e.code = 'EPATH'; throw e; }
    return full;
  };

  const summaryPool = createSummaryPool();
  const parseBsprof = (buf) => (opts.bsprofParse || ((b) => bsprof.parseIsolated(b, { pool: summaryPool })))(buf); // opts.bsprofParse: test seam
  // Studio Builds routes (STUDIO-BUILDS-T3): the store, upload, install job and the device's dev channel.
  const builds = buildsRoutes.create({
    cfg, rootDir, sl, seams: opts.buildsOpts || {},
    d: {
      sim: () => !!sim, device: () => device, host: () => current.host, hasTarget: () => !!device || !!sl.pool,
      password: () => (current.host && current.host === host && password ? password : current.host ? memberPassword(current.host, opts) : null),
      activeRun: () => activeRun, leaseDir: (leaseOpts.acquireOpts || {}).dir,
    },
  });
  const stateExtra = { rootDir, actionSnaps: new Map(), hubRead: !!sim, simState: sim ? () => sim.info().state : null };
  const server = http.createServer(async (req, res) => {
    const denied = guardRequest(req, server.address().port);
    if (denied) return sendJson(res, denied.code, { error: denied.error });
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    // Take (or confirm) the device lease before touching the device; 423 + status JSON when someone else has it.
    const gate = async (user) => {
      if (await sl.ensure({ user })) return true;
      const info = await sl.info();
      sendJson(res, 423, { error: StudioLease.describe(info), code: 'LOCKED', lease: info });
      return false;
    };
    try {
      if (sim && SIM_DEVICE_ONLY.test(p)) return sendJson(res, 409, { error: 'This panel needs a device; start Studio with --host.', code: 'SIMULATOR_TARGET' });
      if (await builds.handle(p, req, res, url, { gate })) return;
      if (await handleNet(p, req, res, url, net, gate, netStreams, hubCtl, sim ? SIM_NO_NET : null)) return;
      if (await handleState(p, req, res, url, net, gate, hubCtl, sim ? null : async () => agentLayers((await getAgentTree()).roots), stateExtra)) return;
      // The lease board (LMON-T5): read-only, no lease gate, no device call on the request path. The reach probe runs
      // in the background at most once per interval per device; the board shows its last answer.
      if (p === '/api/lease/board' && req.method === 'GET') {
        const view = leaseView();
        return sendJson(res, 200, view.snapshot());
      }
      if (p === '/api/lease') {
        if (req.method === 'POST') {
          const body = await readBody(req);
          const { action } = body;
          if (action === 'acquire' && body.wait != null && body.wait !== 0 && body.wait !== '0') {
            // Long-poll (D7): 200 once Studio holds the device, 423 + status when the wait ends first; capped at deviceLease.wait.
            let waitMs;
            try { waitMs = deviceLease.parseDuration(body.wait); } catch (e) { return sendJson(res, 400, { error: e.message, code: 'BAD_WAIT' }); }
            if (waitMs > sl.settings.waitMs) return sendJson(res, 400, { error: `wait ${body.wait} is longer than the limit (deviceLease.wait, ${deviceLease.formatDuration(sl.settings.waitMs)})`, code: 'BAD_WAIT' });
            const gone = new AbortController();
            const onClose = () => { if (!res.writableEnded) gone.abort(); };
            res.on('close', onClose);
            let ok;
            try { ok = await sl.acquireWithin(waitMs, { signal: gone.signal }); } finally { res.off('close', onClose); }
            if (gone.signal.aborted) return;
            const info = await sl.info();
            return ok ? sendJson(res, 200, info) : sendJson(res, 423, { error: StudioLease.describe(info), code: 'LOCKED', lease: info });
          }
          if (action === 'acquire') { if (!(await sl.ensure({ user: true }))) sl.takeOver(); }
          else if (action === 'release') { sl.release('released from the UI'); sl.yielded = true; }
          else return sendJson(res, 400, { error: 'action must be "acquire" or "release"' });
        }
        return sendJson(res, 200, await sl.info());
      }
      // Settings page (STUDIO-SET-T1): read-only and masked; no device call, no lease. Test connection reads device-info only.
      if (p === '/api/settings' && req.method === 'GET') {
        return sendJson(res, 200, studioSettings.buildSettings({
          rootDir, flowsRoot, cfg, host: current.host, hostSource: hostSource.value, connected: hostSource.connected, model: hostSource.model,
          flagPassword: opts.password, sim, pool: sl.pool, poolHosts: sl.pool || [], port: server.address().port, portFallback: portFallback && server.address().port !== port,
          app, hubCtl, hubNet: net || (hubCtl && hubCtl.net()), hubEnv: (opts.hubOpts && opts.hubOpts.env) || process.env, holding: sl.holding,
          uiBuilt: fs.existsSync(path.join(opts.publicDir || PUBLIC, 'index.html')),
        }));
      }
      if (p === '/api/settings/check' && req.method === 'POST') {
        if (sim) return sendJson(res, 409, { error: 'The target is the simulator: there is no device to check.', code: 'SIMULATOR_TARGET' });
        if (!current.host) return sendJson(res, 409, { error: 'No device is selected: connect one on the Devices page or start Studio with --host.', code: 'NO_DEVICE' });
        const r = await doctor.inspectDevice(current.host, devices.resolveEcpPort(null), opts.doctorDeps || {});
        const { serial, ...safe } = r; void serial; // never the serial
        return sendJson(res, 200, safe);
      }
      // Save as project default (STUDIO-SET-T2): writes ROKU_HOST to <rootDir>/.env through the shared writer. Only the
      // current target or a cached device may be saved; the running target is not changed. Never reads or writes a password.
      if (p === '/api/settings/host' && req.method === 'POST') {
        const { host: h } = await readBody(req);
        if (typeof h !== 'string' || !envWriter.validHost(h)) return sendJson(res, 400, { error: 'host must be one bare IPv4 address or host name (no port, password or list)', code: 'BAD_HOST' });
        if (h !== current.host && !devices.cachedDevices().some((d) => d.host === h)) return sendJson(res, 403, { error: 'only the current device or a cached device can be saved as the project default', code: 'HOST_NOT_ALLOWED' });
        try { return sendJson(res, 200, envWriter.writeProjectHost(rootDir, h)); }
        catch (e) { return sendJson(res, 500, { error: `could not write .env: ${e.message}` }); }
      }
      if (p === '/api/device') {
        if (sim) return sendJson(res, 200, { connected: true, target: 'simulator', ...sim.info() });
        if (!device) return sendJson(res, 200, { connected: false });
        // The installed-build record from the lease dir (null when absent: an old device or an install outside brighttest).
        const installedOf = () => {
          try {
            const e = deviceInstalled.readInstalled({ keys: deviceInstalled.keysForHost(current.host, devices.resolveEcpPort(null)) });
            return e ? { ...e, text: deviceInstalled.describeInstalled(e) } : null;
          } catch { return null; }
        };
        try {
          const info = await device.deviceInfo();
          learnScreen(info);
          rememberStartupHost(info);
          return sendJson(res, 200, { connected: true, host: current.host, ...info, installed: installedOf() });
        }
        catch (e) { return sendJson(res, 200, { connected: false, host: current.host, error: e.message, installed: installedOf() }); }
      }
      if (p === '/api/discover') {
        return sendJson(res, 200, await devices.discover({ timeoutMs: 3500 }));
      }
      if (p === '/api/cached') {
        return sendJson(res, 200, devices.cachedDevices());
      }
      if (p === '/api/connect' && req.method === 'POST') {
        const { host: h, password: pw } = await readBody(req);
        if (!h) return sendJson(res, 400, { error: 'host required' });
        const secret = pw || devices.cachedPassword(h);
        const cand = createDevice({ host: h, password: secret });
        try {
          const info = await cand.deviceInfo();
          device = cand; current.host = h;
          screen = null; learnScreen(info);
          devices.rememberDevice(h, secret, info.model);
          sl.setHost(h);
          hostSource.value = 'connect'; hostSource.connected = true; hostSource.model = info.model || null;
          if (app && await sl.ensure({ user: true })) { if (hubCtl) await hubCtl.ready(); device.launch(app, {}).catch(() => {}); }
          return sendJson(res, 200, { connected: true, host: h, ...info });
        } catch (e) { return sendJson(res, 400, { error: `could not reach ${h}: ${e.message}` }); }
      }
      if (p === '/api/steps' && req.method === 'GET') return sendJson(res, 200, { steps: STEP_CATALOG });
      if (p === '/api/flows') {
        let files = [];
        try { files = flowLib.collectFlowFiles([flowsRoot]); } catch { /* dir may not exist yet */ }
        return sendJson(res, 200, { dir: flowsRoot, files: files.map((f) => ({ name: path.basename(f), rel: path.relative(flowsRoot, f) })) });
      }
      if (p === '/api/flow' && req.method === 'GET') {
        const rel = url.searchParams.get('file');
        const text = fs.readFileSync(safeFlow(rel), 'utf8');
        return sendJson(res, 200, { rel, text });
      }
      if (p === '/api/flow' && req.method === 'POST') {
        const { file: rel, text } = await readBody(req);
        const full = safeFlow(rel, true);
        try { flowLib.parseFlow(String(text)); } catch (e) { return sendJson(res, 400, { error: e.message }); }
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, String(text));
        return sendJson(res, 200, { ok: true, rel: path.relative(flowsRoot, full) });
      }
      if (p === '/api/run/stop' && req.method === 'POST') {
        // No lease gate: stopping never touches the device. The run keeps the lease.
        const { runId } = await readBody(req);
        if (!activeRun || activeRun.id == null || Number(runId) !== activeRun.id) return sendJson(res, 409, { error: 'no such run is active', code: 'NOT_RUNNING' });
        activeRun.ac.abort('stopped by user');
        return sendJson(res, 200, { ok: true, stopping: true });
      }
      if (p === '/api/run') {
        if (!device) return sendJson(res, 400, { error: 'no device connected' });
        // One run at a time per Studio: the reservation is taken before any await so two requests cannot both pass.
        if (activeRun) return sendJson(res, 409, { error: 'a run is already in progress', code: 'RUN_IN_PROGRESS', runId: activeRun.id });
        if (builds.active()) return sendJson(res, 409, { error: 'a build install is in progress', code: 'INSTALL_IN_PROGRESS', jobId: builds.active().jobId });
        const ctl = { id: null, ac: new AbortController() };
        activeRun = ctl;
        try {
          if (!(await gate(true))) return;
          const rel = url.searchParams.get('file');
          const scr = await ensureScreen();
          // Studio's own hub (or the explicit opts.net), as the state and net routes take it; pool mode / no token: none.
          let runNet = net;
          if ((!runNet || !runNet.hub) && hubCtl) { await hubCtl.ready(); runNet = hubCtl.net(); }
          const hubInfo = { net: runNet, cfg, message: hubCtl ? () => hubCtl.message() : null };
          // The browser closed the stream (tab closed, reload, network): stop the run, as Stop does.
          res.on('close', () => { if (!res.writableFinished) ctl.ac.abort('client disconnected'); });
          if (res.destroyed) ctl.ac.abort('client disconnected'); // it closed while we were setting up
          return await sl.during((leaseSignal) => runFlowSSE(res, safeFlow(rel), rel, device, app, runsDir, scr,
            AbortSignal.any([leaseSignal, ctl.ac.signal]), (net && net.redactPaths) || statePaths(cfg), hubInfo, ctl));
        } finally { if (activeRun === ctl) activeRun = null; }
      }
      if (p === '/api/runs') {
        return sendJson(res, 200, runs.slice().reverse().map((r) => ({
          id: r.id, flow: r.flow, startedAt: r.startedAt, ok: r.ok, total: r.steps.length,
          passed: r.steps.filter((s) => s.status === 'pass').length,
          failed: r.steps.filter((s) => s.status === 'fail').length,
          ...(r.stopped ? { stopped: true } : {}),
        })));
      }
      if (p.startsWith('/api/runs/')) {
        const r = findRun(Number(p.slice('/api/runs/'.length)));
        if (!r) { res.writeHead(404); return res.end('no run'); }
        const redact = (net && net.redactPaths) || statePaths(cfg);
        const want = url.searchParams.get('step');
        if (want != null) { // one step on demand, masked with the redact paths in force now
          const st = readRunStep(runsDir, r, Number(want), redact);
          if (!st) { res.writeHead(404); return res.end('no step'); }
          return sendJson(res, 200, st);
        }
        return sendJson(res, 200, { id: r.id, flow: r.flow, startedAt: r.startedAt, ok: r.ok, steps: r.steps.map((st) => { const { nodesFile, legacyNodes, ...pub } = st; return stepSummary(pub); }) }); // summary only; nodes and appState come per step
      }
      if (p === '/api/trace/frame') {
        const step = Number(url.searchParams.get('step'));
        const rid = Number(url.searchParams.get('run')) || (runs.length ? runs[runs.length - 1].id : 0);
        try {
          const buf = fs.readFileSync(runFramePath(runsDir, rid, step));
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
          return res.end(buf);
        } catch { res.writeHead(404); return res.end('no frame'); }
      }
      if (p === '/api/tree') {
        if (!(await gate(false))) return;
        const maskPaths = (net && net.redactPaths) || statePaths(cfg);
        const build = async (tree) => {
          const proj = coords.project(tree.roots, { screen: await ensureScreen(), layout: appstate.extractLayoutHints(tree.roots) });
          return {
          ...proj,
          nodes: maskNodes(proj.nodes, maskPaths),
          appState: safeApp(tree.roots, maskPaths),
          agent: (() => { try { return maskAgent(agentLayers(tree.roots), maskPaths); } catch { return { present: true, seq: null, error: 'unreadable', code: null, layers: {}, truncated: [] }; } })(),
          // Dropped-tag notes from the tree read, same shape as the e2e output (array of strings); absent when none.
          ...(tree.warnings && tree.warnings.length ? { warnings: tree.warnings } : {}),
          };
        };
        const built = async (tree) => treePayloads.get(tree, await ensureScreen(), build);
        const have = url.searchParams.get('have');
        let tree;
        try {
          tree = await getTree();
        } catch (e) {
          if (process.env.BRIGHTTEST_DEBUG) console.error(`[studio] /api/tree read failed: code=${e.code || e.cause?.code || e.name || 'none'} ${e.message}`);
          if (!isTransientTreeError(e)) throw e;
          if (lastTree && lastTree.host === current.host) {
            // Fresh trees carry no `stale` key; only a served-from-cache tree has stale:true + staleSince.
            return sendJson(res, 200, { ...(await built(lastTree.tree)).payload, stale: true, staleSince: lastTree.at });
          }
          res.setHeader('Retry-After', '1');
          return sendJson(res, 503, { error: e.message, code: e.code || null, retryable: true });
        }
        lastTree = { tree, host: current.host, at: new Date().toISOString() };
        const out = await built(tree);
        // The client already holds this exact payload: a tiny answer, no serialisation.
        if (have && have === out.rev) return sendJson(res, 200, { unchanged: true, rev: out.rev });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(out.body);
      }
      if (p === '/api/screenshot') {
        if (!(await gate(false))) return;
        const shot = await getShot();
        res.writeHead(200, { 'Content-Type': shot.ext === 'png' ? 'image/png' : 'image/jpeg', 'Cache-Control': 'no-store' });
        return res.end(shot.buffer);
      }
      if (p === '/api/keypress' && req.method === 'POST') {
        if (!(await gate(true))) return;
        const { key, count } = await readBody(req);
        // A remote press during a live profiling session becomes a chart marker, so CPU/memory spikes
        // line up with what the operator did.
        if (perfSession && perfSession.running) perfSession.mark(`key: ${key}`);
        await device.keypressSeq(String(key), Number(count) || 1);
        return sendJson(res, 200, { ok: true });
      }

      // ---- Profiling ------------------------------------------------------------------------------
      if (p === '/api/perf/start' && req.method === 'POST') {
        if (!(await gate(true))) return;
        const { intervalMs } = await readBody(req);
        if (perfSession) perfSession.stop();
        perfSession = new perf.PerfSession(needDevice(), { intervalMs }).start();
        return sendJson(res, 200, { ok: true, startedAt: perfSession.startedAt, intervalMs: perfSession.intervalMs });
      }
      if (p === '/api/perf/stop' && req.method === 'POST') {
        if (perfSession) perfSession.stop();
        return sendJson(res, 200, { ok: true });
      }
      if (p === '/api/perf/marker' && req.method === 'POST') {
        const { label } = await readBody(req);
        if (!perfSession) return sendJson(res, 400, { error: 'no session' });
        perfSession.mark(label);
        return sendJson(res, 200, { ok: true });
      }
      if (p === '/api/perf/session') {
        if (!perfSession) return sendJson(res, 200, { exists: false });
        // `since` lets the client poll incrementally instead of re-downloading the whole session.
        const since = Number(url.searchParams.get('since')) || 0;
        return sendJson(res, 200, {
          exists: true, running: perfSession.running, stopReason: perfSession.stopReason || null, startedAt: perfSession.startedAt,
          intervalMs: perfSession.intervalMs, effectiveIntervalMs: perfSession.effectiveIntervalMs, error: perfSession.lastError,
          total: perfSession.samples.length,
          samples: perfSession.samples.slice(since),
          markers: perfSession.markers,
        });
      }
      if (p === '/api/perf/export') {
        if (!perfSession) return sendJson(res, 400, { error: 'no session to export' });
        const fmt = url.searchParams.get('format') === 'csv' ? 'csv' : 'json';
        const stamp = new Date(perfSession.startedAt).toISOString().replace(/[:.]/g, '-');
        res.writeHead(200, {
          'Content-Type': fmt === 'csv' ? 'text/csv' : 'application/json',
          'Content-Disposition': `attachment; filename="perf-${stamp}.${fmt}"`,
          'Cache-Control': 'no-store',
        });
        return res.end(fmt === 'csv' ? perfSession.toCSV() : JSON.stringify(perfSession.toJSON(), null, 2));
      }
      if (p === '/api/perf/textures') {
        if (!(await gate(true))) return;
        // One-shot texture inventory (separate from sessions — the full bitmap list is too heavy per-sample).
        const { text } = await needDevice().ecpGet('/query/r2d2-bitmaps');
        const r = perf.parseR2d2(text);
        if (!r.ok) return sendJson(res, 502, { error: r.error });
        return sendJson(res, 200, { ...r, bitmaps: r.bitmaps.slice(0, 100) });
      }
      if (p === '/api/perf/console' && req.method === 'POST') {
        // SceneGraph debug console (telnet :8080), whitelisted commands only.
        const { command } = await readBody(req);
        if (!sgdebug.COMMANDS[command]) return sendJson(res, 400, { error: `unknown command (allowed: ${Object.keys(sgdebug.COMMANDS).join(', ')})` });
        if (!current.host) return sendJson(res, 400, { error: 'no device connected' });
        if (!(await gate(true))) return;
        // Targeted commands (sgperf, loaded_textures, chanperf, ...) need the console `target` set to the
        // channel in front; the title comes from the active-app ECP query.
        let channel = null;
        if (sgdebug.TARGETED.has(command)) {
          let app;
          try { app = await needDevice().activeApp(); }
          catch (e) { return sendJson(res, 502, { error: `cannot read active app to pick the console target: ${e.message}` }); }
          if (app.home || !app.name) return sendJson(res, 409, { error: 'no channel in front (Home or unknown app): launch the channel before running this console command' });
          channel = app.name;
        }
        try { return sendJson(res, 200, await sgdebug.query(current.host, command, { channel })); }
        catch (e) {
          const notFound = /console target not found/.test(e.message);
          return sendJson(res, notFound ? 409 : 502, { error: e.message, ...(e.status ? { status: e.status, reason: e.reason } : {}), ...(notFound ? { code: 'TARGET_NOT_FOUND', channel } : {}) });
        }
      }
      if (p === '/api/perf/perfetto-summary' && req.method === 'GET') {
        // PRF-06: read-only, local, no device. Summarizes a saved trace in a worker thread (timeout + 32 MiB inflated bound).
        const name = String(url.searchParams.get('file') || '');
        let full;
        try { full = resolveTraceFile(perfettoDir, name); }
        catch (e) {
          if (e.code === 'ENOENT') full = e.path; // missing file or dir: the summarizer reports E_TRACE_READ (404)
          else return sendJson(res, 400, { ok: false, error: { code: 'E_BAD_FILE', message: 'bad trace file name', offset: null } });
        }
        const ac = new AbortController();
        res.on('close', () => { if (!res.writableFinished) ac.abort(); });
        const r = await summarizeIsolated(full, { ...perfettoSummaryOpts, pool: summaryPool, signal: ac.signal });
        if (ac.signal.aborted) return;
        const status = r.ok ? 200 : r.error.code === 'E_TRACE_BUSY' ? 503 : r.error.code === 'E_TRACE_READ' ? 404 : r.error.code === 'E_TRACE_TIMEOUT' ? 504 : r.error.code === 'E_TRACE_WORKER' ? 500 : r.error.code === 'E_TRACE_TOO_LARGE' ? 413 : 422;
        return sendJson(res, status, r);
      }
      if (p === '/api/perf/perfetto/download' && req.method === 'GET') {
        // Local file read: no device, no lease. Missing file answers 404; headers go out only after a successful stat.
        return serveTraceDownload(res, perfettoDir, url.searchParams.get('file'));
      }
      if (p.startsWith('/api/perf/perfetto/')) {
        if (!current.host) return sendJson(res, 400, { error: 'no device connected' });
        const pf = await getPerfetto();
        const action = p.slice('/api/perf/perfetto/'.length);
        if (req.method === 'POST' && !(await gate(true))) return;
        try {
          if (action === 'status') {
            const info = { ...pf.status() };
            // What brighttest recorded (never the device state, which cannot be queried); no ESN in the payload.
            info.brighttestRecord = perfettoState.describeState(perfettoState.readState(pf.esn, { dir: pf.stateDir, staleMs: Infinity }));
            // staleMs: Infinity on purpose: display shows any record; the 6 h window only drives perfetto.js's re-enable.
            // Studio reports supported only on firmware 15.2 or later (the gate roku-debug applies, not a Roku-published minimum); perfetto.js asserts no minimum.
            try {
              const fw = String((await needDevice().deviceInfo()).firmware || '');
              const [maj, min] = fw.split('.').map(Number);
              info.supported = maj > 15 || (maj === 15 && min >= 2);
              info.firmware = fw;
            } catch { info.supported = null; }
            return sendJson(res, 200, info);
          }
          if (action === 'enable' && req.method === 'POST') return sendJson(res, 200, await pf.ensureEnabled());
          if (action === 'start' && req.method === 'POST') return sendJson(res, 200, await pf.start());
          if (action === 'stop' && req.method === 'POST') return sendJson(res, 200, await pf.stop());
          if (action === 'heap-snapshot' && req.method === 'POST') return sendJson(res, 200, await pf.heapSnapshot());
        } catch (e) { return sendJson(res, 502, { error: e.message }); }
        return sendJson(res, 404, { error: 'unknown perfetto action' });
      }
      if (p === '/api/perf/bsprof' && req.method === 'POST') {
        // Import a .bsprof produced by Roku's BrightScript Profiler (raw binary body). Parsed in a worker.
        let buf;
        try { buf = await readRawBody(req, BSPROF_MAX_BYTES); }
        catch (e) { if (e && e.status === 413) return sendJson(res, 413, { error: e.message, code: 'TOO_LARGE' }); throw e; }
        return sendBsprof(res, await parseBsprof(buf), 'could not parse .bsprof');
      }
      if (p === '/api/perf/bsprof-pull') {
        // With manifest `bsprof_data_dest=network`, the device streams the profile on port 8090.
        // Best-effort: a channel without profiling enabled simply refuses the connection.
        const h = current.host;
        if (!h) return sendJson(res, 400, { error: 'no device connected' });
        if (!(await gate(true))) return;
        try {
          // Share the device's queue lane so the pull never overlaps ECP polls (ROB-01b); one attempt only.
          const r = await defaultQueue.run(queueKey(h), 'other', async () => {
            const resp = await fetch(`http://${h}:8090/bsprof/channel.bsprof`, { signal: AbortSignal.timeout(15000) });
            if (!resp.ok) return { status: resp.status, ok: false, buf: null };
            const declared = Number(resp.headers.get('content-length'));
            if (Number.isFinite(declared) && declared > BSPROF_MAX_BYTES) { await resp.body?.cancel().catch(() => {}); return { ok: true, tooLarge: true }; }
            // Stream with a running byte count so an endless or oversized answer is cut off, not buffered.
            const chunks = [];
            let n = 0;
            if (resp.body) {
              const reader = resp.body.getReader();
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                n += value.length;
                if (n > BSPROF_MAX_BYTES) { await reader.cancel().catch(() => {}); return { ok: true, tooLarge: true }; }
                chunks.push(value);
              }
            }
            return { status: resp.status, ok: true, buf: Buffer.concat(chunks) };
          }, { idempotent: false });
          if (r.tooLarge) return sendJson(res, 413, { error: `device profile exceeds ${BSPROF_MAX_BYTES} bytes`, code: 'TOO_LARGE' });
          if (!r.ok) return sendJson(res, 502, { error: `device answered HTTP ${r.status}` });
          return sendBsprof(res, await parseBsprof(r.buf), 'could not parse profile');
        } catch (e) {
          return sendJson(res, 502, {
            error: `could not pull profile from ${h}:8090 — is the channel built with bsprof_enable=1 and bsprof_data_dest=network? (${e.message})`,
          });
        }
      }
      if (p === '/api/launch' && req.method === 'POST') {
        if (!(await gate(true))) return;
        const { app: appId, contentId, mediaType } = await readBody(req);
        if (hubCtl) await hubCtl.ready();
        await device.launch(appId || app || 'dev', contentId ? { contentId, mediaType } : {});
        return sendJson(res, 200, { ok: true });
      }
      serveStatic(res, p);
    } catch (e) {
      failResponse(res, e, (m) => sl.log(m));
    }
  });
  const removeGuards = opts.processGuards === false ? () => {} : installProcessGuards({ ...(opts.processGuardOpts || {}), log: (m) => sl.log(m), release: () => sl.release('studio crashed') });

  // Bind the first free port of `ports` (one port when --port was given). A port in use by another
  // process fails fast with an error naming that process.
  const ports = [port, ...(portFallback || [])];
  return new Promise((resolve, reject) => {
    const closeServer = server.close.bind(server);
    server.close = (...a) => { builds.close(); summaryPool.terminateAll(); closeLeaseView(); return closeServer(...a); };
    server.on('close', () => { removeGuards(); summaryPool.terminateAll(); closeLeaseView(); clearInterval(leaseTimer); for (const stop of [...netStreams]) stop(); sl.cancel(); sl.release('studio stopped'); if (hubCtl) hubCtl.stop(); if (sim) sim.stop(); });
    const tryPort = (i) => {
      const onError = (e) => {
        server.removeListener('listening', onListening);
        if (e.code === 'EADDRINUSE' && i + 1 < ports.length) return tryPort(i + 1);
        clearInterval(leaseTimer);
        if (e.code === 'EADDRINUSE') {
          const who = portHolder(ports[i]);
          const tried = ports.length > 1 ? `ports ${ports[0]}-${ports[ports.length - 1]} are` : `port ${ports[i]} is`;
          const err = new Error(`${tried} in use${who ? ` (port ${ports[i]}: ${who})` : ''}; pass a free one with --port <n>`);
          err.code = 'EADDRINUSE'; err.port = ports[i]; err.holder = who;
          return reject(err);
        }
        reject(e);
      };
      const onListening = async () => {
        server.removeListener('error', onError);
        sl.port = server.address().port;
        if (app && (device || sl.pool)) {
          if (await sl.ensure({ user: true })) { if (hubCtl) await hubCtl.ready(); device.launch(app, {}).catch(() => {}); }
          else sl.log(`[brighttest lease] ${host || 'every pool device'} is in use; not launching ${app} (see brighttest device status)`);
        }
        if (sim) server.sim = sim;
        if (cachedCount > 1) server.cachedNotice = `${cachedCount} cached devices; pick one in the Devices tab or pass --host <ip>`;
        if (!net || sim) server.hubNotice = hubNotice({ host, cfg, env: (opts.hubOpts && opts.hubOpts.env) || process.env, pool: !!sl.pool, sim: !!sim });
        resolve(server);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(ports[i], '127.0.0.1');
    };
    tryPort(0);
  });
}

// Which process listens on a local TCP port ("pid 123 (node)"), from the OS; null when unknown.
function portHolder(port) {
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 3000 });
      const line = (r.stdout || '').split(/\r?\n/).find((l) => new RegExp(`:${port}\\s+\\S+\\s+LISTENING`).test(l));
      const pid = line && line.trim().split(/\s+/).pop();
      return pid ? `pid ${pid}` : null;
    }
    const r = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc'], { encoding: 'utf8', timeout: 3000 });
    const pid = /^p(\d+)/m.exec(r.stdout || '');
    const cmd = /^c(.+)$/m.exec(r.stdout || '');
    return pid ? `pid ${pid[1]}${cmd ? ` (${cmd[1]})` : ''}` : null;
  } catch { return null; }
}

module.exports = { memberPassword, hubNotice, start, coalesce, portHolder, resolveStudioTarget, _test: { failResponse, installProcessGuards, serveTraceDownload, maskPublished, maskNodes, maskStep, maskAgent, studioHub } };
