// @ts-check
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const core = require('./core')
const {
  LeaseError,
  isAlive,
  pidStart,
  primePidStarts,
  sleepSync,
  sleepAsync,
  defaultDir,
  TICKET_GRACE_MS,
  TOMBSTONE_TTL_MS,
  EVENTS_MAX_BYTES,
  CORRUPT_GRACE_MS,
  RECLAIM_LOCK_STALE_MS,
} = core
const { computeEtaAt, etaNote } = require('./format')

// The store: persisted lease state (holder.json, queue tickets, tombstones, events.log) and the reclaim mutex.

// ---- pure helpers (shared with the read-only lease monitor; no I/O except the injected liveness probes) -----
// 'dead' when the ticket's waitUntil has passed, or its PID is dead (or reused) and it has not been touched for
// graceMs; else 'live'. A dead ticket is swept by the next waiter; the monitor only reports it.
// ctx = { now (ms), hostname, alive(pid), startOf(pid, opts), graceMs }.
function ticketState(t, ctx = {}) {
  const n = ctx.now != null ? ctx.now : Date.now()
  const alive = ctx.alive || isAlive
  const startOf = ctx.startOf || pidStart
  const graceMs = ctx.graceMs != null ? ctx.graceMs : TICKET_GRACE_MS
  if (t.waitUntil && n > Date.parse(t.waitUntil)) return 'dead'
  if (foreignRecord(t, ctx)) return 'live'
  let dead = !alive(t.pid)
  if (!dead && t.pidStart) {
    let cur = startOf(t.pid)
    if (cur && cur !== t.pidStart) cur = startOf(t.pid, { fresh: true }) // no verdict from a cached mismatch
    if (cur && cur !== t.pidStart) dead = true
  }
  return dead && n - t.mtimeMs > graceMs ? 'dead' : 'live'
}

// A record is from another machine when both sides carry a machine id and they differ; a record without one (written
// before machine ids existed) falls back to the hostname comparison, so old records stay readable. ctx = { machineId, hostname }.
function foreignRecord(rec, ctx = {}) {
  if (!rec) return false
  if (rec.machineId && ctx.machineId) return rec.machineId !== ctx.machineId
  return !!(rec.hostname && rec.hostname !== (ctx.hostname || os.hostname()))
}

function createStore(o = {}) {
  const env = o.env || process.env
  const io = o.fs || fs
  const dir = path.resolve(o.dir || defaultDir(env))
  const now = o.now || (() => Date.now())
  const alive = o.isAlive || isAlive
  const startOf = o.pidStart || pidStart
  // Batched start-time lookup for a poll's tickets; a store with an injected pidStart does no real probing.
  const primeStarts = o.primeStarts || (o.pidStart ? () => {} : primePidStarts)
  const hostname = o.hostname || os.hostname()
  // Stable machine id: persisted in the lease dir, so it survives process starts and hostname changes (macOS renames
  // itself with the network). Read-only callers see null until a writer has created it; those fall back to hostname.
  const machineIdPath = path.join(dir, 'machine.id')
  let machineIdCached = o.machineId || null
  function readMachineId() {
    if (machineIdCached) return machineIdCached
    try {
      const v = String(io.readFileSync(machineIdPath, 'utf8')).trim()
      if (/^[0-9a-f]{16,64}$/.test(v)) machineIdCached = v
    } catch {
      /* not created yet */
    }
    return machineIdCached
  }
  function ensureMachineId() {
    const have = readMachineId()
    if (have) return have
    try {
      io.mkdirSync(dir, { recursive: true, mode: 0o700 })
      createExclusive(machineIdPath, crypto.randomBytes(16).toString('hex')) // a lost race reads the winner's below
    } catch {
      /* best effort: hostname fallback */
    }
    return readMachineId()
  }
  const isForeign = (rec) => foreignRecord(rec, { machineId: readMachineId(), hostname })
  const sleep = o.sleep || sleepAsync
  const random = o.random || Math.random

  const keyDir = (key) => path.join(dir, key)
  const holderPath = (key) => path.join(keyDir(key), 'holder.json')
  const queueDir = (key) => path.join(keyDir(key), 'queue')
  const mutexPath = (key) => path.join(keyDir(key), 'reclaim.lock')
  const eventsPath = (key) => path.join(keyDir(key), 'events.log')
  const tombDir = (key) => path.join(keyDir(key), 'tombstones')
  const dirIdPath = (key) => path.join(keyDir(key), 'dir.id')

  function ioError(e, where) {
    if (e instanceof LeaseError) return e
    const p = e && e.path ? e.path : where
    return new LeaseError(
      'IO',
      `lease dir is not usable: ${p} (${e && e.code ? e.code : e && e.message}). ` +
        'Fix its permissions or free disk space, or point BRIGHTTEST_LEASE_DIR at a writable local directory.',
      { path: p, cause: e },
    )
  }

  function ensureKeyDir(key) {
    try {
      io.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const st = io.statSync(dir)
      if (!st.isDirectory()) {
        const e = Object.assign(new Error('not a directory'), { code: 'ENOTDIR', path: dir })
        throw e
      }
      io.mkdirSync(queueDir(key), { recursive: true, mode: 0o700 })
      io.accessSync(keyDir(key), fs.constants.W_OK)
      io.accessSync(queueDir(key), fs.constants.W_OK)
      if (!readDirId(key)) createExclusive(dirIdPath(key), crypto.randomBytes(8).toString('hex'))
    } catch (e) {
      throw ioError(e, dir)
    }
  }
  function readDirId(key) {
    try {
      return String(io.readFileSync(dirIdPath(key), 'utf8')).trim() || null
    } catch {
      return null
    }
  }

  // Tombstones (B2): a revoked lease id. Written under the reclaim mutex, before holder.json is unlinked.
  function writeTombstone(key, leaseId, info = {}) {
    if (!leaseId) return
    try {
      io.mkdirSync(tombDir(key), { recursive: true, mode: 0o700 })
      io.writeFileSync(
        path.join(tombDir(key), leaseId),
        JSON.stringify({ at: new Date(now()).toISOString(), ...info }),
        { mode: 0o600 },
      )
      for (const n of io.readdirSync(tombDir(key))) {
        // old tombstones are useless: their holder is long gone
        try {
          if (now() - io.statSync(path.join(tombDir(key), n)).mtimeMs > TOMBSTONE_TTL_MS)
            io.unlinkSync(path.join(tombDir(key), n))
        } catch {
          /* gone */
        }
      }
    } catch (e) {
      throw ioError(e, tombDir(key))
    }
  }
  function isTombstoned(key, leaseId) {
    try {
      io.statSync(path.join(tombDir(key), leaseId))
      return true
    } catch {
      return false
    }
  }

  // Write content to a private tmp file next to `target` and return its path.
  function writeTmp(target, content) {
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    const fd = io.openSync(tmp, 'wx', 0o600)
    try {
      io.writeSync(fd, content)
      try {
        io.fsyncSync(fd)
      } catch {
        /* best-effort */
      }
    } finally {
      io.closeSync(fd)
    }
    return tmp
  }
  // Create-if-absent: link(tmp, target) fails atomically with EEXIST and publishes a complete file.
  // Falls back to open(wx) + write + fsync where hard links are unsupported (exFAT …).
  function createExclusive(target, content) {
    const tmp = writeTmp(target, content)
    try {
      io.linkSync(tmp, target)
      return true
    } catch (e) {
      if (e.code === 'EEXIST') return false
      if (['EPERM', 'ENOTSUP', 'ENOSYS', 'EOPNOTSUPP', 'EXDEV'].includes(e.code)) {
        let fd
        try {
          fd = io.openSync(target, 'wx', 0o600)
        } catch (e2) {
          if (e2.code === 'EEXIST') return false
          throw e2
        }
        try {
          io.writeSync(fd, content)
          try {
            io.fsyncSync(fd)
          } catch {
            /* best-effort */
          }
        } finally {
          io.closeSync(fd)
        }
        return true
      }
      throw e
    } finally {
      try {
        io.unlinkSync(tmp)
      } catch {
        /* gone */
      }
    }
  }
  // Replace in place (heartbeat, childPids): tmp + rename.
  function replaceFile(target, content) {
    const tmp = writeTmp(target, content)
    try {
      io.renameSync(tmp, target)
    } catch (e) {
      try {
        io.unlinkSync(tmp)
      } catch {
        /* gone */
      }
      throw e
    }
  }

  // Read holder.json → { lease } | { corrupt: true, ageMs } | null (free).
  /** @param {string} key @returns {import('../../types/lease').HolderRead} */
  function readHolder(key) {
    let text, st
    try {
      st = io.statSync(holderPath(key))
      text = io.readFileSync(holderPath(key), 'utf8')
    } catch (e) {
      if (e.code === 'ENOENT') return null
      throw ioError(e, holderPath(key))
    }
    try {
      const lease = JSON.parse(text)
      if (!lease || typeof lease !== 'object' || !lease.leaseId) throw new Error('bad lease')
      return { lease, mtimeMs: st.mtimeMs }
    } catch {
      return { corrupt: true, ageMs: now() - st.mtimeMs, mtimeMs: st.mtimeMs }
    }
  }

  // ---- release request -------------------------------------------------------------------------
  // `device ask-release` leaves a note on the key for the current holder: <dir>/<key>/release-request.json, bound to
  // the holder's leaseId (a request for an earlier holder is ignored). It never releases anything by itself.
  const requestPath = (key) => path.join(keyDir(key), 'release-request.json')
  function writeReleaseRequest(key, leaseId, info = {}) {
    ensureKeyDir(key)
    const rec = { leaseId, at: new Date(now()).toISOString(), by: info.by || null, purpose: info.purpose || null }
    replaceFile(requestPath(key), JSON.stringify(rec) + '\n')
    return rec
  }
  // The pending request for `leaseId` (the current holder), or null.
  function readReleaseRequest(key, leaseId) {
    try {
      const r = JSON.parse(io.readFileSync(requestPath(key), 'utf8'))
      return r && r.leaseId && r.leaseId === leaseId ? r : null
    } catch {
      return null
    }
  }

  // ---- events ---------------------------------------------------------------------------------
  // Rotation writes the new log under a private `*.rotating` name and renames it into place, so the live name is
  // never written half-way: an interruption leaves the old log (or events.log.1) readable plus, at worst, a stale
  // `.rotating` file that the first logEvent on that key in a later process sweeps. Only files carrying the suffix
  // that are older than the grace are removed (a younger one may belong to a rotation in progress elsewhere).
  const ROTATING_SUFFIX = '.rotating'
  const ROTATING_STALE_MS = 60 * 1000
  const sweptKeys = new Set()
  function sweepRotating(key) {
    if (sweptKeys.has(key)) return
    sweptKeys.add(key)
    const d = keyDir(key)
    let names = []
    try {
      names = io.readdirSync(d)
    } catch {
      return
    }
    for (const n of names) {
      if (!n.startsWith('events.log.') || !n.endsWith(ROTATING_SUFFIX)) continue
      try {
        if (now() - io.statSync(path.join(d, n)).mtimeMs >= ROTATING_STALE_MS) io.unlinkSync(path.join(d, n))
      } catch {
        /* gone or busy */
      }
    }
  }
  function logEvent(key, ev) {
    try {
      io.mkdirSync(keyDir(key), { recursive: true, mode: 0o700 })
      sweepRotating(key)
      const p = eventsPath(key)
      const line = JSON.stringify({ t: new Date(now()).toISOString(), key, ...ev }) + '\n'
      let rotate = false
      try {
        rotate = io.statSync(p).size > EVENTS_MAX_BYTES
      } catch {
        /* none yet */
      }
      if (!rotate) {
        io.appendFileSync(p, line, { mode: 0o600 })
        return
      }
      const tmp = `${p}.${process.pid}.${crypto.randomBytes(4).toString('hex')}${ROTATING_SUFFIX}`
      try {
        io.writeFileSync(tmp, line, { mode: 0o600 })
        io.renameSync(p, p + '.1') // the old log stays readable until this succeeds
        io.renameSync(tmp, p)
      } catch (e) {
        // A failed step: drop the temp file only if the old log is still in place; otherwise keep it for the sweep.
        try {
          if (io.existsSync(p)) io.unlinkSync(tmp)
        } catch {
          /* gone */
        }
        throw e
      }
    } catch {
      /* the audit log is best-effort */
    }
  }
  /** @param {{ key?: string, tail?: number }} [o] @returns {import('../../types/lease').LeaseEvent[]} */
  function readEvents({ key, tail } = {}) {
    const keys = key ? [key] : listKeys()
    /** @type {any[]} */
    let all = []
    for (const k of keys) {
      for (const f of [eventsPath(k) + '.1', eventsPath(k)]) {
        let text = ''
        try {
          text = io.readFileSync(f, 'utf8')
        } catch {
          continue
        }
        for (const line of text.split('\n')) {
          if (!line.trim()) continue
          try {
            all.push(JSON.parse(line))
          } catch {
            /* skip a torn line */
          }
        }
      }
    }
    // One key's log is already in append order; merge several keys by time (stable).
    if (keys.length > 1) all.sort((a, b) => String(a.t).localeCompare(String(b.t)))
    if (tail) all = all.slice(-tail)
    return all
  }

  // ---- staleness (D8) -------------------------------------------------------------------------
  // Returns null when the lease is live, else the reason it may be reclaimed.
  function staleReason(rec) {
    if (!rec) return null
    if (rec.corrupt) return rec.ageMs > CORRUPT_GRACE_MS ? 'corrupt' : null
    const l = rec.lease
    const t = now()
    if (l.deadline && t > Date.parse(l.deadline)) return 'deadline'
    if (l.mode === 'session') {
      if (l.expiresAt && t > Date.parse(l.expiresAt)) return 'idle'
      return null
    }
    const h = l.holder || {}
    // A lease from another machine: PIDs mean nothing here, so it is alive until its deadline.
    if (isForeign(h)) return null
    const children = Array.isArray(h.childPids) ? h.childPids : []
    const childAlive = children.some((c) => alive(c))
    let holderDead = !alive(h.pid)
    if (!holderDead && h.pidStart) {
      let cur = startOf(h.pid)
      // A mismatch from the 2 s cache may be stale: re-read live before declaring reuse.
      if (cur && cur !== h.pidStart) cur = startOf(h.pid, { fresh: true })
      if (cur && cur !== h.pidStart) holderDead = true // PID reuse
    }
    if (holderDead && !childAlive) return h.pidStart && alive(h.pid) ? 'pid-reuse' : 'dead'
    return null
  }

  // ---- reclaim mutex (D9) ---------------------------------------------------------------------
  // The mutex directory holds an `owner` file (random id, pid, time). Release and stale takeover act on a
  // directory only after renaming it to a unique name and reading that token, so one process never deletes
  // another's mutex.
  const mutexTokens = new Map() // key -> the id this store wrote into the mutex it holds
  const ownerFile = (dirPath) => path.join(dirPath, 'owner')
  function readOwnerId(dirPath) {
    try {
      return JSON.parse(io.readFileSync(ownerFile(dirPath), 'utf8')).id || null
    } catch {
      return null
    }
  }
  function removeMutexDir(dirPath) {
    try {
      io.unlinkSync(ownerFile(dirPath))
    } catch {
      /* none, or gone */
    }
    try {
      io.rmdirSync(dirPath)
    } catch {
      /* someone else */
    }
  }
  function tryMutex(key) {
    const m = mutexPath(key)
    const claim = () => {
      io.mkdirSync(m)
      const id = crypto.randomBytes(8).toString('hex')
      try {
        io.writeFileSync(ownerFile(m), JSON.stringify({ id, pid: process.pid, at: now() }))
      } catch (e) {
        try {
          io.rmdirSync(m)
        } catch {
          /* gone */
        }
        throw ioError(e, m)
      }
      mutexTokens.set(key, id)
    }
    try {
      claim()
      return true
    } catch (e) {
      if (e.code !== 'EEXIST') throw ioError(e, m)
    }
    // An orphaned mutex (older than 30 s) is taken over: note its token, rename it to a unique name, and
    // delete it only if the token and age are still what we saw; otherwise put it back and leave it.
    try {
      const st = io.statSync(m)
      if (now() - st.mtimeMs > RECLAIM_LOCK_STALE_MS) {
        const seen = readOwnerId(m)
        const moved = `${m}.stale.${crypto.randomBytes(4).toString('hex')}`
        io.renameSync(m, moved)
        let same = false
        try {
          same = readOwnerId(moved) === seen && now() - io.statSync(moved).mtimeMs > RECLAIM_LOCK_STALE_MS
        } catch {
          /* gone */
        }
        if (!same) {
          try {
            io.renameSync(moved, m)
          } catch {
            /* a new owner took m; the moved dir is theirs, leave it */
          }
          return false
        }
        removeMutexDir(moved)
        claim()
        return true
      }
    } catch {
      /* lost the race */
    }
    return false
  }
  // Release only our own mutex: rename it away, verify the token, then delete; a foreign token is put back.
  function releaseMutex(key) {
    const mine = mutexTokens.get(key)
    mutexTokens.delete(key)
    if (!mine) return
    const m = mutexPath(key)
    if (readOwnerId(m) !== mine) return
    const moved = `${m}.rel.${crypto.randomBytes(4).toString('hex')}`
    try {
      io.renameSync(m, moved)
    } catch {
      return
    }
    if (readOwnerId(moved) === mine) {
      removeMutexDir(moved)
      return
    }
    try {
      io.renameSync(moved, m)
    } catch {
      /* a new owner took m; leave the moved dir */
    }
  }
  // Hold the mutex for fn (sync); retries briefly. Returns fn's result, or `fallback` if never acquired.
  /** @param {string} key @param {() => any} fn @param {{ tries?: number, delayMs?: number, fallback?: any }} [o] */
  function withMutexSync(key, fn, { tries = 50, delayMs = 20, fallback } = {}) {
    for (let i = 0; i < tries; i++) {
      if (tryMutex(key)) {
        try {
          return fn()
        } finally {
          releaseMutex(key)
        }
      }
      sleepSync(delayMs)
    }
    return typeof fallback === 'function' ? fallback() : fallback
  }

  // Reclaim a stale lease: under the mutex, re-read, and unlink only if it is the same lease and still stale.
  function reclaimIfStale(key, observed, by) {
    if (!tryMutex(key)) return false
    try {
      const rec = readHolder(key)
      if (!rec) return true // already free
      const sameLease =
        observed && observed.lease && rec.lease
          ? rec.lease.leaseId === observed.lease.leaseId
          : !!(observed && observed.corrupt && rec.corrupt && rec.mtimeMs === observed.mtimeMs)
      const reason = staleReason(rec)
      if (!sameLease || !reason) return false
      writeTombstone(key, (rec.lease || {}).leaseId, { by: by || null, reason })
      io.unlinkSync(holderPath(key))
      /** @type {Partial<import('../../types/lease').LeaseRecord>} */
      const l = rec.lease || {}
      logEvent(key, {
        ev: 'reclaimed',
        leaseId: l.leaseId || null,
        agent: (l.holder || {}).agent || null,
        purpose: (l.holder || {}).purpose || null,
        verb: (l.holder || {}).verb,
        reason,
        by: by || null,
        heldMs: l.acquiredAt ? now() - Date.parse(l.acquiredAt) : undefined,
      })
      return true
    } catch (e) {
      throw ioError(e, holderPath(key))
    } finally {
      releaseMutex(key)
    }
  }

  // ---- queue (D5) -----------------------------------------------------------------------------
  function ticketName(queuedAtMs, leaseId) {
    return `${String(queuedAtMs).padStart(15, '0')}-${leaseId}.json`
  }
  function readTickets(key) {
    let names = []
    try {
      names = io
        .readdirSync(queueDir(key))
        .filter((n) => n.endsWith('.json'))
        .sort()
    } catch (e) {
      if (e.code === 'ENOENT') return []
      throw ioError(e, queueDir(key))
    }
    const out = []
    for (const name of names) {
      const p = path.join(queueDir(key), name)
      try {
        const st = io.statSync(p)
        const t = JSON.parse(io.readFileSync(p, 'utf8'))
        out.push({ ...t, file: name, path: p, mtimeMs: st.mtimeMs })
      } catch {
        /* vanished or torn: skipped this round */
      }
    }
    return out
  }
  // A ticket is dead when its waitUntil has passed, or its PID is dead (or reused) and it has not been
  // touched for the grace period (TICKET_GRACE_MS).
  function ticketDead(t, graceMs) {
    return ticketState(t, { graceMs, now: now(), hostname, machineId: readMachineId(), alive, startOf }) === 'dead'
  }
  // Ticket adoption: a ticket whose waiter died (PID gone or reused, same host) and that is still inside the
  // grace is taken over by a new waiter with the same agent and purpose, keeping its place (name prefix and
  // queuedAt). The rename claims it atomically, so two adopters cannot share one. Returns the path or null.
  function adoptTicket(key, ticket, graceMs = TICKET_GRACE_MS) {
    const n = now()
    const all = readTickets(key)
    primeStarts(all.filter((t) => t.pidStart && !isForeign(t)).map((t) => t.pid))
    for (const t of all) {
      if (t.agent !== ticket.agent || t.purpose !== ticket.purpose || t.leaseId === ticket.leaseId) continue
      if (isForeign(t)) continue
      if (t.waitUntil && n > Date.parse(t.waitUntil)) continue
      if (!ticketDead(t, -1) || n - t.mtimeMs > graceMs) continue // owner alive, or past the grace
      const target = path.join(queueDir(key), t.file.replace(/-[^-]*\.json$/, `-${ticket.leaseId}.json`))
      try {
        io.renameSync(t.path, target)
      } catch {
        continue
      } // lost the race: try the next one
      try {
        replaceFile(target, JSON.stringify({ ...ticket, queuedAt: t.queuedAt || ticket.queuedAt }))
      } catch (e) {
        throw ioError(e, target)
      }
      return target
    }
    return null
  }
  function liveTickets(key, graceMs = TICKET_GRACE_MS) {
    const live = []
    const all = readTickets(key)
    primeStarts(all.filter((t) => t.pidStart && !isForeign(t)).map((t) => t.pid))
    for (const t of all) {
      if (ticketDead(t, graceMs)) {
        try {
          io.unlinkSync(t.path)
        } catch {
          /* gone */
        }
        continue
      }
      live.push(t)
    }
    return live
  }

  function listKeys() {
    try {
      return io
        .readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
    } catch {
      return []
    }
  }

  function computeEta(holder, queue, events) {
    return computeEtaAt(holder, queue, events, now())
  }

  function statusOf(key) {
    const rec = readHolder(key)
    const queue = readTickets(key).map(({ path: _p, mtimeMs: _m, ...t }) => t)
    const holder = rec && rec.lease ? rec.lease : null
    const reason = staleReason(rec)
    /** @type {number | null} */
    let etaMs = null
    let overdueMs
    try {
      const eta = computeEta(holder, queue, readEvents({ key }))
      etaMs = eta.etaMs
      overdueMs = eta.overdueMs
      queue.forEach((t, i) => {
        t.etaMs = eta.perTicket[i]
        t.etaNote = etaNote(t.etaMs, overdueMs)
      })
    } catch {
      /* the ETA is display only */
    }
    const releaseRequest = holder ? readReleaseRequest(key, holder.leaseId) : null
    return {
      key,
      holder,
      ...(releaseRequest ? { releaseRequest } : {}),
      corrupt: !!(rec && rec.corrupt),
      queue,
      stale: !!reason,
      staleReason: reason,
      etaMs,
      etaNote: etaNote(etaMs, overdueMs),
      ...(overdueMs !== undefined ? { overdueMs } : {}),
    }
  }
  /** @param {{ key?: string }} [o] */
  function status({ key } = {}) {
    return (key ? [key] : listKeys()).map(statusOf)
  }

  // Find the key a token currently holds (null if none).
  // A device lane that knows the device identity holds two keys (identity first, then address) under ONE
  // leaseId, so a token can hold several keys; findTokenKeys lists them all, findToken returns the first.
  function findTokenKeys(token) {
    const out = []
    for (const k of listKeys()) {
      const rec = readHolder(k)
      if (rec && rec.lease && rec.lease.leaseId === token) out.push(k)
    }
    return out
  }
  function findToken(token) {
    return findTokenKeys(token)[0] || null
  }

  return {
    dir,
    env,
    io,
    now,
    hostname,
    readMachineId,
    ensureMachineId,
    isForeign,
    sleep,
    random,
    alive,
    startOf,
    adoptTicket,
    keyDir,
    holderPath,
    queueDir,
    mutexPath,
    eventsPath,
    tombDir,
    ensureKeyDir,
    readDirId,
    writeTombstone,
    isTombstoned,
    createExclusive,
    replaceFile,
    readHolder,
    writeReleaseRequest,
    readReleaseRequest,
    writeTmp,
    logEvent,
    readEvents,
    staleReason,
    tryMutex,
    releaseMutex,
    withMutexSync,
    reclaimIfStale,
    ticketName,
    readTickets,
    liveTickets,
    listKeys,
    status,
    statusOf,
    findToken,
    findTokenKeys,
    ioError,
  }
}

module.exports = { createStore, ticketState, foreignRecord }
