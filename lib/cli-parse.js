'use strict'
// One table-driven flag parser for the CLI, and the one exit path.
//
// parseFlags(spec, argv) -> { values, positionals, errors }
//   spec: { <key>: { flags: ['--name', '-n'], type: 'boolean'|'string'|'int', repeatable?, optionalValue? } }
//   - `--x v` and `--x=v` are both accepted for value flags; a boolean takes no value.
//   - `optionalValue`: the next token is the value only when it does not start with '-' (otherwise the flag
//     is present with value `true`).
//   - `repeatable`: values collect into an array.
//   - an unknown flag is an error with a "did you mean" hint when a spec flag is close.
//   - `optionalValue` may also be a RegExp: the next token is the value only when it matches.
//   - `--` ends flag parsing; everything after it is a positional.
//   - opts.onUnknown: 'error' (default) reports an unknown flag; 'collect' puts it in `unknown` and a value flag
//     with no value in `unknown` as "<flag> (needs a value)"; 'warn' is 'collect' plus opts.skipValue(next),
//     which says whether the token after an unknown `--flag value` is that flag's value and is consumed.
//     The caller prints warnings, so this module stays free of process access.
// No process access, so it is unit-testable without a spawn.

const { closest } = require('./cli-args')

function buildIndex(spec) {
  const byFlag = new Map()
  for (const [key, def] of Object.entries(spec)) for (const f of def.flags) byFlag.set(f, { key, ...def })
  return byFlag
}

function parseFlags(spec, argv, opts = {}) {
  const mode = opts.onUnknown || 'error'
  const values = {}
  const unknown = []
  const positionals = []
  const errors = []
  const byFlag = buildIndex(spec)
  const longFlags = [...byFlag.keys()].filter((f) => f.startsWith('--'))
  const store = (def, raw, shown) => {
    let v = raw
    if (def.type === 'int') {
      if (!/^\d+$/.test(String(raw))) {
        errors.push(`${shown} needs a whole number, got "${raw}"`)
        return
      }
      v = parseInt(raw, 10)
    }
    if (def.repeatable) (values[def.key] = values[def.key] || []).push(v)
    else values[def.key] = v
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (!a.startsWith('-') || a === '-') {
      positionals.push(a)
      continue
    }
    const eq = a.startsWith('--') ? a.indexOf('=') : -1
    const name = eq > 0 ? a.slice(0, eq) : a
    const def = byFlag.get(name)
    if (!def && mode !== 'error') {
      unknown.push(a)
      const next = argv[i + 1]
      if (
        mode === 'warn' &&
        eq < 0 &&
        next !== undefined &&
        !next.startsWith('-') &&
        opts.skipValue &&
        opts.skipValue(next)
      )
        i++
      continue
    }
    if (!def) {
      const near = closest(name, longFlags)
      errors.push(`unknown option "${a}"${near ? ` (did you mean "${near}"?)` : ''}`)
      continue
    }
    if (def.type === 'boolean') {
      if (eq > 0) errors.push(`${name} is a flag and takes no value`)
      else values[def.key] = true
      continue
    }
    if (eq > 0) {
      store(def, a.slice(eq + 1), name)
      continue
    }
    const next = argv[i + 1]
    if (def.optionalValue) {
      const takes =
        next !== undefined &&
        !next.startsWith('-') &&
        (def.optionalValue instanceof RegExp ? def.optionalValue.test(next) : true)
      if (takes) {
        i++
        store(def, next, name)
      } else values[def.key] = true
      continue
    }
    if (next === undefined || next.startsWith('--')) {
      if (mode === 'error') errors.push(`${name} needs a value`)
      else unknown.push(`${name} (needs a value)`)
      continue
    }
    i++
    store(def, next, name)
  }
  return { values, positionals, errors, unknown }
}

// Bounded wait for stdout and stderr to drain before the process ends, so piped output is never cut.
const FLUSH_TIMEOUT_MS = 2000

function exitAfterFlush(code, proc = process) {
  let done = false
  proc.exitCode = code
  const finish = () => {
    if (done) return
    done = true
    proc.exit(code)
  }
  const timer = setTimeout(finish, FLUSH_TIMEOUT_MS)
  if (timer.unref) timer.unref()
  let pending = 2
  const one = () => {
    if (--pending === 0) finish()
  }
  for (const s of [proc.stdout, proc.stderr]) {
    try {
      s.write('', one)
    } catch {
      one()
    }
  }
}

module.exports = { parseFlags, exitAfterFlush, FLUSH_TIMEOUT_MS }
