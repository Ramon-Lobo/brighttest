// @ts-check
'use strict'
// `testsFilePattern` in brighttest.json selects spec files. The Rooibos fork reads `includeFilters`: a list of
// minimatch globs (options { dot: true }) tested against each file's ABSOLUTE path, where a file is searched for
// suites only when EVERY filter matches (a `!` filter matches every path the glob does not). This module turns the
// config value (a glob relative to `rootDir`, or a list of them, `!` entries excluding) into that list.
const path = require('path')
const { createRequire } = require('module')
const { walkFiles } = require('./common/walk')
const { SKIP_DIRS } = require('./project-scan')

const DEFAULT_TESTS_FILE_PATTERN = '**/*.spec.bs'
// The Rooibos defaults that stay in force next to a custom pattern.
const ALWAYS_EXCLUDED = ['!**/BaseTestSuite.spec.bs', '!**/roku_modules/**/*']

/** The config value as a list of glob strings; throws on a value that is neither a string nor a list of strings. */
function patternList(value) {
  const list = typeof value === 'string' ? [value] : value
  if (!Array.isArray(list) || list.length === 0 || list.some((p) => typeof p !== 'string' || p === '')) {
    throw new Error(
      `testsFilePattern must be a glob string or a non-empty list of glob strings (got ${JSON.stringify(value)})`,
    )
  }
  return list
}

function isDefault(list) {
  return list.length === 1 && list[0] === DEFAULT_TESTS_FILE_PATTERN
}

function escapeGlob(s) {
  return s.replace(/[\\*?[\]{}()!+@]/g, '\\$&')
}

// minimatch reads a backslash as an escape, so every path and pattern that reaches it uses forward slashes
// (`C:\\Users\\me` becomes `C:/Users/me`).
function toPosix(s) {
  return s.replace(/\\/g, '/')
}

/** The glob-escaped, forward-slash form of an absolute root directory; each path segment is escaped on its own. */
function rootToGlob(absRoot) {
  return toPosix(absRoot).split('/').map(escapeGlob).join('/')
}

// A glob relative to rootDir, anchored on the (escaped) absolute root; an absolute glob is kept as it is.
function anchor(rootGlob, pattern) {
  const p = toPosix(pattern)
  if (p.startsWith('/') || /^[A-Za-z]:\//.test(p)) return p
  return `${rootGlob}/${p.replace(/^(\.\/)+/, '')}`
}

/**
 * The Rooibos `includeFilters` for a config, or `undefined` when the pattern is the default (the engine's own
 * default filters then apply, so the run set does not change). Positive entries are alternatives (joined in one
 * brace glob); `!` entries remove files. With only `!` entries the default spec glob is narrowed.
 * @param {{ rootDir: string, testsFilePattern?: unknown }} cfg
 * @returns {string[] | undefined}
 */
function toIncludeFilters(cfg) {
  if (cfg.testsFilePattern === undefined) return undefined
  const list = patternList(cfg.testsFilePattern)
  if (isDefault(list)) return undefined
  const rootGlob = rootToGlob(path.resolve(cfg.rootDir))
  const positive = list.filter((p) => !p.startsWith('!'))
  const negative = list.filter((p) => p.startsWith('!')).map((p) => '!' + anchor(rootGlob, p.slice(1)))
  const inc = positive.length ? positive : [DEFAULT_TESTS_FILE_PATTERN]
  const include =
    inc.length === 1
      ? anchor(rootGlob, inc[0])
      : anchor(rootGlob, `{${inc.map((p) => toPosix(p).replace(/^(\.\/)+/, '')).join(',')}}`)
  return [include, ...negative, ...ALWAYS_EXCLUDED]
}

// The minimatch the Rooibos engine itself uses, so the pre-run check and the engine agree on what matches.
function engineMinimatch(cfg) {
  const engines = require('./engines')
  const eng = engines.engineFor('rooibos', cfg)
  const mod = createRequire(path.join(eng.dir, 'package.json'))('minimatch')
  return typeof mod === 'function' ? mod : mod.minimatch
}

/**
 * Applies the filters to the files under rootDir. Fails when no .bs/.brs file passes: a narrowed run must never be a
 * green run with no specs (the error names the pattern and the resolved root). Returns the rootDir-relative paths of
 * the `.spec.bs` files that do not pass, for the caller to leave out of the build.
 * @param {{ rootDir: string, testsFilePattern?: unknown }} cfg
 * @param {string[]} filters
 * @returns {string[]}
 */
function unselectedSpecs(cfg, filters) {
  const root = path.resolve(cfg.rootDir)
  const match = engineMinimatch(cfg)
  const files = walkFiles(root, { skipDirs: SKIP_DIRS, accept: (e) => /\.(bs|brs)$/.test(e.name) })
  const passes = (rel) => filters.every((f) => match(toPosix(path.join(root, rel)), f, { dot: true }))
  if (!files.some(passes)) {
    const { ConfigError } = require('./config')
    throw new ConfigError(
      `testsFilePattern ${JSON.stringify(cfg.testsFilePattern)} matches no .bs/.brs file under ${root} (resolved against rootDir); fix the pattern, or remove it to run every **/*.spec.bs`,
    )
  }
  return files.filter((rel) => rel.endsWith('.spec.bs') && !passes(rel))
}

/**
 * What to write into the generated config for `testsFilePattern`, or `undefined` for the default pattern (nothing
 * changes). `includeFilters` is for the Rooibos engine. `excludeFiles` are `!rel` bsc file entries for the spec files
 * outside the pattern: the engine only skips scanning such a file for suites, and an unprocessed spec (a bare
 * `function _()` under @it) then fails to compile, so those files are also left out of the build.
 * @returns {{ includeFilters: string[], excludeFiles: string[] } | undefined}
 */
function resolveSelection(cfg) {
  let filters
  try {
    filters = toIncludeFilters(cfg)
  } catch (e) {
    const { ConfigError } = require('./config')
    throw new ConfigError(`brighttest.json: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (!filters) return undefined
  return { includeFilters: filters, excludeFiles: unselectedSpecs(cfg, filters).map((rel) => '!' + rel) }
}

module.exports = { toIncludeFilters, rootToGlob, toPosix, resolveSelection, patternList, DEFAULT_TESTS_FILE_PATTERN }
