'use strict'

// When may Studio answer GET /api/state from a tree it read a moment ago? Pure rule plus a small holder; the server
// supplies the host, an opaque "mark" of everything that could have changed the app, and a monotonic clock.

const MAX_TREE_AGE_MS = 1000
// After a local write the app needs a moment to redraw, and a tree read in that moment can still show the old screen.
// A read that starts less than this long after the latest write is returned but never stored, and nothing is reused.
const SETTLE_WINDOW_MS = 1500

/** The mark compared by `isReusable`: everything that could have changed the app since a read began. */
function makeMark({ sessionId, lastSeq, writeGen }) {
  return `${sessionId == null ? '-' : sessionId}|${lastSeq == null ? '-' : lastSeq}|${writeGen}`
}

const monotonicNow = () => Math.floor(performance.now())

/** Tracks the latest local write. `touch` extends the window; `settling(atMs)` is true for reads starting inside it. */
function createSettle({ now = monotonicNow, windowMs = SETTLE_WINDOW_MS } = {}) {
  let lastWriteAt = null
  return {
    touch() {
      lastWriteAt = now()
    },
    settling(atMs = now()) {
      if (lastWriteAt == null) return false
      const since = atMs - lastWriteAt
      return !Number.isFinite(since) || since < 0 || since < windowMs
    },
  }
}

/**
 * @param {{ tree: object, host: string|null, mark: string, startedAtMs: number }|null} entry
 * @param {{ nowMs: number, host: string|null, mark: string, maxAgeMs?: number }} want
 * @returns {boolean} true when the entry is for the same host and mark and was started at most maxAgeMs ago
 */
function isReusable(entry, { nowMs, host, mark, maxAgeMs = MAX_TREE_AGE_MS }) {
  if (!entry) return false
  if (entry.host !== host || entry.mark !== mark) return false
  const age = nowMs - entry.startedAtMs
  return Number.isFinite(age) && age >= 0 && age <= maxAgeMs
}

/** Holds the most recent recorded tree. `take` never changes the entry, so a reused tree never gets younger. */
function createTreeReuse({ now = monotonicNow, maxAgeMs = MAX_TREE_AGE_MS } = {}) {
  let entry = null
  return {
    record(e) {
      entry = { tree: e.tree, host: e.host, mark: e.mark, startedAtMs: e.startedAtMs }
    },
    take({ host, mark }) {
      const nowMs = now()
      if (!isReusable(entry, { nowMs, host, mark, maxAgeMs })) return null
      return { tree: entry.tree, ageMs: nowMs - entry.startedAtMs }
    },
    clear() {
      entry = null
    },
  }
}

/**
 * Wraps one tree-read lane so each good read is recorded for reuse. Host, mark and start time are captured before the
 * read. A result that is the same object this lane returned last time (a cached large-tree answer) is not recorded,
 * so it cannot look younger than it is. A failed read records nothing. `startedAt(tree)` answers when a returned
 * tree's read began.
 */
/** @param {{ reuse: *, now?: () => number, read: () => *, host: () => string | null, mark: () => *, canRecord?: (tree: *) => boolean, settling?: (startedAtMs?: number) => boolean }} o */
function recordingRead({
  reuse,
  now = monotonicNow,
  read,
  host,
  mark,
  canRecord = () => true,
  settling = () => false,
}) {
  let last = null
  const starts = new WeakMap()
  const run = async () => {
    const h = host()
    const m = mark()
    const startedAtMs = now()
    const settled = settling(startedAtMs) // decided when the read starts, not when it ends
    const tree = await read()
    if (tree && typeof tree === 'object' && tree !== last) {
      last = tree
      starts.set(tree, startedAtMs)
      if (!settled && canRecord(tree)) reuse.record({ tree, host: h, mark: m, startedAtMs })
    }
    return tree
  }
  run.startedAt = (tree) => (tree && typeof tree === 'object' && starts.has(tree) ? starts.get(tree) : null)
  return run
}

module.exports = {
  MAX_TREE_AGE_MS,
  SETTLE_WINDOW_MS,
  createSettle,
  isReusable,
  createTreeReuse,
  recordingRead,
  makeMark,
  monotonicNow,
}
