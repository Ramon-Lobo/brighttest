// @ts-check
'use strict'
const { StringDecoder } = require('string_decoder')
const { TOOLS, validate } = require('./tools')
const { CONTRACT, fail } = require('./common')
const { Session } = require('./session')

// `brighttest mcp`: a stdio MCP server (newline-delimited JSON-RPC 2.0), hand-rolled, no dependency
// (ADR 0003). stdout carries protocol messages only; every log goes to stderr. One session per process.
// Outside a session hub window every device-touching tool call takes its own command lease and releases it when the
// call ends; the first net_requests/net_mock call (or a state write tool, kind 'state') opens a window (one session
// lease the other tools reuse).

// 2025-03-26 is left out on purpose: it allows JSON-RPC batches, which this server does not implement.
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2024-11-05']
const MAX_LINE_BYTES = 1024 * 1024
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function codeOf(e) {
  if (e && typeof e.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(e.code)) return e.code
  if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return 'ECP_TIMEOUT'
  return 'TOOL_FAILED'
}

// ---- the protocol --------------------------------------------------------------------------------------
// opts: { input, output, errput, cwd, deps, limits, env, version }. Returns { done, close, session }.
function createMcpServer(opts = {}) {
  const input = opts.input || process.stdin
  const output = opts.output || process.stdout
  const errput = opts.errput || process.stderr
  const env = opts.env || process.env
  const session = new Session({ cwd: opts.cwd || process.cwd(), deps: opts.deps, limits: opts.limits, env })
  const version = opts.version || require('../../package.json').version
  let initialized = false
  let closing = false
  const pending = new Set()
  const live = new Set() // calls that are queued or running
  const byRequest = new Map() // request id -> live call, so notifications/cancelled can find it

  const send = (msg) => {
    try {
      output.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
    } catch {
      /* peer gone */
    }
  }
  const rpcError = (id, code, message) => send({ id: id === undefined ? null : id, error: { code, message } })
  const log = (s) => {
    try {
      errput.write(`[brighttest mcp] ${s}\n`)
    } catch {
      /* ignore */
    }
  }
  session.hubLog = (s) => {
    try {
      errput.write(`[brighttest hub] ${s}\n`)
    } catch {
      /* ignore */
    }
  }

  function toolResult(data, isError) {
    if (data && data.__image) {
      const { __image: img, ...meta } = data
      return {
        content: [
          { type: 'image', data: img.data, mimeType: img.mimeType },
          { type: 'text', text: JSON.stringify(meta) },
        ],
        structuredContent: meta,
      }
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(data) }],
      structuredContent: data,
      ...(isError ? { isError: true } : {}),
    }
  }

  function redact(s) {
    let out = String(s)
    for (const sec of session.secrets()) out = out.split(sec).join('***')
    return out
  }

  // Budgets: a device call first waits its turn in the session lane (queueWaitMs, then QUEUE_TIMEOUT: it is
  // dropped and never runs); the run budget (toolTimeoutMs / flowTimeoutMs) starts when it gets its turn.
  async function callTool(tool, args, requestId) {
    const ac = new AbortController()
    const limit = typeof tool.timeoutMs === 'function' ? tool.timeoutMs(session.limits) : session.limits.toolTimeoutMs
    let timer
    /** @type {(e: Error) => void} */
    let rejectTimeout = () => {}
    const timeout = new Promise((_, rej) => {
      rejectTimeout = rej
    })
    // Stopping aborts the call so no further device request is sent. The lease is NOT released here: the call's
    // `finally` releases it once in-flight work has settled, so no request can reach the device under another holder.
    const stop = (e, { release = false } = {}) => {
      ac.abort(e.message)
      if (release) {
        try {
          if (call.releaseNow) call.releaseNow()
        } catch {
          /* best-effort */
        }
      }
      rejectTimeout(e)
    }
    /** @type {any} */
    const call = {
      signal: ac.signal,
      limitMs: limit,
      releaseNow: null,
      begin() {
        clearTimeout(timer)
        timer = setTimeout(
          () =>
            stop(
              fail(
                'TOOL_TIMEOUT',
                `${tool.name} exceeded its ${limit} ms budget and was stopped: no further device requests are sent for it (one request already in flight may still finish), and its lease is released once that request has ended`,
                { data: { budgetMs: limit } },
              ),
            ),
          limit,
        )
      },
      lose(why) {
        call.lost = why
        stop(fail('LEASE_LOST', `the device ${why}; ${tool.name} was stopped`), { release: true })
      },
      cancel() {
        stop(fail('SESSION_CLOSED', `the MCP session was closed; ${tool.name} was stopped`))
      },
      cancelByClient() {
        call.cancelled = true
        stop(fail('CANCELLED', `the client cancelled the request; ${tool.name} was stopped`))
      },
      cancelled: false,
      lost: null,
    }
    if (tool.lease) {
      const wait = session.limits.queueWaitMs
      timer = setTimeout(
        () =>
          stop(
            fail(
              'QUEUE_TIMEOUT',
              `${tool.name} waited ${wait} ms behind earlier device calls of this session and was dropped before it ran; no request was sent`,
              { data: { queueWaitMs: wait } },
            ),
          ),
        wait,
      )
    } else call.begin()
    live.add(call)
    byRequest.set(requestId, call)
    try {
      const work = Promise.resolve().then(() => tool.handler(session, args, call))
      work.catch(() => {}) // a result dropped after a stop must not become an unhandled rejection
      const res = toolResult(await Promise.race([work, timeout]), false)
      return call.cancelled ? null : res
    } catch (e) {
      const body = { code: call.lost ? 'LEASE_LOST' : codeOf(e), message: redact(e && e.message) }
      if (e && e.data !== undefined) {
        try {
          Object.assign(body, JSON.parse(JSON.stringify(e.data, (k, v) => (typeof v === 'string' ? redact(v) : v))))
        } catch {
          /* data is optional */
        }
      }
      return call.cancelled ? null : toolResult(body, true)
    } finally {
      clearTimeout(timer)
      live.delete(call)
      if (byRequest.get(requestId) === call) byRequest.delete(requestId)
    }
  }

  async function handle(msg) {
    const { id, method, params } = msg
    if (method === 'initialize') {
      const want = params && params.protocolVersion
      initialized = true
      return send({
        id,
        result: {
          protocolVersion: SUPPORTED_PROTOCOLS.includes(want) ? want : SUPPORTED_PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'brighttest-mcp', version },
          instructions: `${CONTRACT}. Deterministic Roku e2e primitives. The device comes from the server environment (ROKU_HOST, ROKU_PASSWORD); no tool takes a host or password. Each device tool call takes the device lease for that call only, except inside the session hub window: the first net_requests or net_mock call (or a state write tool, app_state_set / app_state_snapshot) holds one device lease for the session; the first state write also waits up to 35 s for the app's agent to connect to the session hub, and needs BRIGHTTEST_HUB_TOKEN in the server environment. The window is released after 10 minutes without a device call, at session end, or on lease loss. app_state_get reads over ECP and never opens a window. perf_trace_summary takes no lease.`,
        },
      })
    }
    if (method === 'ping') return send({ id, result: {} })
    if (!initialized) return rpcError(id, -32002, 'server not initialized: send initialize first')
    if (method === 'tools/list')
      return send({
        id,
        result: { tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) },
      })
    if (method === 'tools/call') {
      const p = params
      if (!p || typeof p !== 'object' || typeof p.name !== 'string')
        return rpcError(id, -32602, 'invalid params: params.name (tool name) is required')
      const tool = TOOLS.find((t) => t.name === p.name)
      if (!tool) return rpcError(id, -32602, `unknown tool: ${p.name}`)
      const args = p.arguments === undefined ? {} : p.arguments
      const bad = validate(tool.inputSchema, args, 'arguments')
      if (bad) return rpcError(id, -32602, `invalid params: ${bad}`)
      const result = await callTool(tool, args, id)
      if (result === null) return undefined // cancelled by the client: a cancelled request gets no response
      return send({ id, result })
    }
    return rpcError(id, -32601, `method not found: ${method}`)
  }

  // notifications/cancelled: stop the live tool call with that request id. Unknown or finished ids and malformed
  // params are ignored. The call's own `finally` releases the lease once in-flight work has settled.
  function cancelRequest(params) {
    const rid = params && typeof params === 'object' ? params.requestId : undefined
    if (typeof rid !== 'string' && !(typeof rid === 'number' && Number.isFinite(rid))) return
    const call = byRequest.get(rid)
    if (!call || call.cancelled) return
    log(`cancelling request ${rid}`)
    try {
      call.cancelByClient()
    } catch {
      /* best-effort */
    }
  }

  function onLine(line) {
    if (!line.trim()) return
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return rpcError(null, -32700, 'parse error: not valid JSON')
    }
    const isObj = msg && typeof msg === 'object' && !Array.isArray(msg)
    if (isObj && msg.method === undefined && ('result' in msg || 'error' in msg)) return undefined // a client's response to us: ignored
    const validId = (v) => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))
    if (!isObj || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return rpcError(
        isObj && validId(msg.id) ? msg.id : null,
        -32600,
        'invalid request: expected a JSON-RPC 2.0 object with a method',
      )
    }
    if (msg.id === undefined) {
      // a notification: never answered
      if (msg.method === 'notifications/cancelled') cancelRequest(msg.params)
      return undefined
    }
    if (!validId(msg.id)) return rpcError(null, -32600, 'invalid request: id must be a string or a number')
    const p = handle(msg).catch((e) => {
      log(`internal error: ${e && e.message}`)
      rpcError(msg.id, -32603, 'internal error')
    })
    pending.add(p)
    p.finally(() => pending.delete(p))
    return undefined
  }

  // Line splitter with a length cap: an over-long line is answered with -32700 and discarded to its newline.
  const decoder = new StringDecoder('utf8')
  let buf = ''
  let skipping = false
  const feed = (chunk) => {
    buf += typeof chunk === 'string' ? chunk : decoder.write(chunk)
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (skipping) {
        skipping = false
        continue
      }
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
        rpcError(null, -32700, `parse error: line over ${MAX_LINE_BYTES} bytes`)
        continue
      }
      onLine(line)
    }
    if (buf.length * 3 > MAX_LINE_BYTES && Buffer.byteLength(buf) > MAX_LINE_BYTES) {
      if (!skipping) rpcError(null, -32700, `parse error: line over ${MAX_LINE_BYTES} bytes`)
      skipping = true
      buf = ''
    }
  }
  let finish
  const done = new Promise((resolve) => {
    finish = resolve
  })
  const onEnd = async () => {
    if (closing) return
    closing = true
    if (buf.trim() && !skipping) onLine(buf)
    for (const c of [...live]) c.cancel() // stdin closed mid-call: stop the work, then let it settle and release
    await Promise.allSettled([...pending])
    await Promise.race([session._lane, sleep(15000)]) // let a stopped call finish its in-flight request and release its lease
    session.releaseLease('mcp session ended')
    finish(0)
  }
  input.on('data', feed)
  input.on('end', onEnd)
  input.on('close', onEnd)

  return {
    done,
    session,
    close() {
      onEnd()
      return done
    },
  }
}

// CLI entry: serve on process stdio until stdin closes. Returns the exit code. Anything the code (or a library)
// prints with console.log goes to stderr so stdout stays protocol-only.
async function run(opts = {}) {
  const util = require('util')
  const toErr = (...a) => {
    try {
      process.stderr.write(util.format(...a) + '\n')
    } catch {
      /* ignore */
    }
  }
  console.log = toErr
  console.info = toErr
  console.debug = toErr
  const server = createMcpServer(opts)
  const onFatal = (e) => {
    try {
      process.stderr.write(`[brighttest mcp] fatal: ${e && e.message}\n`)
    } catch {
      /* ignore */
    }
    server.session.releaseLease('mcp session error')
    process.exit(1)
  }
  process.once('uncaughtException', onFatal)
  // A stop signal or a normal exit must not leave the net window's session lease held until its idle TTL. Release
  // synchronously, then restore the default signal behavior by re-raising it.
  const stopped = () => {
    try {
      server.session.releaseLease('mcp session stopped')
    } catch {
      /* best-effort */
    }
  }
  process.once('exit', stopped)
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.once(sig, () => {
      stopped()
      process.kill(process.pid, sig)
    })
  }
  process.stdin.resume()
  return server.done
}

module.exports = { createMcpServer, run, Session, SUPPORTED_PROTOCOLS }
