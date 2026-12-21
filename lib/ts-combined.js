'use strict'
// `brighttest [--coverage] --ts`: the BrightScript headless lane has already run; this runs the project's Jest after
// it and merges the outcome. The TypeScript part reports on its own (summary, JUnit suite appended to --junit,
// "Coverage: TypeScript" table, --ts-lcov); nothing is combined into one number. The exit code is the worse of the
// two (lib/shards.js mergeExit).
const tsLane = require('./ts-lane')
const { mergeExit } = require('./shards')

/** Why --ts cannot run with these options (a usage error, exit 2), or '' when it can. */
function tsFlagConflict(opts) {
  if (!opts.ts && opts.tsLcov === undefined) return '' // neither flag given: the other lanes' options are theirs
  if (opts.device || opts.crossCheck || opts.shards !== undefined || opts.shardPlan !== undefined) {
    const lane = opts.device ? '--device' : opts.crossCheck ? '--cross-check' : '--shards'
    const later = opts.device
      ? '; running the TypeScript tests against a device (brighttest ts --device) is coming in a later release'
      : ''
    return `--ts applies to the headless lanes only (not ${lane}). To run only the TypeScript tests use: brighttest ts${later}`
  }
  if (opts.tsLcov !== undefined && !opts.ts) return '--ts-lcov needs --ts'
  if (opts.tsLcov !== undefined && !opts.coverage) return '--ts-lcov needs --coverage (Jest writes no LCOV without it)'
  if (opts.tsLcov !== undefined && (opts.tsLcov === '' || opts.tsLcov.startsWith('-')))
    return '--ts-lcov needs a file path'
  return ''
}

/** The usage conflict for --ts-host or --ts / --ts-lcov, or '' (the one check bin/cli.js makes before any lane starts). */
function flagConflict(opts) {
  const host = opts.tsHost ? require('./headless').tsHostConflict(opts) : ''
  return host || tsFlagConflict(opts)
}

/**
 * Runs Jest after the BrightScript lane (only with --ts; otherwise returns `laneCode` untouched) and returns the
 * merged exit code.
 * @param {*} cfg @param {*} opts the main-lane options @param {number} laneCode the BrightScript lane's exit code
 * @param {{ run?: Function, err?: (s: string) => void, out?: (s: string) => void }} [deps]
 * @returns {Promise<number>}
 */
async function runTsAfter(cfg, opts, laneCode, deps = {}) {
  if (!opts.ts) return laneCode
  const out = deps.out || ((s) => process.stdout.write(s))
  const run = deps.run || tsLane.run
  out('\n')
  const tsCode = await run(
    cfg,
    { coverage: Boolean(opts.coverage), junit: opts.junit || null, appendJunit: true, tsLcov: opts.tsLcov || null },
    deps.err ? { err: deps.err } : {},
  )
  return mergeExit([laneCode, tsCode])
}

module.exports = { flagConflict, tsFlagConflict, runTsAfter }
