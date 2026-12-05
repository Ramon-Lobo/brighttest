// @ts-check
'use strict'
const path = require('path')
const core = require('./core')
const {
  LeaseError,
  DEFAULTS,
  SCHEMA,
  DEFAULT_ECP_PORT,
  POLL_MS,
  POLL_JITTER_MS,
  WAIT_LINE_MS,
  SETTLE_MS,
  TICKET_GRACE_MS,
  parseDuration,
  checkMaxHold,
  formatDuration,
  redactArgv,
  redactText,
  stripHostPasswords,
  hashSerial,
  keyFromIdentity,
  normalizeKey,
  gitIdentity,
  newLeaseId,
  defaultAgent,
  safeUser,
} = core
const { createStore } = require('./store')
const { cleanVerb, snapshot, interactiveFields } = require('./format')
const { registerWaiter, installProcessHandlers } = require('./registry')
const { reentrantLease, heldLease, pairLease } = require('./lease')
const { sessionLease, renewSession } = require('./session')

// Acquiring a lease: the key choice, the queue and the head-of-queue attempt.

// Options (all optional except host/key): host, port, key, mode ('command'), agent, purpose, command
// (argv for the audit record), secrets (strings to redact), waitMs, maxHoldMs, expectMs, serial,
// onWait(snapshot), signal (AbortSignal), env, dir, and test seams (now, isAlive, pidStart, sleep, fs,
// hostname, pid, lookup, timers:false, ticketGraceMs, pollMs).
// LSE-T15: advisory only. After a lease is held and nothing was ahead of us, if the dev channel is already in
// front, it may be left over from an earlier run or in use outside a lease: print one stderr line (with the newest
// earlier brighttest activity on the key as a hint) and carry on. A registered child, an install, hygiene and the
// probe timing never change when it prints; only a recent leased end silences it. Fire-and-forget:
// it never delays or fails the acquire, never touches the lease record, and release() cancels it (the socket
// and timer are unref'd and destroyed on timeout or oversize; a still-connecting socket can keep a library
// process alive for up to the 1 s timeout if release() is never called). Silent when this key saw any end event
// (released, reclaimed, forced, lost) within the last 10 minutes
// (normal leased use leaves the dev channel up), when the warning has nowhere to go (`onWarn: null`), or when
// off (BRIGHTTEST_LEASE_NO_FOREGROUND_CHECK=1, opts.foregroundCheck === false). Never throws.
const FOREGROUND_TIMEOUT_MS = 1000
const FOREGROUND_MAX_BYTES = 64 * 1024
const FOREGROUND_RECENT_MS = 10 * 60 * 1000
// Any way a leased run ended: it may have left the dev channel up on purpose (or by crashing).
const RECENT_ENDS = new Set(['released', 'reclaimed', 'forced', 'lost'])
const HINT_WHAT = {
  released: 'released',
  reclaimed: 'reclaimed',
  forced: 'force-unlocked',
  lost: 'lost',
  installed: 'install',
  bypass: 'run without the lease',
}
// The newest earlier brighttest activity on the key, from the events already read. Never throws.
function foregroundHint(events, leaseId, now, secrets) {
  const none = ' No earlier brighttest activity is recorded for this device.'
  try {
    const { clean, ago } = require('../device-installed')
    /** @type {any} */
    let best = null
    let bestT = -Infinity
    for (const e of events) {
      if (!e || typeof e !== 'object' || !Object.hasOwn(HINT_WHAT, e.ev) || e.leaseId === leaseId) continue
      const t = Date.parse(e.t)
      if (Number.isFinite(t) && t >= bestT) {
        best = e
        bestT = t
      }
    }
    if (!best) return none
    const raw = best.ev === 'installed' ? best.by && best.by.agent : best.agent
    const label = clean(redactText(raw == null ? '' : String(raw), secrets))
    return ` Last brighttest activity here: ${HINT_WHAT[best.ev]} ${ago(now - bestT)}${label ? ` (${label})` : ''}.`
  } catch {
    return none
  }
}
/** @param {{ store: *, key: string, leaseId: string, opts: *, env: * }} o */
function foregroundAdvisory({ store, key, leaseId, opts, env }) {
  /** @type {import('http').ClientRequest | null} */
  let req = null
  const cancel = () => {
    try {
      if (req) req.destroy()
    } catch {
      /* advisory */
    }
  }
  try {
    if (
      !opts.host ||
      opts.foregroundCheck === false ||
      opts.onWarn === null ||
      env.BRIGHTTEST_LEASE_NO_FOREGROUND_CHECK === '1'
    )
      return
    const now = store.now()
    const since = now - FOREGROUND_RECENT_MS
    const events = store.readEvents({ key })
    if (events.some((e) => e && RECENT_ENDS.has(e.ev) && Date.parse(e.t) >= since)) return
    const host = stripHostPasswords(String(opts.host).trim())
    const port = opts.port == null || opts.port === '' ? DEFAULT_ECP_PORT : Number(opts.port)
    const warn = opts.onWarn || ((m) => process.stderr.write(m + '\n'))
    const done = (xml) => {
      try {
        const app = require('../e2e/ecp').parseActiveApp(xml)
        if (app.id !== 'dev' && app.uiLocation !== 'dev') return
        const cur = store.readHolder(key) // still our lease? (a stale line after release is noise)
        if (!cur || !cur.lease || cur.lease.leaseId !== leaseId) return
        warn(
          `[brighttest lease] device ${redactText(host, opts.secrets || [])}: the dev channel was already in the foreground when this lease was taken. It may be left over from an earlier run, or another tool may be using the device.` +
            foregroundHint(events, leaseId, now, opts.secrets || []),
        )
      } catch {
        /* advisory */
      }
    }
    req = require('http').get(
      {
        host: host.replace(/^\[|\]$/g, ''),
        port,
        path: '/query/active-app',
        agent: false,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.destroy()
          return
        }
        const chunks = []
        let n = 0
        res.on('data', (c) => {
          n += c.length
          if (n > FOREGROUND_MAX_BYTES) {
            res.destroy()
            chunks.length = 0
          } else chunks.push(c)
        })
        res.on('end', () => {
          if (n <= FOREGROUND_MAX_BYTES) done(Buffer.concat(chunks).toString('utf8'))
        })
        res.on('error', () => {})
      },
    )
    const timer = setTimeout(() => /** @type {import('http').ClientRequest} */ (req).destroy(), FOREGROUND_TIMEOUT_MS)
    timer.unref()
    req.on('socket', (sock) => sock.unref())
    req.on('close', () => clearTimeout(timer))
    req.on('error', () => {})
  } catch {
    /* advisory */
  }
  return cancel
}

// A device lane that knows the device identity takes TWO leases, identity key first and then the address key,
// both under one leaseId (so one token is one hold). Paths that only know an address (Studio, the MCP server,
// pool picks, status) take the address key alone, so they still collide with an identity-keyed lane; two
// identity-keyed lanes collide on the identity key even when they reach the device by different addresses.
// Options: deviceId (serial / device-id, hashed here) or identityKey (an already hashed `id-…` key, e.g. the
// one remembered for the host when the device-info read failed). With opts.key set: that one key only.
async function acquire(opts = {}) {
  const deviceId = opts.deviceId != null && String(opts.deviceId).trim() !== '' ? opts.deviceId : null
  const idKey = opts.key
    ? null
    : deviceId
      ? keyFromIdentity(deviceId)
      : typeof opts.identityKey === 'string' && /^id-[0-9a-f]{16}$/.test(opts.identityKey)
        ? opts.identityKey
        : null
  if (!idKey) return acquireOne({ ...opts, deviceId: undefined, identityKey: undefined })
  const store = opts.store || createStore(opts)
  const env = opts.env || process.env
  const addrKey = await normalizeKey(opts.host, { port: opts.port, lookup: opts.lookup })
  const t0 = store.now()
  const waitMs = opts.waitMs != null ? opts.waitMs : parseDuration(DEFAULTS.wait)
  const base = { ...opts, store, deviceId: undefined, identityKey: undefined }
  // A token that already holds either key: the single-hold rule, a no-op lease (acquireOne checks the token).
  const token = opts.token !== undefined ? opts.token : env.BRIGHTTEST_LEASE
  if (token) {
    for (const k of [idKey, addrKey]) {
      /** @type {import('../../types/lease').HolderRead} */
      let rec = null
      try {
        rec = store.readHolder(k)
      } catch (e) {
        throw store.ioError(e, store.dir)
      }
      if (rec && rec.lease && rec.lease.leaseId === token) return acquireOne({ ...base, key: k })
    }
  }
  const first = await acquireOne({ ...base, key: idKey })
  let second
  let marked = false
  try {
    second = await acquireOne({
      ...base,
      host: opts.host,
      key: addrKey,
      leaseId: first.leaseId,
      token: null,
      foregroundCheck: false,
      waitMs: waitMs === 0 ? 0 : Math.max(0, waitMs - (store.now() - t0)),
      // Queued for the second key while holding the first: say so on the first key's record (waitingOn), so a
      // waiter behind us sees the real blocker, not a device that looks merely busy.
      onBlocked: () => {
        marked = true
        setWaitingOn(store, first, addrKey)
      },
    })
  } catch (e) {
    try {
      first.release()
    } catch {
      /* best-effort */
    }
    throw e
  }
  if (marked) setWaitingOn(store, first, null)
  return pairLease(first, second, [idKey, addrKey])
}

// Record (or clear, with key null) `waitingOn: <key>` in the holder record of a lease we hold. Additive field: old
// readers ignore it. The in-memory record is updated too, so the next heartbeat rewrite keeps it. Best-effort.
function setWaitingOn(store, held, waitKey) {
  try {
    const key = held.key
    const rec = held.record
    if (rec) {
      if (waitKey) rec.waitingOn = waitKey
      else delete rec.waitingOn
    }
    store.withMutexSync(
      key,
      () => {
        const cur = store.readHolder(key)
        if (!cur || !cur.lease || cur.lease.leaseId !== held.leaseId) return false
        const next = { ...cur.lease }
        if (waitKey) next.waitingOn = waitKey
        else delete next.waitingOn
        store.replaceFile(store.holderPath(key), JSON.stringify(next, null, 2))
        return true
      },
      { tries: 25, fallback: false },
    )
  } catch {
    /* display only */
  }
}

async function acquireOne(opts = {}) {
  const store = opts.store || createStore(opts)
  const env = opts.env || process.env
  const keyNotes = [...(opts.keyNotes || [])] // key caveats, written to events.log once the key directory exists
  const deviceId = opts.deviceId
  const key =
    opts.key ||
    (await normalizeKey(opts.host, {
      port: opts.port,
      lookup: opts.lookup,
      deviceId,
      onFallback: (h) => {
        keyNotes.push(
          `key fallback: could not resolve "${h}"; leased by name, so a process that resolves it (or uses its IP) gets a different key`,
        )
        ;(opts.onWarn || ((m) => process.stderr.write(m + '\n')))(
          `[brighttest lease] warning: could not resolve "${h}"; leasing it by name. Another process that resolves it (or uses its IP) gets a different lease key, so both may use the device at once. Use the device IP.`,
        )
      },
    }))
  if (!opts.key && !deviceId && opts.port != null && opts.port !== '' && Number(opts.port) !== DEFAULT_ECP_PORT) {
    keyNotes.push(
      `key differs by ECP port: port ${Number(opts.port)} is not the default ${DEFAULT_ECP_PORT}, so key ${key} differs from a lane using the default port on the same device`,
    )
  }
  const mode = opts.mode || 'command'
  const secrets = opts.secrets || []

  // Re-entrancy: a token in BRIGHTTEST_LEASE that holds THIS key → a no-op lease. A token that holds
  // another key → normal acquire. A token that holds nothing → LEASE_LOST (never a silent unlocked run).
  const token = opts.token !== undefined ? opts.token : env.BRIGHTTEST_LEASE
  if (token) {
    let rec
    try {
      rec = store.readHolder(key)
    } catch (e) {
      throw store.ioError(e, store.dir)
    }
    if (rec && rec.lease && rec.lease.leaseId === token) {
      if (rec.lease.mode === 'session') {
        // A session token past its idle TTL or cap is not valid, even before a waiter reclaims the file.
        const why = store.staleReason(rec)
        if (why)
          throw new LeaseError(
            'LEASE_LOST',
            `[brighttest lease] session lease ${token.slice(0, 8)}… on ${key} has expired (${why}); lock the device again`,
            { key },
          )
        // every use of the token renews the idle TTL, on every key the token holds (identity and address)
        for (const k of new Set([key, ...store.findTokenKeys(token)])) renewSession(store, k, token, { log: false })
      }
      return reentrantLease(store, key, rec.lease, opts)
    }
    if (!store.findToken(token)) {
      throw new LeaseError(
        'LEASE_LOST',
        `[brighttest lease] lease ${token.slice(0, 8)}… (BRIGHTTEST_LEASE) is no longer held; refusing to run unlocked`,
        { key },
      )
    }
  }

  // Before the first createExclusive: a signal is only delivered to JS when the loop turns, so with the handlers
  // in place a SIGINT between the create and registerHeld still finds the lease held and releases it.
  installProcessHandlers()
  store.ensureKeyDir(key)
  for (const note of keyNotes) store.logEvent(key, { ev: 'note', note })
  const pid = opts.pid || process.pid
  const leaseId = opts.leaseId || newLeaseId()
  const t0 = store.now()
  const waitMs = opts.waitMs != null ? opts.waitMs : parseDuration(DEFAULTS.wait)
  const session = mode === 'session'
  const maxHoldMs = checkMaxHold(
    opts.maxHoldMs != null ? opts.maxHoldMs : parseDuration(session ? DEFAULTS.sessionMax : DEFAULTS.maxHold),
  )
  const idleMs = session
    ? Math.min(opts.idleMs != null ? opts.idleMs : parseDuration(DEFAULTS.sessionIdle), maxHoldMs)
    : null
  const pollMs = opts.pollMs != null ? opts.pollMs : POLL_MS
  const graceMs = opts.ticketGraceMs != null ? opts.ticketGraceMs : TICKET_GRACE_MS
  const ident = opts.identity || gitIdentity(opts.cwd || process.cwd())
  const myStart = opts.pidStartValue !== undefined ? opts.pidStartValue : store.startOf(pid)
  const command = redactArgv(opts.command || ['brighttest', ...process.argv.slice(2)], secrets)
  const agent = redactText(opts.agent || env.BRIGHTTEST_AGENT || defaultAgent(env), secrets)
  const purpose = redactText(opts.purpose || env.BRIGHTTEST_PURPOSE || command, secrets)
  const verb = cleanVerb(opts.verb)
  const holder = {
    agent,
    purpose,
    verb,
    pid: session ? null : pid,
    pidStart: session ? null : myStart || null,
    childPids: [],
    hostname: store.hostname,
    machineId: store.ensureMachineId(),
    user: safeUser(env),
    cwd: opts.cwd || process.cwd(),
    worktree: ident.worktree || null,
    branch: ident.branch || null,
    command,
    claudeSessionId: env.CLAUDE_SESSION_ID || null,
    ...(opts.kind === 'interactive' ? interactiveFields(opts, store.now()) : {}),
  }
  const base = { agent, purpose, verb }
  let aheadAtQueue = 0 // tickets ahead of ours when we first queued (0 when the lease was free)

  const makeRecord = () => {
    const at = store.now()
    return {
      schema: SCHEMA,
      leaseId,
      mode,
      device: {
        key,
        host: opts.host ? stripHostPasswords(opts.host) : key,
        port: opts.host ? (opts.port == null || opts.port === '' ? DEFAULT_ECP_PORT : Number(opts.port)) : null,
        serialHash: hashSerial(opts.serial),
      },
      holder,
      acquiredAt: new Date(at).toISOString(),
      heartbeatAt: new Date(at).toISOString(),
      expiresAt: session ? new Date(at + idleMs).toISOString() : null,
      idleMs,
      deadline: new Date(at + maxHoldMs).toISOString(),
      expectMs: opts.expectMs || null,
    }
  }

  const tryLink = () => {
    const rec = makeRecord()
    try {
      return store.createExclusive(store.holderPath(key), JSON.stringify(rec, null, 2)) ? rec : null
    } catch (e) {
      throw store.ioError(e, store.holderPath(key))
    }
  }
  // One attempt as head: free → link; stale → reclaim and retry once. Returns the record or null.
  const attempt = () => {
    for (let i = 0; i < 2; i++) {
      const cur = store.readHolder(key)
      if (!cur) {
        const r = tryLink()
        if (r) return r
        continue
      }
      if (store.staleReason(cur)) {
        store.reclaimIfStale(key, cur, agent)
        continue
      }
      return null
    }
    return null
  }

  const finish = (rec, queued) => {
    const waitedMs = store.now() - t0
    store.logEvent(key, {
      ev: 'acquired',
      leaseId,
      ...base,
      waitedMs,
      queued: !!queued,
      hostname: store.hostname,
      mode,
      queuedAhead: aheadAtQueue,
    })
    const lease = session ? sessionLease(store, key, rec, opts) : heldLease(store, key, rec, opts)
    if (!queued) {
      // after the lease object (heartbeat, signal release) exists
      const cancel = foregroundAdvisory({ store, key, leaseId, opts, env }) || (() => {})
      const inner = lease.release
      lease.release = (...a) => {
        cancel()
        return inner(...a)
      } // a released lease leaves no request in flight
    }
    return lease
  }

  // --wait 0: fail if held OR anyone is queued (no barging).
  if (waitMs === 0) {
    if (store.liveTickets(key, graceMs).length === 0) {
      const rec = attempt()
      if (rec) return finish(rec, false)
    }
    if (!opts.quietBusy) store.logEvent(key, { ev: 'timeout', leaseId, ...base, waitedMs: 0, reason: 'busy' })
    // A quiet caller (the pool scan) polls this path and usually never shows the snapshot: build it on first read,
    // so a quiet wait reads no event log.
    const err = new LeaseError('BUSY', `[brighttest lease] ${key} is busy (--wait 0)`, { key })
    if (opts.quietBusy) {
      let memo
      Object.defineProperty(err, 'snapshot', {
        enumerable: true,
        configurable: true,
        get() {
          if (memo === undefined) memo = snapshot(store, key, null)
          return memo
        },
      })
    } else Object.assign(err, { snapshot: snapshot(store, key, null) })
    throw err
  }

  // Enqueue a ticket, then poll: only the head may try to acquire.
  const waitUntil = t0 + waitMs
  // The ticket content is written to a tmp file first; its name (the FIFO order) is stamped right before the
  // rename that makes it visible, so ticket order matches the order tickets appear to other waiters.
  const ticket = {
    schema: SCHEMA,
    leaseId,
    agent,
    purpose,
    verb,
    pid,
    pidStart: holder.pidStart,
    hostname: store.hostname,
    machineId: holder.machineId,
    cwd: holder.cwd,
    worktree: holder.worktree,
    branch: holder.branch,
    claudeSessionId: holder.claudeSessionId,
    queuedAt: new Date(store.now()).toISOString(),
    waitUntil: new Date(waitUntil).toISOString(),
    mode,
  }
  let ticketPath
  try {
    ticketPath = store.adoptTicket(key, ticket, graceMs)
  } catch (e) {
    throw store.ioError(e, store.queueDir(key))
  }
  if (ticketPath) store.logEvent(key, { ev: 'adopted', leaseId, ...base })
  else
    try {
      const tmp = store.writeTmp(path.join(store.queueDir(key), leaseId), JSON.stringify(ticket))
      ticketPath = path.join(store.queueDir(key), store.ticketName(store.now(), leaseId))
      store.io.renameSync(tmp, ticketPath)
    } catch (e) {
      throw store.ioError(e, store.queueDir(key))
    }
  const removeTicket = () => {
    try {
      store.io.unlinkSync(ticketPath)
    } catch {
      /* gone */
    }
  }
  const unregister = registerWaiter(removeTicket)

  let announced = false
  let settled = opts.settleMs === 0
  let lastWaitLine = -Infinity
  try {
    for (;;) {
      if (opts.signal && opts.signal.aborted) {
        throw new LeaseError('CANCELLED', '[brighttest lease] cancelled while waiting', { key })
      }
      const tickets = store.liveTickets(key, graceMs)
      const mine = tickets.findIndex((t) => t.leaseId === leaseId)
      if (mine === -1 && store.now() < waitUntil) {
        // Our ticket vanished (lease dir deleted, or swept): put it back at its original place; retry next poll.
        try {
          store.ensureKeyDir(key)
          store.replaceFile(ticketPath, JSON.stringify(ticket))
        } catch (e) {
          throw store.ioError(e, ticketPath)
        }
      }
      if (mine === 0 && !settled && tickets.length === 1) {
        // Alone in the queue on the first look: re-check once after a moment, so a ticket stamped in the same
        // millisecond (but made visible a hair later) is not overtaken.
        settled = true
        await store.sleep(SETTLE_MS)
        continue
      }
      settled = true
      if (mine === 0) {
        const rec = attempt()
        if (rec) {
          removeTicket()
          return finish(rec, announced)
        }
      }
      const n = store.now()
      if (!announced) {
        announced = true
        aheadAtQueue = Math.max(0, mine)
        store.logEvent(key, {
          ev: 'queued',
          leaseId,
          ...base,
          hostname: store.hostname,
          mode,
          queuedAhead: aheadAtQueue,
        })
        if (typeof opts.onBlocked === 'function') {
          try {
            opts.onBlocked(key)
          } catch {
            /* display only */
          }
        }
      }
      // The wait line goes out before the deadline check, so a short wait on a slow round still says it waited.
      if (opts.onWait && n - lastWaitLine >= WAIT_LINE_MS) {
        lastWaitLine = n
        try {
          opts.onWait({ ...snapshot(store, key, leaseId), waitUntil: new Date(waitUntil).toISOString() })
        } catch {
          /* display only */
        }
      }
      if (n >= waitUntil) {
        const snap = snapshot(store, key, leaseId)
        store.logEvent(key, { ev: 'timeout', leaseId, ...base, waitedMs: n - t0 })
        throw new LeaseError(
          'TIMEOUT',
          `[brighttest lease] gave up waiting for ${key} after ${formatDuration(n - t0)}`,
          { key, snapshot: snap },
        )
      }
      // Touch the ticket: its mtime is the "last seen alive" the adoption grace counts from.
      try {
        const s = new Date(n)
        store.io.utimesSync(ticketPath, s, s)
      } catch {
        /* recreated next round */
      }
      const jitter = Math.round((store.random() * 2 - 1) * POLL_JITTER_MS * (pollMs / POLL_MS))
      await store.sleep(Math.max(1, Math.min(pollMs + jitter, Math.max(1, waitUntil - n))))
    }
  } finally {
    removeTicket()
    unregister()
  }
}

module.exports = { acquire, acquireOne, setWaitingOn }
