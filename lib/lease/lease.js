// @ts-check
'use strict'
const fs = require('fs')
const core = require('./core')
const {
  LeaseError,
  killChildren,
  sleepSync,
  HOLDER_RECHECK_TRIES,
  HOLDER_RECHECK_MS,
  HOLDER_RECHECK_DEADLINE_MS,
  EXPIRE_MARGIN_MS,
  HEARTBEAT_MS,
} = core
const { held, registerHeld, abortProcess } = require('./registry')

const ANNOTATE_KEYS = ['yieldAfterMs', 'idleReleaseMs', 'activityAt', 'busy']
const ANNOTATE_WRITE_MS = 5000

// ---- lease objects ----------------------------------------------------------------------------
// A re-entrant (nested) lease: the outer holder owns the file; release is a no-op.
function reentrantLease(store, key, rec, opts) {
  // When this process holds the lease itself (a pool pick, a nested lane), children are recorded in that lease
  // (childPids, so a lost or expired lease kills them); the wrapper never releases it.
  const owner = [...held].find((h) => !h.reentrant && h.leaseId === rec.leaseId) || null
  return {
    leaseId: rec.leaseId,
    key,
    host: opts.host || key,
    mode: rec.mode,
    reentrant: true,
    record: rec,
    release() {},
    note() {},
    addChild: (pid) => {
      if (owner) owner.addChild(pid)
    },
    killChildren: (graceMs) => (owner ? owner.killChildren(graceMs) : undefined),
    spawn: (cmd, args, spawnOpts = {}) =>
      owner ? owner.spawn(cmd, args, spawnOpts) : require('child_process').spawn(cmd, args, spawnOpts),
    assertHeld() {
      const cur = store.readHolder(key)
      if (!cur || !cur.lease || cur.lease.leaseId !== rec.leaseId) {
        throw new LeaseError('LEASE_LOST', `[brighttest lease] lease on ${key} is no longer held`, { key })
      }
    },
    heartbeat() {},
    lost: false,
  }
}

// A held lease: heartbeat (LOST detection + re-assert), self-expiry before the deadline, release.
function heldLease(store, key, record, opts) {
  let rec = record
  let released = false
  const timers = []
  const lease = {
    leaseId: rec.leaseId,
    key,
    host: opts.host || key,
    mode: rec.mode,
    reentrant: false,
    get record() {
      return rec
    },
    lost: false,
    expired: false,
    onLost: opts.onLost || null,
    onExpire: opts.onExpire || null,
    release: (why, extra) => release(why, extra),
    // An audit note for this lease in events.log (not a state change).
    note: (text) =>
      store.logEvent(key, {
        ev: 'note',
        leaseId: rec.leaseId,
        agent: rec.holder.agent,
        purpose: rec.holder.purpose,
        verb: rec.holder.verb,
        note: String(text),
      }),
    addChild: (pid) => addChild(pid),
    removeChild: (pid) => removeChild(pid),
    annotate: (patch) => annotate(patch),
    assertHeld: () => {
      if (lease.lost) throw new LeaseError('LEASE_LOST', `[brighttest lease] lease on ${key} was lost`, { key })
    },
    heartbeat: () => heartbeat(),
    // Spawn a child in its own process group and register it (childPids) before it can do anything.
    spawn: (cmd, args, spawnOpts = {}) => {
      const { spawn } = require('child_process')
      const child = spawn(cmd, args, { ...spawnOpts, detached: process.platform !== 'win32' })
      if (child.pid) {
        addChild(child.pid)
        child.once('exit', () => removeChild(child.pid))
      }
      return child
    },
    killChildren: (graceMs) => killChildren(rec.holder.childPids, graceMs),
  }
  // Without explicit handlers a lost or expired command lease aborts the process (exit 77).
  if (opts.exitOnLost !== false && !lease.onLost)
    lease.onLost = (reason) => abortProcess(lease, `lease lost (${reason})`)
  if (opts.exitOnLost !== false && !lease.onExpire) {
    lease.onExpire = () => abortProcess(lease, 'lease reached its deadline (--max)')
  }

  let dirId = store.readDirId(key)
  // Write holder.json only while it is still ours. Under the mutex so a concurrent reclaim or force cannot be
  // overwritten; skipped (next beat) when the mutex is busy. Returns true when written.
  function writeOwn() {
    pruneDeadChildren()
    return store.withMutexSync(
      key,
      () => {
        const cur = store.readHolder(key)
        if (!cur || !cur.lease || cur.lease.leaseId !== rec.leaseId || store.isTombstoned(key, rec.leaseId))
          return false
        store.replaceFile(store.holderPath(key), JSON.stringify(rec, null, 2))
        return true
      },
      { tries: 25, fallback: false },
    )
  }
  function markLost(reason) {
    if (lease.lost || released) return
    lease.lost = true
    stopTimers()
    store.logEvent(key, {
      ev: 'lost',
      leaseId: rec.leaseId,
      agent: rec.holder.agent,
      purpose: rec.holder.purpose,
      verb: rec.holder.verb,
      reason,
    })
    released = true
    if (lease.onLost) lease.onLost(reason, lease)
  }
  // Every 15 s, under the mutex: still ours → rewrite heartbeatAt; someone else's, tombstoned (reclaimed or
  // force-unlocked) or holder.json gone with the lease directory intact → LOST. Only when the lease
  // directory itself was deleted (its dir.id changed) is the lease re-asserted with link().
  function heartbeat() {
    if (released) return
    const n = store.now()
    if (n >= Date.parse(rec.deadline) - EXPIRE_MARGIN_MS) return expire()
    /** @type {string | null} */
    let verdict = null // string = LOST reason
    let recheck = false // holder.json missing, directory intact: re-read a few times before LOST
    try {
      store.io.statSync(store.keyDir(key))
    } catch (e) {
      if (e.code === 'ENOENT') {
        try {
          store.ensureKeyDir(key)
        } catch {
          return
        }
      }
    }
    pruneDeadChildren()
    const ran = store.withMutexSync(
      key,
      () => {
        let cur
        try {
          cur = store.readHolder(key)
        } catch {
          return true
        }
        if (cur && cur.lease && cur.lease.leaseId === rec.leaseId && !store.isTombstoned(key, rec.leaseId)) {
          rec = { ...rec, heartbeatAt: new Date(n).toISOString() }
          try {
            store.replaceFile(store.holderPath(key), JSON.stringify(rec, null, 2))
          } catch {
            /* next beat */
          }
          return true
        }
        if (cur && cur.lease) {
          verdict = 'held by another lease'
          return true
        }
        if (store.isTombstoned(key, rec.leaseId)) {
          verdict = 'released by force or reclaim'
          return true
        }
        if (cur) {
          verdict = 'lease file gone'
          return true
        } // corrupt
        // holder.json is missing. Re-assert only if the whole lease directory was deleted.
        const id = store.readDirId(key)
        if (dirId && id && id === dirId) {
          verdict = 'lease file gone'
          recheck = true
          return true
        }
        try {
          store.ensureKeyDir(key)
          rec = { ...rec, heartbeatAt: new Date(n).toISOString() }
          if (store.createExclusive(store.holderPath(key), JSON.stringify(rec, null, 2))) {
            dirId = store.readDirId(key)
            store.logEvent(key, {
              ev: 'renewed',
              leaseId: rec.leaseId,
              agent: rec.holder.agent,
              purpose: rec.holder.purpose,
              verb: rec.holder.verb,
              reason: 'reasserted',
            })
            return true
          }
          const now2 = store.readHolder(key)
          verdict = now2 && now2.lease && now2.lease.leaseId === rec.leaseId ? null : 'held by another lease'
        } catch {
          verdict = 'lease file gone'
        }
        return true
      },
      { tries: 25, fallback: false },
    )
    if (ran && verdict && recheck) verdict = recheckMissing(verdict)
    if (ran && verdict) markLost(verdict)
  }
  // A missing holder.json with an unchanged dir.id may be a transient gap, so re-read it a bounded number of
  // times (HOLDER_RECHECK_TRIES reads, HOLDER_RECHECK_MS apart, outside the mutex) before declaring LOST. Back
  // in place and ours → not lost; another lease or a tombstone → that reason; still missing → the original one.
  function recheckMissing(orig) {
    const sleep = opts.recheckSleep || sleepSync
    const until = Date.now() + HOLDER_RECHECK_DEADLINE_MS
    for (let i = 0; i < HOLDER_RECHECK_TRIES && Date.now() <= until; i++) {
      sleep(HOLDER_RECHECK_MS)
      /** @type {import('../../types/lease').HolderRead} */
      let cur = null
      try {
        cur = store.readHolder(key)
      } catch {
        /* keep looking */
      }
      if (!cur) continue
      if (store.isTombstoned(key, rec.leaseId)) return 'released by force or reclaim'
      if (cur.lease && cur.lease.leaseId === rec.leaseId) return null
      return cur.lease ? 'held by another lease' : orig
    }
    return orig
  }
  function expire() {
    if (released) return
    lease.expired = true
    stopTimers()
    store.logEvent(key, {
      ev: 'lost',
      leaseId: rec.leaseId,
      agent: rec.holder.agent,
      purpose: rec.holder.purpose,
      verb: rec.holder.verb,
      reason: 'deadline',
    })
    if (lease.onExpire) lease.onExpire(lease)
    release('expired')
  }
  // Merge interactive-holder fields into the in-memory record; write at once only if the last annotate write was
  // 5 s or more ago, else the next heartbeat writes it. Never touches the lease id, deadline or expiry.
  let lastAnnotateWrite = 0
  function annotate(patch) {
    if (released || lease.lost || !patch) return false
    const clean = {}
    for (const k of ANNOTATE_KEYS) if (patch[k] !== undefined) clean[k] = patch[k]
    if (patch.kind === 'interactive') clean.kind = 'interactive'
    if (!Object.keys(clean).length) return false
    rec = { ...rec, holder: { ...rec.holder, ...clean } }
    const n = store.now()
    if (n - lastAnnotateWrite < ANNOTATE_WRITE_MS) return false
    lastAnnotateWrite = n
    try {
      return writeOwn()
    } catch {
      return false
    }
  }
  function addChild(pid) {
    if (!pid || released) return
    const childStarts = { ...(rec.holder.childStarts || {}) }
    const st = store.startOf(pid, { fresh: true })
    if (st) childStarts[pid] = st
    rec = {
      ...rec,
      holder: { ...rec.holder, childPids: [...new Set([...(rec.holder.childPids || []), pid])], childStarts },
    }
    try {
      writeOwn()
    } catch {
      /* best-effort: the next heartbeat writes it */
    }
  }
  // A child that exited leaves the record, so its PID cannot be signalled after the OS reuses it.
  function removeChild(pid) {
    if (!pid || released) return
    const list = rec.holder.childPids || []
    if (!list.includes(pid)) return
    const childStarts = { ...(rec.holder.childStarts || {}) }
    delete childStarts[pid]
    rec = { ...rec, holder: { ...rec.holder, childPids: list.filter((c) => c !== pid), childStarts } }
    try {
      writeOwn()
    } catch {
      /* best-effort */
    }
  }
  // Drop children that are no longer alive (children registered without an exit hook); in memory, the
  // write that follows carries it.
  function pruneDeadChildren() {
    const list = rec.holder.childPids || []
    const dead = list.filter((c) => !store.alive(c))
    if (!dead.length) return
    const childStarts = { ...(rec.holder.childStarts || {}) }
    for (const c of dead) delete childStarts[c]
    rec = { ...rec, holder: { ...rec.holder, childPids: list.filter((c) => !dead.includes(c)), childStarts } }
  }
  // Between heartbeats, notice a deleted holder file at once (fs.watch on the key dir, plus a cheap 1 s
  // existence check where watching is unreliable) and re-assert before a waiter can link a new lease.
  /** @type {import('fs').FSWatcher | null} */
  let watcher = null
  function checkPresent() {
    if (released) return
    try {
      store.io.statSync(store.holderPath(key))
    } catch {
      heartbeat()
      watchKeyDir()
    }
  }
  function watchKeyDir() {
    if (released || opts.timers === false || store.io !== fs) return
    try {
      if (watcher) watcher.close()
    } catch {
      /* closed */
    }
    try {
      watcher = fs.watch(store.keyDir(key), { persistent: false }, () => checkPresent())
      watcher.on('error', () => {
        try {
          ;/** @type {import('fs').FSWatcher} */ (watcher).close()
        } catch {
          /* closed */
        }
        watcher = null
      })
    } catch {
      watcher = null
    }
  }
  function stopTimers() {
    while (timers.length) {
      const t = timers.pop()
      clearInterval(t)
      clearTimeout(t)
    }
    if (watcher) {
      try {
        watcher.close()
      } catch {
        /* closed */
      }
      watcher = null
    }
  }
  function release(why, extra) {
    if (released) return false
    released = true
    stopTimers()
    const id = rec.leaseId
    const doUnlink = () => {
      const cur = store.readHolder(key)
      if (cur && cur.lease && cur.lease.leaseId === id) {
        store.io.unlinkSync(store.holderPath(key))
        return true
      }
      return false
    }
    let removed = false
    try {
      removed = store.withMutexSync(key, doUnlink, { fallback: doUnlink })
    } catch {
      /* best-effort */
    }
    if (removed) {
      store.logEvent(key, {
        ev: 'released',
        leaseId: id,
        agent: rec.holder.agent,
        purpose: rec.holder.purpose,
        verb: rec.holder.verb,
        heldMs: store.now() - Date.parse(rec.acquiredAt),
        reason: why || undefined,
        ...(extra && Number.isInteger(extra.exitCode) ? { exitCode: extra.exitCode } : {}),
      })
    }
    if (lease._onRelease) lease._onRelease()
    return removed
  }

  if (opts.timers !== false) {
    const hb = setInterval(heartbeat, opts.heartbeatMs || HEARTBEAT_MS)
    if (hb.unref) hb.unref()
    timers.push(hb)
    const ms = Date.parse(rec.deadline) - EXPIRE_MARGIN_MS - store.now()
    const ex = setTimeout(expire, Math.max(0, ms))
    if (ex.unref) ex.unref()
    timers.push(ex)
    const chk = setInterval(checkPresent, 1000)
    if (chk.unref) chk.unref()
    timers.push(chk)
    watchKeyDir()
  }
  registerHeld(lease)
  return lease
}

// The lease for a device taken on two keys (identity first, then address) under one leaseId: one object that
// releases, heartbeats and tracks children on both. It inherits everything else from the first lease.
function pairLease(first, second, keys) {
  const both = Object.create(first)
  both.keys = keys
  both.secondary = second
  both.release = (why, extra) => {
    let err = null
    try {
      second.release(why, extra)
    } catch (e) {
      err = e
    }
    try {
      first.release(why, extra)
    } catch (e) {
      err = err || e
    }
    if (err) throw err
  }
  both.addChild = (pid) => {
    first.addChild(pid)
    second.addChild(pid)
  }
  both.spawn = (cmd, args, spawnOpts = {}) => {
    const child = first.spawn(cmd, args, spawnOpts)
    if (child && child.pid) second.addChild(child.pid)
    return child
  }
  both.assertHeld = () => {
    first.assertHeld()
    second.assertHeld()
  }
  both.heartbeat = () => {
    first.heartbeat()
    second.heartbeat()
  }
  if (typeof first.renew === 'function')
    both.renew = () => {
      second.renew()
      return first.renew()
    }
  Object.defineProperty(both, 'lost', { get: () => !!(first.lost || second.lost) })
  return both
}

module.exports = { reentrantLease, heldLease, pairLease }
