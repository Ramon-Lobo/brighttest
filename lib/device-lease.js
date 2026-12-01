// @ts-check
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const dns = require('dns')
const { spawnSync } = require('child_process')

// Cross-process device lease: one holder per Roku at a time, FIFO waiters, crash-safe. Lock files in a
// per-user dir (default ~/.brighttest/leases, override BRIGHTTEST_LEASE_DIR); Node core only.
//
//   <dir>/<key>/holder.json    present while held (created with link(), so readers never see a partial file)
//   <dir>/<key>/queue/*.json   FIFO tickets (<15-digit ms>-<leaseId>.json); only the head may acquire
//   <dir>/<key>/reclaim.lock/  mkdir mutex: every delete of holder.json happens under it
//   <dir>/<key>/events.log     JSONL audit (rotated at 1 MB to events.log.1)
//   <dir>/<key>/tombstones/<leaseId>  written under the mutex by every reclaim and force-unlock: the victim
//                              holder sees it and goes LOST instead of re-creating holder.json
//   <dir>/<key>/dir.id         random id of this lease directory: a holder re-asserts a missing holder.json
//                              only when the id changed (the directory itself was deleted)
//
// Liveness is the holder PID (plus start time, plus registered child process groups), bounded by a hard
// deadline. The heartbeat detects a lost lease (and re-creates holder.json only after the whole lease
// directory was deleted); it is not a liveness test (laptop sleep would make every healthy holder look dead).

//
// This file is the public facade; the code lives in lib/lease/:
//   core.js      constants, LeaseError, durations, redaction, keys, process facts
//   store.js     persisted state (holder, queue, tombstones, events) and the reclaim mutex
//   format.js    ETA estimate, holder/queue snapshot, waiting line
//   registry.js  process-wide held leases and waiting tickets, signal handlers
//   lease.js     held, re-entrant and paired lease objects
//   session.js   session lease object, renew / unlock / token checks
//   acquire.js   key choice, queueing and the head-of-queue attempt
//   pool.js      pool picks

const core = require('./lease/core')
const {
  LeaseError,
  LEASE_EXIT,
  DEFAULTS,
  checkMaxHold,
  parseDuration,
  redactText,
  defaultAgent,
  killChildren,
  killGroup,
} = core
const { createStore, ticketState } = require('./lease/store')
const { computeEtaAt, etaNote, verbOf, formatWaitLine, describeInteractive, isInteractive } = require('./lease/format')
const { renew, unlock, tokenValid } = require('./lease/session')
const { acquire } = require('./lease/acquire')
const { acquirePool, poolKeys, poolGateKey } = require('./lease/pool')

// ---- convenience ------------------------------------------------------------------------------
async function withLease(opts, fn) {
  const lease = await acquire(opts)
  try {
    return await fn(lease)
  } finally {
    lease.release()
  }
}

// Human override (`device unlock --force`): remove any lease on a key, audited. Refuses a live lease
// without a reason. `kill` terminates the holder process and its child groups first (same machine only).
function forceRelease(opts = {}) {
  const store = opts.store || createStore(opts)
  const key = opts.key
  let result = { released: false, victim: null }
  // A key directory that does not exist is not held (no mutex, no error).
  try {
    store.io.statSync(store.keyDir(key))
  } catch (e) {
    if (e && e.code === 'ENOENT') return result /* EACCES etc.: the normal path reports it */
  }
  const work = () => {
    const rec = store.readHolder(key)
    if (!rec) return
    const stale = store.staleReason(rec)
    if (!stale && !opts.reason) {
      throw new LeaseError('USAGE', `[brighttest lease] ${key} is held by a live process; --force needs --reason "…"`, {
        key,
      })
    }
    const l = rec.lease || {}
    const h = l.holder || {}
    const notes = []
    if (opts.kill && !store.isForeign(h)) {
      const sig = opts.killGroup || killGroup
      const killKids = opts.killChildren || killChildren
      // Signal a PID only when its start time still matches the one recorded with the lease; a reused PID
      // belongs to someone else and is never signalled.
      const verified = (pid, recorded) => {
        if (!recorded) return false // nothing to compare against
        const cur = store.startOf(pid, { fresh: true })
        return !!cur && cur === recorded
      }
      const holderOk = !!h.pid && h.pid !== process.pid && verified(h.pid, h.pidStart)
      if (h.pid && h.pid !== process.pid && !holderOk)
        notes.push(`holder pid ${h.pid} not signalled: its start time does not match the record`)
      const starts = h.childStarts || {}
      const kids = (h.childPids || []).filter((c) => {
        const ok = starts[c] ? verified(c, starts[c]) : holderOk
        if (!ok) notes.push(`child pid ${c} not signalled: its start time does not match the record`)
        return ok
      })
      if (holderOk) sig(h.pid, 'SIGTERM')
      killKids(kids, 2000)
      if (holderOk && store.alive(h.pid) && verified(h.pid, h.pidStart)) sig(h.pid, 'SIGKILL')
    }
    store.writeTombstone(key, l.leaseId, { by: redactText(opts.by || defaultAgent(store.env)), reason: 'forced' })
    try {
      store.io.unlinkSync(store.holderPath(key))
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    } // killed holder may have released
    result = { released: true, victim: l.leaseId || null, stale: stale || null, ...(notes.length ? { notes } : {}) }
    store.logEvent(key, {
      ev: 'forced',
      leaseId: l.leaseId || null,
      agent: h.agent || null,
      purpose: h.purpose || null,
      verb: h.verb,
      by: redactText(opts.by || defaultAgent(store.env)),
      reason: redactText(opts.reason || `stale (${stale})`, opts.secrets || []),
      killed: !!opts.kill,
    })
  }
  const got = store.withMutexSync(
    key,
    () => {
      work()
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
  return result
}

// Effective lease settings in ms: flag > env (BRIGHTTEST_LEASE_WAIT) > brighttest.json deviceLease > defaults.
/** @param {{ cfg?: any, env?: NodeJS.ProcessEnv, flags?: Record<string, any> }} [o] */
function resolveSettings({ cfg, env = process.env, flags = {} } = {}) {
  const c = { ...DEFAULTS, ...((cfg && cfg.deviceLease) || {}) }
  const pick = (flag, envVal, cfgVal) =>
    parseDuration(flag != null ? flag : envVal != null && envVal !== '' ? envVal : cfgVal)
  return {
    enabled: c.enabled !== false,
    waitMs: pick(flags.wait, env.BRIGHTTEST_LEASE_WAIT, c.wait),
    maxHoldMs: checkMaxHold(pick(flags.max, null, c.maxHold)),
    idleMs: pick(flags.idle, null, c.sessionIdle),
    sessionMaxMs: checkMaxHold(pick(flags.max, null, c.sessionMax)),
    expectMs: flags.expect != null ? parseDuration(flags.expect) : null,
    hygiene: flags.noHygiene ? 'none' : c.hygiene || 'home',
    studioIdleMs: parseDuration(c.studioIdle),
    studioYieldMs: parseDuration(c.studioYield),
  }
}

function status(opts = {}) {
  const store = opts.store || createStore(opts)
  return store.status({ key: opts.key })
}

function readEvents(opts = {}) {
  const store = opts.store || createStore(opts)
  return store.readEvents({ key: opts.key, tail: opts.tail })
}

module.exports = {
  SCHEMA: core.SCHEMA,
  DEFAULTS,
  TICKET_GRACE_MS: core.TICKET_GRACE_MS,
  LeaseError,
  exitCodeFor: core.exitCodeFor,
  LEASE_EXIT,
  parseDuration,
  formatDuration: core.formatDuration,
  redactArgv: core.redactArgv,
  redactText,
  stripHostPasswords: core.stripHostPasswords,
  hashSerial: core.hashSerial,
  keyFromAddress: core.keyFromAddress,
  keyFromIdentity: core.keyFromIdentity,
  normalizeKey: core.normalizeKey,
  isAlive: core.isAlive,
  pidStart: core.pidStart,
  primePidStarts: core.primePidStarts,
  clearPidStartCache: core.clearPidStartCache,
  gitIdentity: core.gitIdentity,
  defaultDir: core.defaultDir,
  ticketState,
  computeEta: computeEtaAt,
  etaNote,
  verbOf,
  createStore,
  acquire,
  acquirePool,
  poolKeys,
  poolGateKey,
  withLease,
  renew,
  unlock,
  tokenValid,
  status,
  readEvents,
  forceRelease,
  resolveSettings,
  formatWaitLine,
  describeInteractive,
  isInteractive,
  newLeaseId: core.newLeaseId,
  killChildren,
  killGroup,
}
