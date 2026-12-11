'use strict'
// Engine resolution: which brs-node / rooibos package brighttest runs against, in one place.
// Patched builds (`@ramonlobo/*`, stamped with a `brighttest` block in package.json) are the default;
// stock upstream packages are opt-in or the fallback for `auto`.
const fs = require('fs')
const os = require('os')
const path = require('path')

const CANDIDATES = {
  brsNode: { patched: '@ramonlobo/brs-node', stock: 'brs-node', bin: 'brs-cli', label: 'brs-node' },
  rooibos: { patched: '@ramonlobo/rooibos-roku', stock: 'rooibos-roku', bin: 'rooibos', label: 'rooibos' },
}

// Patch id -> first upstream version that contains it, per engine kind. Filled in when an upstream PR
// is released; a stock engine at or above that version has the capability. Empty until then.
const UPSTREAM_SINCE = { brsNode: {}, rooibos: {} }

// Flags a rooibos CLI accepts, by first stock version that has them (stamped builds may list them in
// `brighttest.flags`). Used to pass an optional flag only when the engine supports it.
const FLAG_SINCE = { rooibos: { 'coverage-dir': '5.17.0' } }
// Config options by first engine version that reads them (no stamp option list exists, so version-only).
// `coverageHitCounts` is a fork build option: only a `-bt.N` build at or after the named one reads it (stock never does).
const OPTION_SINCE = { rooibos: { codeCoverage: '5.17.0', coverageHitCounts: '5.17.0-bt.4' } }

class EngineError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'EngineError'
    this.code = code
  }
}

// Minimal x.y.z comparator (prerelease tags ignored). Returns -1, 0 or 1.
function cmpVersion(a, b) {
  const pa = String(a)
    .split(/[-+]/)[0]
    .split('.')
    .map((n) => parseInt(n, 10) || 0)
  const pb = String(b)
    .split(/[-+]/)[0]
    .split('.')
    .map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return d < 0 ? -1 : 1
  }
  return 0
}

function validNames() {
  return Object.values(CANDIDATES).flatMap((c) => [c.patched, c.stock])
}

function searchPaths(opts) {
  return (opts && opts.paths) || [process.cwd(), __dirname, path.join(__dirname, '..')]
}

// null when the package is absent. { name, dir, corrupt: <reason> } when its package.json is present but unreadable or
// not a JSON object (the reason never quotes file content).
function findPackage(name, paths) {
  let pkgJson
  try {
    pkgJson = require.resolve(`${name}/package.json`, { paths })
  } catch (e) {
    // Node itself refuses a package.json it cannot parse: present but damaged, not absent.
    if (e && e.code === 'ERR_INVALID_PACKAGE_CONFIG')
      return {
        name,
        dir: String(e.path || '').replace(/[\\/]package\.json$/, '') || name,
        corrupt: 'package.json is not valid JSON',
      }
    return null
  }
  const dir = path.dirname(pkgJson)
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgJson, 'utf8'))
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg))
      return { name, dir, corrupt: 'package.json is not a JSON object' }
    return { name, dir, pkg }
  } catch (e) {
    return {
      name,
      dir,
      corrupt:
        e instanceof SyntaxError
          ? 'package.json is not valid JSON'
          : `package.json cannot be read (${(e && e.code) || 'read error'})`,
    }
  }
}

function capabilities(kind, pkg, upstreamSince) {
  const stamp = pkg.brighttest && typeof pkg.brighttest === 'object' ? pkg.brighttest : null
  if (stamp) {
    return {
      caps: Object.keys(stamp.patches || {}).filter((id) => stamp.patches[id]),
      nonDevice: Array.isArray(stamp.nonDevice) ? [...stamp.nonDevice] : [],
      stamp,
    }
  }
  const table = (upstreamSince || UPSTREAM_SINCE)[kind] || {}
  const caps = Object.keys(table).filter((id) => cmpVersion(table[id], pkg.version) <= 0)
  return { caps, nonDevice: [], stamp: null }
}

// Does this resolved engine read config option `name`? Version-only. A plain `x.y.z` entry ignores the prerelease tag
// (as cmpVersion does); a `x.y.z-bt.N` entry is a fork build option and needs a `-bt.` build at or after it.
function supportsOption(eng, name) {
  const since = (OPTION_SINCE[eng && eng.kind] || {})[name]
  if (!since) return false
  const bt = /-bt\.(\d+)$/.exec(since)
  if (!bt) return cmpVersion(eng.version, since) >= 0
  const have = /-bt\.(\d+)$/.exec(String(eng.version))
  if (!have) return false
  const c = cmpVersion(eng.version, since)
  return c > 0 || (c === 0 && Number(have[1]) >= Number(bt[1]))
}

// Does this resolved engine's CLI accept `flag`? A stamp's `flags` list wins; otherwise the version table.
function supportsFlag(eng, flag) {
  const stamp = eng && eng.stamp
  if (stamp && Array.isArray(stamp.flags)) return stamp.flags.includes(flag)
  const since = (FLAG_SINCE[eng && eng.kind] || {})[flag]
  return !!since && cmpVersion(eng.version, since) >= 0
}

// The package a mode selects for a kind ('auto' stays 'auto'; unknown values compare as written).
function modeTarget(kind, mode) {
  const c = CANDIDATES[kind]
  if (!c || mode === 'auto') return mode
  if (mode === 'patched') return c.patched
  if (mode === 'stock') return c.stock
  if (validNames().includes(mode)) {
    if (mode === c.patched || mode === c.stock) return mode
    return Object.values(CANDIDATES).some((o) => o.patched === mode) ? c.patched : c.stock
  }
  return mode
}

// Decide the mode for one kind. Precedence: BRIGHTTEST_ENGINES (env) beats cfg.engines[kind]; default auto.
function engineMode(kind, { env = process.env, cfg } = {}) {
  const fromEnv = env.BRIGHTTEST_ENGINES && String(env.BRIGHTTEST_ENGINES).trim()
  const fromCfg = cfg && cfg.engines && cfg.engines[kind]
  if (fromEnv) {
    const overrides = fromCfg && modeTarget(kind, String(fromCfg)) !== modeTarget(kind, fromEnv) ? fromCfg : null
    return { mode: fromEnv, source: 'env', overrides }
  }
  if (fromCfg) return { mode: String(fromCfg), source: 'config', overrides: null }
  return { mode: 'auto', source: 'default', overrides: null }
}

const memo = new Map()
function resetEngines() {
  memo.clear()
}

// resolveEngine(kind, mode = 'auto', opts) -> { kind, name, dir, version, flavor, caps, nonDevice, stamp, bin }
// mode: 'auto' (patched, then stock) | 'patched' | 'stock' | an exact package name from CANDIDATES.
// opts: { paths, upstreamSince } (tests). Memoized per process unless opts.paths is given.
function resolveEngine(kind, mode = 'auto', opts = {}) {
  const c = CANDIDATES[kind]
  if (!c)
    throw new EngineError(
      `unknown engine kind '${kind}' (expected: ${Object.keys(CANDIDATES).join(', ')})`,
      'ENGINE_KIND',
    )
  const key = `${kind}|${mode}`
  if (!opts.paths && memo.has(key)) return memo.get(key)

  let order
  if (mode === 'auto') order = [c.patched, c.stock]
  else if (mode === 'patched') order = [c.patched]
  else if (mode === 'stock') order = [c.stock]
  // A package name from the other kind (BRIGHTTEST_ENGINES is shared by both kinds) selects the same flavor of this kind.
  else if (validNames().includes(mode)) order = [modeTarget(kind, mode)]
  else {
    throw new EngineError(
      `unknown engine '${mode}' for ${c.label}. Valid values: auto, patched, stock, ${validNames().join(', ')}.`,
      'ENGINE_UNKNOWN',
    )
  }

  const paths = searchPaths(opts)
  let hit = null
  let corrupt = null
  for (const name of order) {
    const f = findPackage(name, paths)
    if (f && f.corrupt) {
      corrupt = corrupt || f
      continue
    } // a later candidate may still be intact
    if (f) {
      hit = f
      break
    }
  }
  if (!hit && corrupt) {
    throw new EngineError(
      `${c.label} engine is installed but damaged: ${corrupt.name} at ${corrupt.dir} (${corrupt.corrupt}). Reinstall it with: npm i ${corrupt.name}`,
      'ENGINE_CORRUPT',
    )
  }
  if (!hit) {
    const tried = order.join(', ')
    const hint = `npm i ${mode === 'auto' ? c.patched : order[0]}`
    throw new EngineError(
      `${c.label} engine not found (mode '${mode}', looked for: ${tried}). Install it with: ${hint}`,
      'ENGINE_MISSING',
    )
  }
  const stamped = !!(hit.pkg.brighttest && typeof hit.pkg.brighttest === 'object')
  const cap = capabilities(kind, hit.pkg, opts.upstreamSince)
  const res = {
    kind,
    name: hit.name,
    dir: hit.dir,
    version: hit.pkg.version,
    flavor: stamped || hit.name === c.patched ? 'patched' : 'stock',
    caps: cap.caps,
    nonDevice: cap.nonDevice,
    stamp: cap.stamp,
    bin: c.bin,
  }
  if (!opts.paths) memo.set(key, res)
  return res
}

// Resolve for a loaded brighttest config (+ env). Returns the engine with `modeInfo` attached.
function engineFor(kind, cfg, opts = {}) {
  const m = engineMode(kind, { env: opts.env, cfg })
  const eng = resolveEngine(kind, m.mode, opts)
  return Object.assign({}, eng, { modeInfo: m })
}

// The CLI entry file of a resolved engine (the package's `bin`, read from its package.json).
function binOf(eng) {
  const pkgJson = path.join(eng.dir, 'package.json')
  const bin = JSON.parse(fs.readFileSync(pkgJson, 'utf8')).bin
  const rel = typeof bin === 'string' ? bin : bin[eng.bin] || bin[eng.name] || Object.values(bin)[0]
  return path.join(eng.dir, rel)
}

function engineBin(kind, cfg, opts) {
  return binOf(engineFor(kind, cfg, opts))
}

function enginePackageMain(kind, cfg, opts) {
  const eng = engineFor(kind, cfg, opts)
  return require.resolve(eng.name, { paths: [eng.dir, ...searchPaths(opts)] })
}

function describe(eng) {
  const id = eng.kind === 'brsNode' ? `${eng.name}@${eng.version}` : `rooibos ${eng.version}`
  let flavor
  if (eng.flavor === 'stock') flavor = eng.caps.length ? `stock; upstream has ${eng.caps.join(', ')}` : 'stock'
  else {
    const dev = eng.caps.filter((id2) => !eng.nonDevice.includes(id2))
    const parts = [`patched: ${dev.length ? dev.join(', ') : 'none'}`]
    if (eng.nonDevice.length) parts.push(`non-device: ${eng.nonDevice.join(', ')}`)
    flavor = parts.join('; ')
  }
  const note = eng.modeInfo && eng.modeInfo.overrides ? `, env overrides config '${eng.modeInfo.overrides}'` : ''
  return `${id} (${flavor}${note})`
}

// Home folder shown as `~` so a pasted log stays shareable.
function shortPath(p) {
  const s = String(p)
  const homes = [os.homedir()]
  try {
    homes.push(fs.realpathSync(homes[0])) // resolved package paths are real paths; the home folder may be a link
  } catch {
    /* keep the plain one */
  }
  for (const home of homes)
    if (home && (s === home || s.startsWith(home + path.sep))) return `~${s.slice(home.length)}`
  return s
}

function samePath(a, b) {
  const real = (p) => {
    try {
      return fs.realpathSync(p)
    } catch {
      return path.resolve(p)
    }
  }
  return real(a) === real(b)
}

// Does `version` satisfy the dependency spec brighttest declares? Exact, `~x.y.z` or `^x.y.z` (the forms package.json
// uses here); a spec in any other form is treated as satisfied so an unknown shape never raises a false warning.
function satisfiesPin(version, spec) {
  const m = /^([~^]?)(\d+\.\d+\.\d+.*)$/.exec(String(spec).trim())
  if (!m) return true
  if (!m[1]) return String(version) === m[2]
  const v = String(version).split(/[-+]/)[0].split('.').map(Number)
  const b = m[2].split(/[-+]/)[0].split('.').map(Number)
  if (cmpVersion(version, m[2]) < 0) return false
  if (v[0] !== b[0]) return false
  return m[1] === '^' || v[1] === b[1]
}

let ownPkg
function ownDependencies() {
  if (!ownPkg) {
    try {
      ownPkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).dependencies || {}
    } catch {
      ownPkg = {}
    }
  }
  return ownPkg
}

// Where is the resolved engine from, and does it match what this brighttest depends on?
// -> { own, dir, shownDir, pinned, mismatch }. `own`: the copy brighttest itself would load (its install, or hoisted
// beside it). A project-local copy at a satisfying version is fine; only a different version is a mismatch.
function diagnoseEngine(eng) {
  const mine = findPackage(eng.name, [__dirname])
  const own = !!(mine && !mine.corrupt && samePath(mine.dir, eng.dir))
  const pinned = ownDependencies()[eng.name] || null
  const mismatch = !own && !!pinned && !satisfiesPin(eng.version, pinned)
  return { own, dir: eng.dir, shownDir: shortPath(eng.dir), pinned, mismatch }
}

function mismatchWarning(eng, d) {
  return (
    `warning: ${CANDIDATES[eng.kind].label} engine ${eng.name}@${eng.version} found at ${d.shownDir} differs from the ` +
    `version brighttest depends on (${d.pinned}). A copy in the working directory or a parent node_modules is used ` +
    `before brighttest's own, so patches of the pinned engine may be missing. Remove or update that copy, or run from ` +
    `a directory without it.`
  )
}

// One line: `engine: @ramonlobo/brs-node@2.7.0-bt.1 (patched: BRS-01, BRS-03; non-device: BRS-02) · rooibos 5.17.0-bt.1 (patched: ...)`
function formatBanner(engines) {
  return `engine: ${engines.map(describe).join(' · ')}`
}

let bannerPrinted = false
// Prints the banner once per process. When an engine resolves outside brighttest's own install, a second line gives its
// directory, and a version mismatch against the dependency is warned about through `warn` (never fails the run).
function printBanner(cfg, out = (s) => process.stdout.write(s), opts = {}) {
  if (bannerPrinted) return null
  const engines = [engineFor('brsNode', cfg, opts), engineFor('rooibos', cfg, opts)]
  const line = formatBanner(engines)
  bannerPrinted = true
  const diag = engines.map((e) => [e, diagnoseEngine(e)])
  const where = diag.filter(([, d]) => !d.own).map(([e, d]) => `${e.name} at ${d.shownDir}`)
  out(`${line}\n${where.length ? `engine dir: ${where.join(' · ')} (outside brighttest's own install)\n` : ''}`)
  const warn = opts.warn || ((s) => process.stderr.write(s))
  for (const [e, d] of diag) if (d.mismatch) warn(`${mismatchWarning(e, d)}\n`)
  return line
}
function resetBanner() {
  bannerPrinted = false
}

module.exports = {
  CANDIDATES,
  UPSTREAM_SINCE,
  FLAG_SINCE,
  OPTION_SINCE,
  supportsFlag,
  supportsOption,
  EngineError,
  cmpVersion,
  engineMode,
  resolveEngine,
  engineFor,
  engineBin,
  binOf,
  enginePackageMain,
  formatBanner,
  diagnoseEngine,
  mismatchWarning,
  shortPath,
  printBanner,
  resetEngines,
  resetBanner,
}
