'use strict'
// One duration parser and one formatter.

const UNIT_MS = { ms: 1, s: 1000, m: 60000, h: 3600000 }

/**
 * Parse "250ms", "90s", "10m", "1h" or a bare number of milliseconds. Returns whole milliseconds, or null when the
 * text is not a duration. A finite non-negative number is returned rounded.
 * @param {unknown} v
 * @returns {number | null}
 */
function parseDurationMs(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? Math.round(v) : null
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(
    String(v == null ? '' : v)
      .trim()
      .toLowerCase(),
  )
  if (!m) return null
  return Math.round(Number(m[1]) * UNIT_MS[m[2] || 'ms'])
}

/**
 * Short duration for tight columns: 45s, 4m12s, 1h05m. `fallback` is returned for a missing or non-finite value.
 * @param {number | null | undefined} ms
 * @param {string} [fallback]
 */
function formatDuration(ms, fallback = '?') {
  if (ms == null || !Number.isFinite(ms)) return fallback
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}

module.exports = { parseDurationMs, formatDuration, UNIT_MS }
