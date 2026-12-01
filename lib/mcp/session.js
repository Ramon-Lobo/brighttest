// @ts-check
'use strict'
const fs = require('fs')
const path = require('path')
const { LIMITS } = require('./tools')
const { fail, cap } = require('./common')

// The session coordinator: the one place that owns the device lease, the session hub window and the session hub
// of an MCP server process. It also holds the per-session counters and the net proxy the tools share. The tools
// themselves are plain functions (ctx, args, call) in device-tools.js, net-tools.js, state-tools.js and
// perf-tools.js; ctx is a Session. Each tool file lists the members it uses in its NEEDS constant.

// instrument.state.redact.paths from brighttest.json: the masks the hub log applies to state values.
function statePaths(cfg) {
  const r = cfg && cfg.instrument && cfg.instrument.state && cfg.instrument.state.redact
  return r && Array.isArray(r.paths) ? r.paths.filter((v) => typeof v === 'string') : []
}

class Session {
  /** @param {{ cwd: string, deps?: Record<string, any>, limits?: Record<string, number>, env?: NodeJS.ProcessEnv }} o */
  constructor({ cwd, deps = {}, limits = {}, env = process.env }) {
    this.cwd = cwd
    this.env = env
    this.limits = { ...LIMITS, ...limits }
    this.deps = deps
    this.pressed = 0
    this.flowRuns = 0
    /** @type {any} */
    this.lease = null // the lease of the call running right now, if any
    this._lane = Promise.resolve() // device tools run one at a time per session
    /** @type {any} */
    this._device = null
    this.lastPressEnd = 0
    /** @type {any} */
    this._ident = null
    /** @type {any} */
    this.win = null // the session hub window, while open
    /** @type {any} */
    this.hub = null
    /** @type {any} */
    this.hubInfo = null // { host, port, leaseId, startedAt } of the session hub, while the window is open
    this.agentSeen = false // the app agent was live on this window's hub (STATE_AGENT_GONE vs STATE_AGENT_UNREACHABLE)
    this.hubNet = false // the session net proxy is mounted in the window's hub (net tools, or a net-kind opener)
    /** @type {(line: string) => void} */
    this.hubLog = () => {} // the hub log sink (set by createMcpServer: one `[brighttest hub] ...` line per call, on stderr)
    /** @type {Map<any, { method: string, path: string }>} */
    this._hubReqs = new Map() // net request id -> { method, path } until its response is logged
  }

  // Net proxy events of the session hub as hub log lines: method, path (no query), status, byte counts; never a body.
  hubNetEvent(kind, data) {
    if (!this.hub || !data) return
    if (kind === 'net.request') {
      let p = ''
      try {
        p = new URL(String(data.url)).pathname
      } catch {
        p = '?'
      }
      this._hubReqs.set(data.id, { method: String(data.method || ''), path: p })
      if (this._hubReqs.size > 1000) this._hubReqs.delete(this._hubReqs.keys().next().value)
    } else if (kind === 'net.response') {
      const r = this._hubReqs.get(data.id) || { method: '?', path: '?' }
      this._hubReqs.delete(data.id)
      this.hubLog(
        `request ${r.method} ${r.path} -> ${data.status} (${Number(data.bytes) || 0} response bytes, source ${data.source || '?'})`,
      )
    } else if (kind === 'net.error') {
      const r = this._hubReqs.get(data.id) || { method: '?', path: '?' }
      this._hubReqs.delete(data.id)
      // Refused passthrough (403) and bad target (400) events carry the real status and bytes of the proxy response.
      if (Number.isInteger(data.status)) {
        this.hubLog(
          `request ${r.method} ${r.path} -> ${data.status} (${Number(data.bytes) || 0} response bytes, source ${data.refused ? 'refused' : 'error'})`,
        )
        return
      }
      if (data.refused) {
        // Fallback for older events without status/bytes: the proxy answered 403 with a fixed text body, so derive them.
        const reason = String(data.detail || '').replace(/^refused: /, '')
        const bytes = Buffer.byteLength(
          `brighttest net: passthrough refused (${reason}). Add the host to net.upstreamHosts to allow it.\n`,
        )
        this.hubLog(`request ${r.method} ${r.path} -> 403 (${bytes} response bytes, source refused)`)
        return
      }
      this.hubLog(`request ${r.method} ${r.path} failed (${data.kind || 'error'})`)
    }
  }

  get devices() {
    return this.deps.devices || require('../devices')
  }
  get createDevice() {
    return this.deps.createDevice || require('../e2e/ecp').createDevice
  }

  // The one device this session targets: brighttest's resolution chain only (env, project .env, cache).
  target() {
    const t = this.devices.resolveDevice({ cwd: this.cwd })
    if (!t.host)
      throw fail(
        'NO_DEVICE',
        'no device configured: set ROKU_HOST (and ROKU_PASSWORD for screenshots) in the environment, a project .env, or run `brighttest devices`; these are not tool parameters',
      )
    return { host: t.host, password: t.password, source: t.source, ecpPort: this.devices.resolveEcpPort() }
  }

  /** @returns {string[]} */
  secrets() {
    const out = [this.env.ROKU_PASSWORD]
    try {
      out.push(this.devices.resolveDevice({ cwd: this.cwd }).password)
    } catch {
      /* none */
    }
    return /** @type {string[]} */ (out.filter(Boolean))
  }

  // A call that timed out while queued never runs: its signal is already aborted when its turn comes.
  exclusive(call, fn) {
    const run = this._lane.then(() => {
      if (call.signal.aborted) throw new Error('dropped before it ran')
      call.begin()
      return fn()
    })
    this._lane = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  // Git identity of the project, read once per session so no git process is spawned per call.
  identity(L) {
    if (!this._ident)
      this._ident = typeof L.gitIdentity === 'function' ? L.gitIdentity(this.cwd) : { worktree: null, branch: null }
    return this._ident
  }

  // The identity lease key of a device (taken before the address key): the one remembered in the lease dir by any lane
  // that read it. No device request here: a busy device must see no ECP traffic. Null when unknown (address key only).
  identityKeyOf(t) {
    if (this.deps.identityKeyFor === null || (this.deps.leaseLib && !this.deps.identityKeyFor))
      return Promise.resolve(null) // a stubbed lease lib has no identity
    const f = this.deps.identityKeyFor || require('../device-identity').identityKeyFor
    return Promise.resolve()
      .then(() => f(t.host, t.ecpPort, { dir: require('../device-lease').defaultDir(this.env), read: false }))
      .catch(() => null)
  }

  // One command lease around one call. Fails fast when busy (no ECP request is sent). A lost or expired
  // lease aborts the call (LEASE_LOST); it never exits the process.
  async acquireLease(t, call) {
    const L = this.deps.leaseLib || require('../device-lease')
    const identityKey = (await this.identityKeyOf(t)) || undefined
    const budget = (call.limitMs || this.limits.toolTimeoutMs) + 30000
    try {
      return await L.acquire({
        host: t.host,
        port: t.ecpPort,
        agent: this.env.BRIGHTTEST_AGENT || undefined,
        purpose: 'brighttest mcp tool call',
        command: ['brighttest', 'mcp'],
        secrets: this.secrets(),
        env: this.env,
        mode: 'command',
        waitMs: 0,
        identityKey,
        identity: this.identity(L),
        cwd: this.cwd,
        maxHoldMs: budget,
        idleMs: budget,
        onWait: () => {},
        onWarn: () => {},
        foregroundCheck: false,
        onLost: (reason) => call.lose(`lease lost (${reason})`),
        onExpire: () => call.lose('lease reached its deadline'),
      })
    } catch (e) {
      throw this.leaseError(e, t)
    }
  }

  leaseError(e, t) {
    const c = e && e.code
    if (c === 'BUSY' || c === 'TIMEOUT')
      return fail(
        'DEVICE_BUSY',
        `device ${t.host} is in use by another brighttest session (see \`brighttest device status\`); no request was sent. Retry later.`,
      )
    if (c === 'LEASE_LOST') return fail('LEASE_LOST', 'the device lease is not held; no request was sent')
    return fail(
      c === 'IO' ? 'LEASE_DIR_UNUSABLE' : 'LEASE_FAILED',
      `could not take the device lease on ${t.host}: ${e && e.message}`,
    )
  }

  // ---- session hub window ----
  // Lease options shared by the window's session lease and the re-entry of its token.
  windowAcquireOpts(t, L, identityKey) {
    return {
      ...(identityKey ? { identityKey } : {}),
      host: t.host,
      port: t.ecpPort,
      agent: this.env.BRIGHTTEST_AGENT || undefined,
      purpose: 'brighttest mcp session hub window',
      command: ['brighttest', 'mcp'],
      secrets: this.secrets(),
      env: this.env,
      identity: this.identity(L),
      cwd: this.cwd,
      onWait: () => {},
      onWarn: () => {},
      foregroundCheck: false,
    }
  }

  // The one config loader. A brighttest.json that exists but cannot be read or parsed throws CONFIG_INVALID (naming the
  // file and the kind of failure, never its content) instead of returning defaults; a missing file is the defaults.
  loadCfg() {
    try {
      return require('../config').loadConfig(this.cwd)
    } catch (e) {
      const file = require('path').join(this.cwd, 'brighttest.json')
      // A JSON SyntaxError message can quote file content (possibly a secret), so name only the kind of failure.
      const cause =
        e instanceof SyntaxError
          ? 'it is not valid JSON'
          : String((e && e.message) || e)
              .split('\n')[0]
              .slice(0, 200)
      throw fail(
        'CONFIG_INVALID',
        `cannot load ${file}: ${cause}. Fix the file, or start the MCP server with its working directory at the project root`,
      )
    }
  }

  // Open the window (one session lease, idle TTL never above sessionIdle) and start the session's own LAN hub in it.
  // kind 'net' starts the hub with the session net proxy; kind 'state' starts it without (the hub answers net hellos
  // active:false until a net tool mounts the proxy, see ensureNet). A hub start failure releases the window and fails
  // with NET_FAILED.
  async openWindow(t, kind = 'net') {
    const L = this.deps.leaseLib || require('../device-lease')
    const { createNetWindow } = require('./net-window')
    const cfg = this.loadCfg()
    const st = require('../device-lease').resolveSettings({ cfg, env: this.env })
    const win = createNetWindow({
      leaseLib: L,
      acquireOpts: this.windowAcquireOpts(t, L, await this.identityKeyOf(t)),
      storeOpts: { env: this.env },
      idleMs: st.idleMs,
      maxMs: st.sessionMaxMs,
      onRelease: () => this.windowReleased(win),
    })
    try {
      await win.open()
    } catch (e) {
      throw this.leaseError(e, t)
    }
    this.win = win
    try {
      await this.startHub(t, win, cfg, { net: kind !== 'state' })
    } catch (e) {
      win.release('hub start failed')
      const inUse = e && e.code === 'EADDRINUSE'
      throw fail(
        'NET_FAILED',
        cap(
          inUse
            ? 'the instrument hub port is already in use; free it or set instrument.hub.port in brighttest.json'
            : `the session hub could not start: ${e && e.message}`,
        ),
      )
    }
    return win
  }

  async startHub(t, win, cfg, { net = true } = {}) {
    const { hubAddress, startLanHub } = require('../instrument/hub')
    const addr = hubAddress(cfg)
    const start = this.deps.startLanHub || startLanHub
    const hub = await start({
      deviceHost: t.host,
      lease: win.view(),
      tokens: [require('crypto').randomBytes(16).toString('hex')],
      port: addr.port,
      env: this.env,
      log: (s) => this.hubLog(s),
      redactPaths: statePaths(cfg),
      ...(net ? { netProxy: this.net().proxy } : {}),
    })
    if (!win.isOpen) {
      try {
        await hub.stop()
      } catch {
        /* best-effort */
      }
      throw Object.assign(new Error('the lease was lost while the hub started'), { code: 'LEASE_LOST' })
    }
    this.hub = hub
    this.hubNet = !!net
    this.hubInfo = { host: addr.host, port: addr.port, leaseId: win.leaseId, startedAt: win.startedAt }
    this.hubLog(`session hub started on port ${addr.port} for ${t.host}`)
  }

  // The window ended (idle, sessionMax, loss, session end, hub failure): drop the hub and its record. The session net
  // proxy and its mocks stay until session end; the next device call takes a command lease.
  windowReleased(win) {
    if (this.win === win) this.win = null
    const hub = this.hub
    this.hub = null
    this.hubInfo = null
    this.hubNet = false
    this.agentSeen = false
    if (hub) this.hubLog('session hub stopped')
    if (hub && typeof hub.stop === 'function') {
      try {
        Promise.resolve(hub.stop()).catch(() => {})
      } catch {
        /* best-effort */
      }
    }
  }

  // A net tool inside an open window: mount the session proxy into the running hub if the window was opened by a
  // state tool . Idempotent.
  ensureNet() {
    const hub = this.hub
    if (!hub || this.hubNet) return
    try {
      hub.mountNet(this.net().proxy)
    } catch (e) {
      throw fail('NET_FAILED', cap(`the session hub could not mount the network proxy: ${e && e.message}`))
    }
    this.hubNet = true
    this.hubLog('session net proxy mounted')
  }

  // Run fn({ device, target }) in this session's device lane under its own lease. The device handle refuses to
  // act once the call is aborted (timeout, lost lease).
  // window: false | true | 'net' | 'state' (true means 'net'): the kind of window this tool opens when none is open.
  // precheck({ device, target }): runs once under a command lease before a window would open (a throw opens nothing).
  /** @param {any} call @param {(ctx: any) => any} fn @param {{ window?: boolean | string, precheck?: ((ctx: any) => any) | null }} [o] */
  withDevice(call, fn, { window = false, precheck = null } = {}) {
    return this.exclusive(call, async () => {
      const t = this.target()
      if (window && !this.win && precheck) {
        const pl = await this.acquireLease(t, call)
        this.lease = pl
        try {
          if (!this._device)
            this._device = this.createDevice({ host: t.host, password: t.password, ecpPort: t.ecpPort })
          await precheck({ device: require('../e2e/run').guardDevice(this._device, call.signal), target: t })
        } finally {
          if (this.lease === pl) this.lease = null
          try {
            pl.release('mcp precheck ended')
          } catch {
            /* best-effort */
          }
        }
      }
      if (window && !this.win) await this.openWindow(t, window === 'state' ? 'state' : 'net')
      const win = this.win
      let lease
      /** @type {(() => void) | null} */
      let endCall = null
      if (win) {
        // Inside the net window: re-enter the window's lease (no second lease); a loss stops this call.
        const L = this.deps.leaseLib || require('../device-lease')
        try {
          lease = await win.reenter({ ...this.windowAcquireOpts(t, L, await this.identityKeyOf(t)), mode: 'command' })
        } catch (e) {
          throw this.leaseError(e, t)
        }
        endCall = win.begin((why) => call.lose(`session hub window ended (${why})`))
      } else lease = await this.acquireLease(t, call)
      this.lease = lease
      let released = false
      const release = () => {
        if (released) return
        released = true
        if (this.lease === lease) this.lease = null
        if (endCall) endCall()
        else
          try {
            lease.release('mcp call ended')
          } catch {
            /* best-effort */
          }
      }
      call.releaseNow = release // used only when the lease is already gone (LEASE_LOST)
      try {
        if (call.signal.aborted) throw new Error('aborted')
        if (!this._device) this._device = this.createDevice({ host: t.host, password: t.password, ecpPort: t.ecpPort })
        const { guardDevice } = require('../e2e/run')
        return await fn({ device: guardDevice(this._device, call.signal), target: t })
      } finally {
        release()
      }
    })
  }

  releaseLease(why) {
    if (this.win) this.win.release(why || 'mcp session ended') // lease first, then the hub; the net proxy goes below
    this.closeNet() // net mocks are scoped to the session
    const l = this.lease
    this.lease = null
    if (l && typeof l.release === 'function') {
      try {
        l.release(why || 'mcp session ended')
      } catch {
        /* best-effort */
      }
    }
  }

  target0() {
    try {
      return this.target()
    } catch {
      return null
    }
  }

  // ---- net tools: the session's own proxy and rule set, reused from lib/instrument; mocks end with the session ----
  // The project's instrument.net.redact block (extra headers, query names, JSON paths), so the session proxy and the
  // output redactor mask the same things a headless run does. A missing file means the defaults; an unreadable one throws.
  netRedactConfig() {
    const net = this.loadCfg().instrument.net
    return net && typeof net === 'object' && net.redact && typeof net.redact === 'object' && !Array.isArray(net.redact)
      ? net.redact
      : {}
  }

  // instrument.net.upstreamHosts and .unmatched, read like Studio and the headless lane so a passthrough the project
  // allows is not refused here. Invalid values are ignored (the proxy then keeps its safe defaults: refuse, fail).
  // A config file that exists but cannot be read or parsed throws NET_CONFIG (naming the file and cause) instead of
  // silently refusing every request. A missing file is not an error: it means the defaults.
  netPassthroughConfig() {
    let cfg
    try {
      cfg = this.loadCfg()
    } catch (e) {
      throw fail('NET_CONFIG', `${e.message}; net tools stay unavailable until then`)
    }
    const n = require('../instrument/net-headless').netBlock(cfg)
    const out = {}
    if (Array.isArray(n.upstreamHosts)) out.upstreamHosts = n.upstreamHosts
    if (n.unmatched === 'fail' || n.unmatched === 'passthrough') out.unmatched = n.unmatched
    return out
  }

  net() {
    if (!this._net) {
      const rules = require('../instrument/net-rules')
      const pc = this.netPassthroughConfig() // first: a bad config fails here as NET_CONFIG
      const redact = this.netRedactConfig()
      if (!this.deps.netProxy) {
        try {
          require('../instrument/net-proxy').assertPassthroughHosts(pc.unmatched, pc.upstreamHosts, 'instrument.net')
        } catch (e) {
          throw fail('NET_CONFIG', e.message)
        }
      }
      const proxy =
        this.deps.netProxy ||
        /** @type {any} */ (require('../instrument/net-proxy')).createNetProxy({
          root: this.cwd,
          redact,
          ...pc,
          bodyDir: this.netSpillDir(),
          spillBytes: 64 * 1024,
          warn: () => {},
          emit: (k, d) => this.hubNetEvent(k, d),
        })
      this._net = {
        proxy,
        ctl: /** @type {any} */ (require('../instrument/net-ctl')).createNetCtl({ proxy, root: this.cwd }),
        redactor: rules.makeRedactor(redact),
        rules: 0,
      }
    }
    return this._net
  }

  // Per-session directory the net proxy spills large bodies into, so they do not stay in the heap. Removed by closeNet().
  netSpillDir() {
    if (!this._netSpill)
      this._netSpill = path.join(
        require('os').tmpdir(),
        `brighttest-mcp-${process.pid}-${Date.now().toString(36)}`,
        'net-bodies',
      )
    return this._netSpill
  }

  closeNet() {
    const n = this._net
    this._net = null
    if (this._netSpill) {
      try {
        fs.rmSync(path.dirname(this._netSpill), { recursive: true, force: true })
      } catch {
        /* best-effort */
      }
      this._netSpill = null
    }
    if (n && !this.deps.netProxy && typeof n.proxy.close === 'function') {
      try {
        n.proxy.close()
      } catch {
        /* best-effort */
      }
    }
  }
}

module.exports = { Session }
