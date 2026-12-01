// @ts-check
'use strict'
const { LeaseError, parseDuration, DEFAULTS } = require('./core')
const { createStore } = require('./store')

// ---- session leases (device lock | renew | unlock) --------------------------------------------
// A session lease has no owner process: no heartbeat, no timers, no exit handlers. It lives in holder.json
// until its idle TTL (expiresAt, pushed forward by every use of the token) or its hard cap (deadline) passes,
// or `device unlock` releases it. The token is the leaseId.
function sessionView(rec) {
  return {
    leaseId: rec.leaseId,
    mode: rec.mode,
    expiresAt: rec.expiresAt,
    deadline: rec.deadline,
    acquiredAt: rec.acquiredAt,
  }
}

function sessionLease(store, key, record, opts) {
  return {
    leaseId: record.leaseId,
    key,
    host: opts.host || key,
    mode: 'session',
    reentrant: false,
    record,
    lost: false,
    expired: false,
    release: (why) => releaseSession(store, key, record.leaseId, why || 'unlock'),
    renew: () => renewSession(store, key, record.leaseId),
    note: (text) =>
      store.logEvent(key, {
        ev: 'note',
        leaseId: record.leaseId,
        agent: record.holder.agent,
        purpose: record.holder.purpose,
        verb: record.holder.verb,
        note: String(text),
      }),
    addChild() {},
    killChildren() {},
    heartbeat() {},
    spawn: (cmd, args, spawnOpts = {}) => require('child_process').spawn(cmd, args, spawnOpts),
    assertHeld() {
      const cur = store.readHolder(key)
      if (!cur || !cur.lease || cur.lease.leaseId !== record.leaseId) {
        throw new LeaseError('LEASE_LOST', `[brighttest lease] session lease on ${key} is no longer held`, { key })
      }
    },
  }
}

// Under the mutex: still the same session lease and not expired → push expiresAt to now + idle (never past
// the deadline). `log: false` for implicit renewals (a nested call or the hook), which would flood events.log.
// Throws LEASE_LOST (exit 77) when the token holds nothing or has expired, USAGE for a command-mode lease.
function renewSession(store, key, token, { log = true } = {}) {
  let out
  const got = store.withMutexSync(
    key,
    () => {
      const cur = store.readHolder(key)
      if (!cur || !cur.lease || cur.lease.leaseId !== token) {
        throw new LeaseError('LEASE_LOST', `[brighttest lease] lease ${String(token).slice(0, 8)}… is not held`, {
          key,
        })
      }
      const rec = cur.lease
      if (rec.mode !== 'session') {
        throw new LeaseError(
          'USAGE',
          `[brighttest lease] lease ${String(token).slice(0, 8)}… on ${key} is a ${rec.mode} lease; only session leases (device lock) are renewed`,
          { key },
        )
      }
      const why = store.staleReason(cur)
      if (why)
        throw new LeaseError(
          'LEASE_LOST',
          `[brighttest lease] session lease ${String(token).slice(0, 8)}… on ${key} has expired (${why}); lock the device again`,
          { key },
        )
      const n = store.now()
      const idleMs = rec.idleMs || parseDuration(DEFAULTS.sessionIdle)
      const next = {
        ...rec,
        heartbeatAt: new Date(n).toISOString(),
        expiresAt: new Date(Math.min(n + idleMs, Date.parse(rec.deadline))).toISOString(),
      }
      store.replaceFile(store.holderPath(key), JSON.stringify(next, null, 2))
      if (log)
        store.logEvent(key, {
          ev: 'renewed',
          leaseId: rec.leaseId,
          agent: rec.holder.agent,
          purpose: rec.holder.purpose,
          verb: rec.holder.verb,
          reason: 'session',
        })
      out = { key, ...sessionView(next) }
      return true
    },
    { tries: 100, fallback: false },
  )
  if (!got)
    throw new LeaseError(
      'IO',
      `[brighttest lease] could not take the reclaim mutex for ${key} (${store.mutexPath(key)})`,
      { key },
    )
  return out
}

// Release a session lease by token. Returns true when it was removed. A command lease is refused (USAGE).
function releaseSession(store, key, token, why) {
  let removed = false
  const got = store.withMutexSync(
    key,
    () => {
      const cur = store.readHolder(key)
      if (!cur || !cur.lease || cur.lease.leaseId !== token) return true
      const rec = cur.lease
      if (rec.mode !== 'session') {
        throw new LeaseError(
          'USAGE',
          `[brighttest lease] lease ${String(token).slice(0, 8)}… on ${key} is a ${rec.mode} lease; it is released when its command ends. Use --force --reason "…" to override`,
          { key },
        )
      }
      store.io.unlinkSync(store.holderPath(key))
      removed = true
      store.logEvent(key, {
        ev: 'released',
        leaseId: rec.leaseId,
        agent: rec.holder.agent,
        purpose: rec.holder.purpose,
        verb: rec.holder.verb,
        heldMs: store.now() - Date.parse(rec.acquiredAt),
        reason: why || 'unlock',
      })
      return true
    },
    { tries: 100, fallback: false },
  )
  if (!got)
    throw new LeaseError(
      'IO',
      `[brighttest lease] could not take the reclaim mutex for ${key} (${store.mutexPath(key)})`,
      { key },
    )
  return removed
}

// Token-first helpers for the CLI and the hook: find the key the token holds, then renew / release.
function renew(token, opts = {}) {
  const store = opts.store || createStore(opts)
  const keys = token ? store.findTokenKeys(token) : []
  if (!keys.length)
    throw new LeaseError('LEASE_LOST', `[brighttest lease] lease ${String(token || '').slice(0, 8)}… is not held`)
  let out
  for (const key of keys) {
    const r = renewSession(store, key, token, { log: opts.log !== false })
    out = out || r
  }
  return out
}

function unlock(token, opts = {}) {
  const store = opts.store || createStore(opts)
  const keys = token ? store.findTokenKeys(token) : []
  if (!keys.length)
    throw new LeaseError('LEASE_LOST', `[brighttest lease] lease ${String(token || '').slice(0, 8)}… is not held`)
  const key = keys[0]
  const cur = store.readHolder(key)
  if (cur && cur.lease && cur.lease.mode === 'session') {
    const why = store.staleReason(cur)
    if (why)
      throw new LeaseError(
        'LEASE_LOST',
        `[brighttest lease] session lease ${String(token).slice(0, 8)}… on ${key} had already expired (${why}); nothing to unlock`,
        { key },
      )
  }
  for (const k of keys.slice().reverse()) releaseSession(store, k, token, 'unlock')
  return { key }
}

// Is this token a live lease right now? A session past its idle TTL or cap is not. With `renew`, a valid
// session is also kept alive (the hook passes it for every command that carries the token).
function tokenValid(token, opts = {}) {
  const store = opts.store || createStore(opts)
  const keys = token ? store.findTokenKeys(token) : []
  if (!keys.length) return false
  for (const key of keys) {
    const cur = store.readHolder(key)
    if (!cur || !cur.lease || store.staleReason(cur)) return false
    if (opts.renew && cur.lease.mode === 'session') {
      try {
        renewSession(store, key, token, { log: false })
      } catch {
        return false
      }
    }
  }
  return true
}

module.exports = { sessionView, sessionLease, renewSession, releaseSession, renew, unlock, tokenValid }
