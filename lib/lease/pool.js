// @ts-check
'use strict'
const crypto = require('crypto')
const core = require('./core')
const {
  LeaseError,
  DEFAULTS,
  POLL_MS,
  WAIT_LINE_MS,
  TICKET_GRACE_MS,
  parseDuration,
  formatDuration,
  normalizeKey,
  gitIdentity,
  defaultDir,
} = core
const { createStore } = require('./store')
const { snapshot } = require('./format')
const { acquire, acquireOne } = require('./acquire')

// ---- pool ---------------------------------------------------------------------------------------
// A pool is a list of hosts that are interchangeable. `acquirePool` takes the first free one. FIFO across the
// pool: waiters first queue on one pool gate (a lease on key `pool-<hash of the member keys>`, so the existing
// per-key FIFO queue orders them); only the gate holder scans the members, so the oldest waiter gets the next
// device that frees. The gate is held only while choosing (never while using the device) and is released as
// soon as a member is leased. Options: hosts (array, required), port, plus every `acquire` option; waitMs
// covers the gate wait and the scan together. Returns the member lease with `poolHost` set to the chosen host.
// The member keys of a pool, in list order, and the key of its FIFO gate (`pool-<hash of the sorted member keys>`).
// Shared by acquirePool and Studio (which must see the gate queue to yield to a pool waiter).
/** @param {string[]} hosts @param {{ port?: any, lookup?: any }} [o] */
async function poolKeys(hosts, { port, lookup } = {}) {
  const keys = []
  for (const h of hosts) keys.push(await normalizeKey(h, { port, lookup }))
  return keys
}
function poolGateKey(keys) {
  return (
    'pool-' +
    crypto
      .createHash('sha256')
      .update([...keys].sort().join('\n'))
      .digest('hex')
      .slice(0, 12)
  )
}

async function acquirePool(opts = {}) {
  const hosts = Array.isArray(opts.hosts) ? opts.hosts.filter(Boolean) : []
  if (!hosts.length)
    throw new LeaseError('USAGE', '[brighttest lease] device pool is empty: set deviceLease.pool in brighttest.json')
  const store = opts.store || createStore(opts)
  const env = opts.env || process.env
  const keys = await poolKeys(hosts, { port: opts.port, lookup: opts.lookup })
  const gateKey = poolGateKey(keys)
  const waitMs = opts.waitMs != null ? opts.waitMs : parseDuration(DEFAULTS.wait)
  const t0 = store.now()
  const pollMs = opts.pollMs != null ? opts.pollMs : POLL_MS
  // Identity and pid start are computed once (git / ps spawn): not again per poll while the gate is held.
  const pid = opts.pid || process.pid
  const identity = opts.identity || gitIdentity(opts.cwd || process.cwd())
  const pidStartValue = opts.pidStartValue !== undefined ? opts.pidStartValue : store.startOf(pid)
  const common = { ...opts, hosts: undefined, store, pid, identity, pidStartValue }
  // A token (BRIGHTTEST_LEASE) holding one member: re-use it, no gate. A token that holds nothing: LEASE_LOST.
  const token = opts.token !== undefined ? opts.token : env.BRIGHTTEST_LEASE
  if (token) {
    for (let i = 0; i < hosts.length; i++) {
      /** @type {import('../../types/lease').HolderRead} */
      let rec = null
      try {
        rec = store.readHolder(keys[i])
      } catch {
        /* acquire reports it */
      }
      if (rec && rec.lease && rec.lease.leaseId === token) {
        const l = await acquireOne({ ...common, host: hosts[i], key: keys[i] })
        l.poolHost = hosts[i]
        return l
      }
    }
    if (!store.findToken(token)) {
      throw new LeaseError(
        'LEASE_LOST',
        `[brighttest lease] lease ${token.slice(0, 8)}… (BRIGHTTEST_LEASE) is no longer held; refusing to run unlocked`,
        { key: gateKey },
      )
    }
  }
  const graceMs = opts.ticketGraceMs != null ? opts.ticketGraceMs : TICKET_GRACE_MS
  const memberIdentityKey = (host) => {
    if (opts.identityKeyFor) {
      try {
        return opts.identityKeyFor(host) || null
      } catch {
        return null
      }
    }
    try {
      return require('../device-identity').recalledKey(opts.dir || defaultDir(env), host, opts.port) || null
    } catch {
      return null
    }
  }
  // One pass over the members in list order: the first free one is leased (createExclusive is atomic per member).
  // Returns { lease } or { busy } (the last BUSY error, for its snapshot).
  const tryMembers = async () => {
    /** @type {any} */
    let busy = null
    for (let i = 0; i < hosts.length; i++) {
      try {
        // A member whose identity key is remembered is taken on both keys (identity first), so a pool pick queues
        // with every other taker of that device; no network in the scan (remembered keys only).
        const idKey = memberIdentityKey(hosts[i])
        const l = await acquire({
          ...common,
          host: hosts[i],
          ...(idKey ? { identityKey: idKey } : { key: keys[i] }),
          waitMs: 0,
          quietBusy: true,
          token: null,
        })
        l.poolHost = hosts[i]
        return { lease: l }
      } catch (e) {
        if (!(e instanceof LeaseError) || e.code !== 'BUSY') throw e
        busy = e
      }
    }
    return { busy }
  }
  // --wait 0 never waits on the gate (its hand-off is a poll away): it scans the members at once and is BUSY only when
  // every member is busy, or when other waiters are queued on the pool (no barging past them).
  if (waitMs === 0) {
    if (store.liveTickets(gateKey, graceMs).length > 0) {
      throw new LeaseError(
        'BUSY',
        '[brighttest lease] the device pool is busy (--wait 0): other runs are waiting for a device',
        { key: gateKey, snapshot: { ...snapshot(store, gateKey, null), pool: true } },
      )
    }
    const r = await tryMembers()
    if (r.lease) return r.lease
    throw r.busy
  }
  const gate = await acquire({
    ...common,
    host: gateKey,
    key: gateKey,
    token: null,
    foregroundCheck: false,
    mode: 'command',
    exitOnLost: false,
    quietBusy: false,
    purpose: `pool pick (${hosts.length} devices)`,
    waitMs,
    maxHoldMs: waitMs + 120000,
    onWait: opts.onWait ? (snap) => opts.onWait({ ...snap, pool: true }) : undefined,
  })
  try {
    const deadline = t0 + waitMs
    /** @type {any} */
    let lastBusy = null
    let lastLine = -Infinity
    for (;;) {
      const r = await tryMembers()
      if (r.lease) return r.lease
      lastBusy = r.busy
      const n = store.now()
      if (n >= deadline) {
        throw new LeaseError(
          'TIMEOUT',
          `[brighttest lease] gave up waiting for a free device in the pool after ${formatDuration(n - t0)}`,
          { key: gateKey, snapshot: lastBusy && lastBusy.snapshot },
        )
      }
      if (opts.onWait && lastBusy && n - lastLine >= WAIT_LINE_MS && lastBusy.snapshot) {
        lastLine = n
        try {
          opts.onWait({ ...lastBusy.snapshot, waitUntil: new Date(deadline).toISOString() })
        } catch {
          /* display only */
        }
      }
      if (opts.signal && opts.signal.aborted)
        throw new LeaseError('CANCELLED', '[brighttest lease] cancelled while waiting', { key: gateKey })
      await store.sleep(Math.max(1, Math.min(pollMs, deadline - n)))
    }
  } finally {
    gate.release()
  }
}

module.exports = { poolKeys, poolGateKey, acquirePool }
