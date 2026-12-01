'use strict'

// Value checks for the core flow steps. Used by flow.js normalizeStep.
//   - checkKeys: a map-taking step accepts only the keys its step-catalog entry lists;
//   - boundedInt: counts and timeouts are positive integers up to a bound;
//   - text: text-like fields stay strings (a bare number in the flow is turned back into its text).

const { entry } = require('./step-catalog')

const COUNT_MAX = 1000
const TIMEOUT_MAX_S = 3600
const TEXT_SELECTOR_KEYS = ['id', 'subtype', 'text', 'textContains', 'uri']

// Reject a map key the step's catalog entry does not list. `extra` adds keys valid only here.
/** @param {{ arg: *, step: string, line: number, Err: new (msg: string) => Error, extra?: string[] }} o */
function checkKeys({ arg, step, line, Err, extra = [] }) {
  const e = entry(step)
  if (!e || !arg || typeof arg !== 'object' || Array.isArray(arg)) return
  const ok = new Set([...e.keys, ...extra])
  for (const k of Object.keys(arg)) {
    if (k === '__line') continue
    if (!ok.has(k))
      throw new Err(`line ${line}: ${step}: unknown key "${k}" (valid keys: ${[...ok].join(', ') || 'none'})`)
  }
}

// undefined stays undefined; otherwise a positive integer no larger than `max`.
/** @param {{ value: *, field: string, line: number, Err: new (msg: string) => Error, max: number, step: string }} o */
function boundedInt({ value, field, line, Err, max, step }) {
  if (value === undefined) return undefined
  const n =
    typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new Err(
      `line ${line}: ${step}: ${field} must be a whole number from 1 to ${max} (got ${JSON.stringify(value)})`,
    )
  }
  return n
}
/** @param {{ value: *, field: string, line: number, Err: new (msg: string) => Error, step: string }} o */
const count = ({ value, field, line, Err, step }) => boundedInt({ value, field, line, Err, max: COUNT_MAX, step })
const timeout = (v, line, Err, step) => boundedInt({ value: v, field: 'timeout', line, Err, max: TIMEOUT_MAX_S, step })

// A text-like value: strings stay, numbers and booleans become their text, maps/lists/null are rejected.
/** @param {{ value: *, field: string, line: number, Err: new (msg: string) => Error, step: string }} o */
function text({ value, field, line, Err, step }) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  throw new Err(`line ${line}: ${step}: ${field} must be text (got ${JSON.stringify(value)})`)
}

// Selector map copy with the text-like keys kept as strings.
function stringifySelector(sel, step, line, Err) {
  const out = { ...sel }
  delete out.__line
  for (const k of TEXT_SELECTOR_KEYS)
    if (out[k] !== undefined) out[k] = text({ value: out[k], field: k, line, Err, step })
  return out
}

module.exports = { checkKeys, boundedInt, count, timeout, text, stringifySelector, COUNT_MAX, TIMEOUT_MAX_S }
