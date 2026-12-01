// @ts-check
'use strict'
const { formatDuration, ETA_SAMPLE } = require('./core')
const { sanitize } = require('../tui') // strips control bytes from holder text before it is printed

// Formatting and read-only views: the ETA estimate, the holder/queue snapshot and the waiting line.

// The command verb ("sideload", "run", "e2e", ...) groups past holds for the ETA. Events and holders written
// before the verb field existed (or by a caller that names none) group under "other".
function verbOf(x) {
  const v = x && x.verb
  return typeof v === 'string' && v.trim() ? v.trim() : 'other'
}
function cleanVerb(v) {
  const w = String(v == null ? '' : v)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .slice(0, 24)
  return w || 'other'
}
// Median heldMs of the last ETA_SAMPLE `released` events with the same verb; null with none.
function medianHeldMs(events, verb) {
  const held = events
    .filter((e) => e.ev === 'released' && Number.isFinite(e.heldMs) && verbOf(e) === verb)
    .slice(-ETA_SAMPLE)
    .map((e) => e.heldMs)
    .sort((a, b) => a - b)
  if (!held.length) return null
  const m = held.length >> 1
  return held.length % 2 ? held[m] : Math.round((held[m - 1] + held[m]) / 2)
}
// Honest wording for an unknown ETA (null when the ETA is known). overdueMs: how far the holder is past its
// expected hold. Never a negative or invented estimate.
function etaNote(etaMs, overdueMs) {
  if (etaMs != null) return null
  if (Number.isFinite(overdueMs) && overdueMs > 0)
    return `past expected hold by ${formatDuration(overdueMs)}; ETA unknown`
  return 'ETA unknown (no --expect)'
}
// ETA (estimate only, never gates a lane): the holder's remaining time (its --expect, else the median of
// past holds) plus the expected hold of each ticket ahead. etaMs is the wait until the device is free for
// someone at the back; perTicket[i] is the wait until ticket i's turn. null = unknown. nowMs is the clock.
// An overdue holder (past its expected hold) has no known remaining time: overdueMs says by how much.
function computeEtaAt(holder, queue, events, nowMs) {
  /** @type {number | null} */
  let remaining = null
  let overdueMs
  if (holder && holder.acquiredAt) {
    const elapsed = nowMs - Date.parse(holder.acquiredAt)
    const ih = holder.holder
    const act = isInteractive(ih) && !ih.busy && Number(ih.yieldAfterMs) >= 0 ? Date.parse(ih.activityAt) : NaN
    if (Number.isFinite(act)) {
      // interactive holder (Studio; wins over the synthetic studio expectMs): it yields to waiters yieldAfterMs after its last action, so that is the basis
      remaining = Math.max(0, Number(ih.yieldAfterMs) - (nowMs - act))
    } else {
      const expect = holder.expectMs || medianHeldMs(events, verbOf(holder.holder))
      if (expect) {
        if (elapsed > expect) overdueMs = Math.round(elapsed - expect)
        else remaining = expect - elapsed
      }
    }
  } else if (!holder) remaining = 0
  /** @type {number | null} */
  let acc = remaining
  const perTicket = queue.map((t) => {
    const mine = acc
    const exp = medianHeldMs(events, verbOf(t))
    acc = acc == null || exp == null ? null : acc + exp
    return mine
  })
  return { etaMs: acc, perTicket, ...(overdueMs !== undefined ? { overdueMs } : {}) }
}

// Holder + queue view for the waiting line and errors.
function snapshot(store, key, myLeaseId) {
  const st = store.statusOf(key)
  const position = myLeaseId ? st.queue.findIndex((t) => t.leaseId === myLeaseId) + 1 + (st.holder ? 1 : 0) : null
  const mine = myLeaseId ? st.queue.find((t) => t.leaseId === myLeaseId) : null
  // A holder that is itself queued for another key: name who holds that key (the real blocker).
  /** @type {{ key: string, agent: any, purpose: any } | null} */
  let blocker = null
  const wk = st.holder && st.holder.waitingOn
  if (typeof wk === 'string' && wk !== key) {
    try {
      const b = store.statusOf(wk)
      blocker = {
        key: wk,
        agent: b.holder ? b.holder.holder.agent : null,
        purpose: b.holder ? b.holder.holder.purpose : null,
      }
    } catch {
      blocker = { key: wk, agent: null, purpose: null }
    }
  }
  return {
    ...st,
    ...(blocker ? { blocker } : {}),
    position: position || null,
    ...(mine ? { etaMs: mine.etaMs != null ? mine.etaMs : null, etaNote: mine.etaNote || null } : {}),
  }
}

/** @param {any} o @param {number} nowMs */
function interactiveFields(o, nowMs) {
  const ms = (v) => (Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined)
  const f = {
    kind: 'interactive',
    yieldAfterMs: ms(o.yieldAfterMs),
    idleReleaseMs: ms(o.idleReleaseMs),
    activityAt: new Date(nowMs).toISOString(),
    busy: false,
  }
  return Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined))
}

/** True for a holder record written by an interactive session (Studio). @param {any} h */
function isInteractive(h) {
  return !!h && h.kind === 'interactive'
}

// "interactive: yields to waiters 60s after its last action; last action 12s ago" (null for a command holder).
/** @param {any} h holder.holder @param {number} [nowMs] */
function describeInteractive(h, nowMs = Date.now()) {
  if (!isInteractive(h)) return null
  const parts = ['interactive']
  const y = Number(h.yieldAfterMs)
  parts.push(
    Number.isFinite(y) && y >= 0
      ? `yields to waiters ${Math.round(y / 1000)}s after its last action`
      : 'yields to waiters after its last action',
  )
  const at = Date.parse(h.activityAt)
  const text =
    parts.join(': ') + (Number.isFinite(at) ? `; last action ${formatDuration(Math.max(0, nowMs - at))} ago` : '')
  return h.busy ? `${text}; busy (a run is in progress)` : text
}

// The waiting line (stderr), written to be read by agents. Never includes secrets (the record is redacted).
/** @param {any} snap @param {{ waitUntil?: string }} [o] */
function formatWaitLine(snap, { waitUntil } = {}) {
  const lines = []
  const h = snap.holder
  if (snap.pool) {
    // A pool gate wait: say it in user terms (the internal pool-<id> key and its holder stay hidden).
    lines.push(
      `[brighttest lease] waiting for a free device in the pool${snap.queue && snap.queue.length ? `, ${snap.queue.length} queued ahead` : ''}.`,
    )
  } else if (h) {
    const hh = h.holder || {}
    const since = new Date(h.acquiredAt)
    const fmt = (d) => d.toTimeString().slice(0, 8)
    const c = (v) => sanitize(v, 300)
    lines.push(`[brighttest lease] ${c(snap.key)} is held by ${c(hh.agent) || '?'} — "${c(hh.purpose)}"`)
    const where = hh.worktree ? `, worktree ${c(hh.worktree)}${hh.branch ? ` (${c(hh.branch)})` : ''}` : ''
    lines.push(
      `  since ${fmt(since)} (${formatDuration(Date.now() - since.getTime())}, deadline ${fmt(new Date(h.deadline))})${where}.`,
    )
    const inter = describeInteractive(hh)
    if (inter) lines.push(`  (${c(inter)})`)
    if (snap.blocker) {
      lines.push(
        `  (it is itself waiting for ${c(snap.blocker.key)}${snap.blocker.agent ? `, held by ${c(snap.blocker.agent)} — "${c(snap.blocker.purpose)}"` : ''})`,
      )
    }
  } else {
    lines.push(
      `[brighttest lease] ${snap.key} is ${snap.corrupt ? 'being created by another process' : 'free'}${snap.queue.length ? `, ${snap.queue.length} queued ahead` : ''}.`,
    )
  }
  if (snap.position)
    lines.push(
      `  You are #${snap.position} in queue${snap.etaMs != null ? `; est. wait ~${formatDuration(snap.etaMs)}` : snap.etaNote ? `; ${snap.etaNote}` : ''}.`,
    )
  if (waitUntil) {
    const left = Date.parse(waitUntil) - Date.now()
    lines.push(
      `  Waiting up to ${formatDuration(left)} more (BRIGHTTEST_LEASE_WAIT / --wait). Ctrl-C to leave the queue.`,
    )
  }
  return lines.join('\n')
}

module.exports = {
  verbOf,
  cleanVerb,
  medianHeldMs,
  etaNote,
  computeEtaAt,
  snapshot,
  interactiveFields,
  isInteractive,
  describeInteractive,
  formatWaitLine,
}
