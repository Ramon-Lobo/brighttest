'use strict'
// Validation for the main-lane argv (`brighttest [flags]`): unknown flags, unknown subcommands, value flags with
// no value, and a non-numeric --timeout. A plain pass over (known lists, argv); a later change can fold it into a
// table-driven parseFlags(spec, argv).

const VALUE_FLAGS = [
  '--host',
  '--password',
  '--pass',
  '--junit',
  '--config',
  '-c',
  '--timeout',
  '--idle-timeout',
  '--leftovers',
  '--wait',
  '--as',
  '--purpose',
  '--net-unmatched',
  '--shards',
  '--shard-plan',
  '--shard-index',
  '--ts-lcov',
]
const OPTIONAL_VALUE_FLAGS = ['--lcov', '--net-record']
const BOOLEAN_FLAGS = [
  '--device',
  '-d',
  '--coverage',
  '--no-sgnode',
  '--ts-host',
  '--ts',
  '--skip-sgnode',
  '--cross-check',
  '--help',
  '-h',
  '--version',
  '-v',
  '--no-lease',
  '--instrument',
]
const SUBCOMMANDS = [
  'init',
  'skills',
  'instrument',
  'builds',
  'e2e',
  'studio',
  'mcp',
  'net',
  'device',
  'assess',
  'features',
  'issue',
  'doctor',
  'state',
  'setup',
  'devices',
  'ts',
]

function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
  }
  return d[a.length][b.length]
}

/** Closest candidate within a small edit distance, or null. */
function closest(token, candidates) {
  let best = null
  let bestD = Infinity
  for (const c of candidates) {
    const dd = distance(token, c)
    if (dd < bestD) {
      best = c
      bestD = dd
    }
  }
  return best !== null && bestD <= Math.max(2, Math.floor(token.length / 3)) ? best : null
}

const missing = (v) => v === undefined || v.startsWith('--')

/**
 * @param {string[]} argv main-lane argv (after the subcommand check)
 * @returns {string[]} error messages (empty when valid)
 */
function validateMainArgs(argv) {
  const errors = []
  const flagNames = [...VALUE_FLAGS, ...OPTIONAL_VALUE_FLAGS, ...BOOLEAN_FLAGS]
  const checkTimeout = (v) => {
    if (!/^\d+$/.test(v)) errors.push(`--timeout needs a whole number of seconds, got "${v}"`)
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const eq = a.startsWith('--') ? a.indexOf('=') : -1
    const name = eq > 0 ? a.slice(0, eq) : a
    if (!a.startsWith('-')) {
      if (i === 0) {
        const near = closest(a, SUBCOMMANDS)
        errors.push(`unknown subcommand "${a}"${near ? ` (did you mean "${near}"?)` : ''}; see: brighttest --help`)
      } else errors.push(`unexpected argument "${a}"; see: brighttest --help`)
      continue
    }
    if (VALUE_FLAGS.includes(name)) {
      if (eq > 0) {
        if (name === '--timeout') checkTimeout(a.slice(eq + 1))
        continue
      }
      const v = argv[i + 1]
      if (missing(v)) {
        errors.push(`${a} needs a value`)
        continue
      }
      i++
      if (name === '--timeout') checkTimeout(v)
    } else if (OPTIONAL_VALUE_FLAGS.includes(name)) {
      if (eq < 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) i++
    } else if (name === '--device' && argv[i + 1] === 'any') {
      i++
    } else if (name === '-d' && argv[i + 1] === 'any') {
      i++
    } else if (!BOOLEAN_FLAGS.includes(name)) {
      const near = closest(
        name,
        flagNames.filter((f) => f.startsWith('--')),
      )
      errors.push(`unknown option "${a}"${near ? ` (did you mean "${near}"?)` : ''}; see: brighttest --help`)
    }
  }
  return errors
}

module.exports = { validateMainArgs, closest, VALUE_FLAGS, OPTIONAL_VALUE_FLAGS, BOOLEAN_FLAGS, SUBCOMMANDS }
