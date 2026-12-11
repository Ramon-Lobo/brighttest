'use strict'
// Opt-in suite sharding for the headless lanes (`--shards N|auto`, config `shards`).
//
// The parent process plans a split of the project's spec files into N contiguous groups, then runs N ordinary
// brighttest children at once, each building and running only its group (the other specs are left out of its bsc
// file list), each with its own staging folder, engine process and share of the memory budget. The parent prints the
// children's output one shard after the other, merges the JUnit files and the LCOV files, and exits non-zero when any
// shard fails or crashes. Without the flag nothing in this file runs.
const fs = require('fs')
const os = require('os')
const path = require('path')

const CLI = path.join(__dirname, '..', 'bin', 'cli.js')
const MAX_AUTO = 8
// Rough resident memory of one engine process (MB), from measured runs on a 3500-test project: the default lane about
// 1.5 GB per engine, the coverage lane about 2.1 GB. `auto` keeps the sum under 85 % of the machine.
const AUTO_MEM_MB = { default: 1800, coverage: 2600 }

class ShardConfigError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ShardConfigError'
  }
}

// ---- count --------------------------------------------------------------------------------------------------

/**
 * `raw` is a positive integer, its string form, or "auto". Returns { auto, n } (n = 0 for auto: resolve later).
 * Throws ShardConfigError for anything else.
 */
function parseShards(raw, from = '--shards') {
  if (raw === 'auto') return { auto: true, n: 0 }
  const s = String(raw).trim()
  if (/^\d+$/.test(s) && Number(s) >= 1 && Number(s) <= 64) return { auto: false, n: Number(s) }
  throw new ShardConfigError(`${from} must be a whole number from 1 to 64, or "auto" (got ${JSON.stringify(raw)})`)
}

/** The shard count `auto` picks: limited by CPUs, by memory, by the number of spec files and by MAX_AUTO. */
function autoShards({ cpus, memMb, specs, coverage }) {
  const per = coverage ? AUTO_MEM_MB.coverage : AUTO_MEM_MB.default
  const byMem = Math.floor((0.85 * memMb) / per)
  return Math.max(1, Math.min(cpus, byMem, specs, MAX_AUTO))
}

function machine(deps = {}) {
  const cpus = deps.cpus || (os.availableParallelism ? os.availableParallelism() : os.cpus().length)
  const total = (deps.totalmem || os.totalmem)()
  let c
  try {
    c = (deps.constrainedMemory || process.constrainedMemory || (() => 0))()
  } catch {
    c = 0
  }
  return { cpus, memMb: Math.floor((c > 0 && c < total ? c : total) / 1048576) }
}

// ---- specs and weights ----------------------------------------------------------------------------------------

// Test count of one spec file: every @it is one test, unless @params lines follow it, in which case each @params is one.
function specWeight(text) {
  let weight = 0
  let params = 0
  let inIt = false
  const close = () => {
    if (inIt) weight += params > 0 ? params : 1
    params = 0
  }
  for (const line of String(text).split(/\r\n|\r|\n/)) {
    if (/^\s*(?:'\s*)?@it\b/i.test(line)) {
      close()
      inIt = true
    } else if (inIt && /^\s*(?:'\s*)?@params\b/i.test(line)) params++
  }
  close()
  return Math.max(1, weight)
}

const posix = (p) => p.split(path.sep).join('/')

/** [{ rel, weight, suites }] sorted by rel path: every spec file the lane would run, with its @suite names. */
function listSpecs(cfg, opts = {}) {
  const { scanSpecs } = require('./project-scan')
  const out = []
  for (const f of scanSpecs(cfg)) {
    if (opts.noSgnode && /@SGNode\b/.test(f.text)) continue
    const suites = [...f.text.matchAll(/^\s*@suite\(\s*"([^"]*)"/gim)].map((m) => m[1])
    out.push({ rel: posix(path.relative(cfg.rootDir, f.path)), weight: specWeight(f.text), suites })
  }
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
}

// ---- planner ----------------------------------------------------------------------------------------------------

/**
 * Splits `items` ([{ id, weight }], already in run order) into `n` contiguous, non-empty groups that minimise the heaviest
 * group (ties: the earlier groups are the lighter ones, so the result never depends on iteration order). Order inside a
 * group and between groups is the order of `items`: a spec that ran after another in the one-process run still does.
 * Returns an array of arrays of ids. n is clamped to items.length.
 */
function planContiguous(items, n) {
  const m = items.length
  const k = Math.max(1, Math.min(n, m))
  if (m === 0) return []
  const w = items.map((x) => (Number.isFinite(x.weight) && x.weight > 0 ? x.weight : 0))
  const pre = [0]
  for (const x of w) pre.push(pre[pre.length - 1] + x)
  const INF = Infinity
  // best[j][i]: smallest possible heaviest group when the first i items go into j groups; cut[j][i]: where group j starts.
  const best = Array.from({ length: k + 1 }, () => new Array(m + 1).fill(INF))
  const cut = Array.from({ length: k + 1 }, () => new Array(m + 1).fill(0))
  best[0][0] = 0
  for (let j = 1; j <= k; j++) {
    for (let i = j; i <= m; i++) {
      for (let s = j - 1; s < i; s++) {
        const v = Math.max(best[j - 1][s], pre[i] - pre[s])
        // strictly better, or equal with a later start: the last group is the shortest, earlier groups carry the load
        if (v < best[j][i] - 1e-9 || (Math.abs(v - best[j][i]) <= 1e-9 && s > cut[j][i])) {
          best[j][i] = v
          cut[j][i] = s
        }
      }
    }
  }
  const groups = []
  let end = m
  for (let j = k; j >= 1; j--) {
    const start = cut[j][end]
    groups.unshift(items.slice(start, end).map((x) => x.id))
    end = start
  }
  return groups
}

/**
 * The spec files in the order a one-process run executes them. Rooibos runs the suites sorted by suite name (not by file),
 * so the files are ordered by their suites' names. A file whose suites are not next to each other in that order (another
 * file's suite sorts between them) cannot be cut around: `spans` ([first, last] indexes into `ordered`) lists the stretches
 * that must stay in one shard. Files without a suite name sort by path.
 */
function runOrder(specs) {
  const seq = []
  for (const s of specs)
    for (const name of s.suites && s.suites.length ? s.suites : [s.rel]) seq.push({ name, rel: s.rel })
  seq.sort((a, b) => a.name.localeCompare(b.name) || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  const byRel = new Map(specs.map((s) => [s.rel, s]))
  const ordered = []
  const idx = new Map()
  for (const e of seq)
    if (!idx.has(e.rel)) {
      idx.set(e.rel, ordered.length)
      ordered.push(byRel.get(e.rel))
    }
  const spans = []
  const pos = new Map()
  seq.forEach((e, i) => {
    const p = pos.get(e.rel) || [i, i]
    p[1] = i
    pos.set(e.rel, p)
  })
  for (const [, [lo, hi]] of pos) {
    if (hi === lo) continue
    const ids = seq.slice(lo, hi + 1).map((e) => idx.get(e.rel))
    const a = Math.min(...ids)
    const b = Math.max(...ids)
    if (b > a) spans.push([a, b])
  }
  return { ordered, spans }
}

/** Throws ShardConfigError unless `groups` is a list of lists of glob strings (config shardGroups). */
function checkGroups(groups) {
  const ok =
    Array.isArray(groups) &&
    groups.every((g) => Array.isArray(g) && g.length > 0 && g.every((x) => typeof x === 'string' && x !== ''))
  if (!ok) throw new ShardConfigError('shardGroups (brighttest.json) must be a list of lists of spec file globs')
}

/**
 * Specs that must stay together: for each group (a list of globs relative to rootDir) the first and the last matching spec
 * in run order are the ends of a span, and the whole span is one planning item, so no cut falls inside it. Overlapping
 * spans merge. Returns [[rel, ...], ...] covering `specs` in order.
 */
function atoms(specs, groups) {
  const { globMatches } = require('./config')
  const { ordered, spans: base } = runOrder(specs)
  const spans = [...base]
  for (const g of Array.isArray(groups) ? groups : []) {
    const globs = Array.isArray(g) ? g : [g]
    const hit = ordered.map((x, i) => (globs.some((y) => globMatches(y, x.rel)) ? i : -1)).filter((i) => i >= 0)
    if (hit.length > 1) spans.push([hit[0], hit[hit.length - 1]])
  }
  spans.sort((a, b) => a[0] - b[0])
  const merged = []
  for (const sp of spans) {
    const last = merged[merged.length - 1]
    if (last && sp[0] <= last[1]) last[1] = Math.max(last[1], sp[1])
    else merged.push([...sp])
  }
  const out = []
  let i = 0
  while (i < ordered.length) {
    const sp = merged.find((m) => m[0] === i)
    const end = sp ? sp[1] : i
    out.push(ordered.slice(i, end + 1).map((x) => x.rel))
    i = end + 1
  }
  return out
}

/**
 * The plan for `specs` ([{ rel, weight }]) in `n` shards. `times` ({ rel: seconds }, from earlier sharded runs) replaces
 * the weights only when it covers every spec (seconds and test counts are never mixed); `basis` says which one was used.
 * `groups` (config shardGroups) keeps the listed specs, and everything between them, in one shard.
 */
function planShards(specs, n, times, groups) {
  const covered = times && specs.length > 0 && specs.every((s) => Number.isFinite(times[s.rel]) && times[s.rel] >= 0)
  const w = new Map(specs.map((s) => [s.rel, covered ? times[s.rel] : s.weight]))
  const items = atoms(specs, groups).map((rels) => ({ id: rels, weight: rels.reduce((a, r) => a + w.get(r), 0) }))
  const planned = planContiguous(items, n).map((g) => g.flat())
  return { count: planned.length, basis: covered ? 'recorded' : 'estimated', shards: planned }
}

// ---- child side: leave the other shards' specs out of the build ---------------------------------------------------

/** Negated bsc file entries ('!rel') for every spec that belongs to another shard. [] when the config has no shard. */
function shardExcludes(cfg) {
  if (!cfg || !cfg.shard) return []
  const mine = new Set(cfg.shard.specs)
  const { scanSpecs } = require('./project-scan')
  return scanSpecs(cfg)
    .map((f) => posix(path.relative(cfg.rootDir, f.path)))
    .filter((rel) => !mine.has(rel))
    .map((rel) => '!' + rel)
}

/** Reads a plan file written by the parent; returns { index, count, specs } for shard `index` (1-based). */
function loadShard(planFile, index) {
  let plan
  try {
    plan = JSON.parse(fs.readFileSync(planFile, 'utf8'))
  } catch (e) {
    throw new ShardConfigError(`cannot read the shard plan ${planFile}: ${e.message}`)
  }
  const i = Number(index)
  if (!plan || !Array.isArray(plan.shards) || !Number.isInteger(i) || i < 1 || i > plan.shards.length)
    throw new ShardConfigError(`--shard-index ${index} is not a shard of the plan in ${planFile}`)
  return { index: i, count: plan.shards.length, specs: plan.shards[i - 1] }
}

// ---- merges -----------------------------------------------------------------------------------------------------

/**
 * Union of LCOV texts: per file the lines seen by any shard, a line's hits are the sum of the shards' hits, LF/LH are
 * recomputed. Files keep the order in which they first appear (shard 1 first). Only TN/SF/DA/LF/LH/end_of_record are read
 * (the headless lanes write nothing else).
 */
function mergeLcov(texts) {
  const files = new Map()
  for (const text of texts) {
    let cur = null
    for (const raw of String(text).split(/\r\n|\r|\n/)) {
      const line = raw.trim()
      if (line.startsWith('SF:')) {
        const sf = line.slice(3)
        if (!files.has(sf)) files.set(sf, new Map())
        cur = files.get(sf)
      } else if (cur && line.startsWith('DA:')) {
        const m = /^DA:(\d+),(\d+)/.exec(line)
        if (m) cur.set(+m[1], (cur.get(+m[1]) || 0) + +m[2])
      } else if (line === 'end_of_record') cur = null
    }
  }
  let out = ''
  for (const [sf, das] of files) {
    const lines = [...das.keys()].sort((a, b) => a - b)
    out += `TN:\nSF:${sf}\n`
    for (const l of lines) out += `DA:${l},${das.get(l)}\n`
    out += `LF:${lines.length}\nLH:${lines.filter((l) => das.get(l) > 0).length}\nend_of_record\n`
  }
  return { text: out, count: files.size }
}

const unesc = (s) =>
  String(s).replace(
    /&lt;|&gt;|&quot;|&apos;|&amp;/g,
    (m) => ({ '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&amp;': '&' })[m],
  )
const esc = (s) =>
  String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c])

/**
 * One JUnit file from the shards' files. `parts` is a list of { xml } (a shard's file text) or { missing: reason }
 * (a shard that wrote none: it becomes one failing test case named after the shard). Cases keep shard order.
 */
function mergeJunit(parts) {
  let cases = ''
  let tests = 0
  let failures = 0
  let leftovers = 0
  let lane = 'headless'
  const outs = []
  parts.forEach((p, i) => {
    if (p.missing !== undefined) {
      cases += `    <testcase name="${esc(`shard ${i + 1}/${parts.length}`)}"><failure>${esc(p.missing)}</failure></testcase>\n`
      tests++
      failures++
      return
    }
    const xml = String(p.xml)
    const suite = /<testsuite\b[^>]*\btests="(\d+)"[^>]*\bfailures="(\d+)"/.exec(xml)
    if (suite) {
      tests += +suite[1]
      failures += +suite[2]
    }
    const l = /name="brighttest\.lane" value="([^"]*)"/.exec(xml)
    if (l) lane = unesc(l[1])
    const lo = /name="brighttest\.leftovers" value="(\d+)"/.exec(xml)
    if (lo) leftovers += +lo[1]
    const body = xml.replace(/^[\s\S]*?<\/properties>\n?/, '').replace(/<\/testsuite>[\s\S]*$/, '')
    const so = /<system-out>([\s\S]*?)<\/system-out>\n?/.exec(body)
    if (so) outs.push(`[shard ${i + 1}/${parts.length}]\n${unesc(so[1])}`)
    cases += body.replace(/\s*<system-out>[\s\S]*?<\/system-out>\n?/, '\n').replace(/\n\s*\n/g, '\n')
  })
  if (cases && !cases.endsWith('\n')) cases += '\n'
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n  <testsuite name="brighttest" tests="${tests}" failures="${failures}">\n` +
    `    <properties><property name="brighttest.lane" value="${esc(lane)}"/>` +
    (leftovers ? `<property name="brighttest.leftovers" value="${leftovers}"/>` : '') +
    `</properties>\n` +
    cases +
    (outs.length ? `    <system-out>${esc(outs.join('\n'))}</system-out>\n` : '') +
    `  </testsuite>\n</testsuites>\n`
  )
}

/** The final exit code from the shards' codes: usage error 2, any failure or crash 1, a lost coverage step 3, else 0. */
function mergeExit(codes) {
  if (codes.some((c) => c === 2)) return 2
  if (codes.some((c) => c === 1 || c === null || c === undefined || (c !== 0 && c !== 3))) return 1
  if (codes.some((c) => c === 3)) return 3
  return 0
}

// ---- child argv ------------------------------------------------------------------------------------------------------

/** The user's argv without the sharding flags and without the report paths (the parent merges those itself). */
function childArgv(argv) {
  const out = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--shards' || a === '--junit') i++
    else if (a === '--lcov') {
      if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) i++
    } else if (a.startsWith('--shards=') || a.startsWith('--junit=') || a.startsWith('--lcov=')) continue
    else out.push(a)
  }
  return out
}

/** The user's argv with only the sharding flag removed (the single-process re-run keeps every other flag). */
function withoutShards(argv) {
  const out = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--shards') i++
    else if (!argv[i].startsWith('--shards=')) out.push(argv[i])
  }
  return out
}

// ---- recorded suite times ----------------------------------------------------------------------------------------

/**
 * Reads the seconds each spec file took from a child's streamed output. The reporter prints a suite's file once, on the
 * line after the suite title, so the time between two such lines is the earlier suite's. `stamps` is [{ t, text }] in
 * arrival order (t in ms); `endT` closes the last suite.
 */
function suiteSeconds(stamps, endT) {
  const out = {}
  let cur = null
  for (const { t, text } of stamps) {
    const m = /^ {2}(\S+\.spec\.bs)\s*$/.exec(text)
    if (!m) continue
    if (cur) out[cur.file] = (out[cur.file] || 0) + (t - cur.t) / 1000
    cur = { file: m[1], t }
  }
  if (cur) out[cur.file] = (out[cur.file] || 0) + (endT - cur.t) / 1000
  return out
}

function readTimes(file, lane) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    return j && j[lane] && typeof j[lane] === 'object' ? j[lane] : null
  } catch {
    return null
  }
}

function writeTimes(file, lane, seconds) {
  let all = {}
  try {
    all = JSON.parse(fs.readFileSync(file, 'utf8')) || {}
  } catch {
    /* none yet */
  }
  const merged = { ...(all[lane] || {}) }
  for (const [k, v] of Object.entries(seconds)) merged[k] = +v.toFixed(2)
  all[lane] = merged
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(all, null, 1) + '\n')
  } catch {
    /* a read-only staging folder only costs the next plan its recorded times */
  }
}

// ---- the run --------------------------------------------------------------------------------------------------------

const TOTALS = /brighttest \(headless(?: coverage)?\): (\d+) passed, (\d+) failed(?: · (\d+) suites)?/

/**
 * Runs the sharded lane. `argv` is the user's argv (the main-lane flags), `n` the shard count (already resolved, >= 2),
 * `specs` the planned spec list. Returns the exit code. deps: { cli, spawn, now, out, err } for tests.
 */
async function runShards(cfg, opts, argv, n, specs, deps = {}) {
  const { spawnTracked } = require('./proc')
  const now = deps.now || Date.now
  const out = deps.out || ((s) => process.stdout.write(s))
  const err = deps.err || ((s) => process.stderr.write(s))
  const coverage = opts.coverage === true
  const lane = coverage ? 'headless-coverage' : 'headless-scene'
  const label = coverage ? 'headless coverage' : 'headless'
  const root = path.join(cfg.stagingDir, 'shards')
  const timesFile = path.join(cfg.stagingDir, 'shard-times.json')
  const plan = planShards(specs, n, readTimes(timesFile, lane), cfg.shardGroups)
  const count = plan.count
  if (count < 2) {
    err('[brighttest] shards: the shardGroups keep every spec file together; running in one process\n')
    return undefined
  }
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(root, { recursive: true })
  const planFile = path.join(root, 'plan.json')
  fs.writeFileSync(planFile, JSON.stringify({ version: 1, basis: plan.basis, shards: plan.shards }, null, 1) + '\n')
  const weightOf = new Map(specs.map((s) => [s.rel, s.weight]))
  const names = plan.shards.map((g, i) => `shard ${i + 1}/${count}`)

  const shards = plan.shards.map((group, i) => {
    const dir = path.join(root, String(i + 1))
    fs.mkdirSync(dir, { recursive: true })
    return {
      i,
      group,
      dir,
      junit: path.join(dir, 'junit.xml'),
      lcov: path.join(dir, 'lcov.info'),
      chunks: [], // { stream, text }
      stamps: [],
      pending: '',
      done: false,
      result: null,
    }
  })

  // Output: shard 1 streams live, the others are held and flushed in shard order as each earlier shard finishes.
  let current = 0
  const flushed = shards.map(() => 0)
  const write = (c) => (c.stream === 'stderr' ? err(c.text) : out(c.text))
  const pump = () => {
    while (current < shards.length) {
      const s = shards[current]
      while (flushed[current] < s.chunks.length) write(s.chunks[flushed[current]++])
      if (!s.done) return
      current++
      if (current < shards.length) out(header(current))
    }
  }
  const header = (i) =>
    `\n── ${names[i]}: ${shards[i].group.length} spec file(s), ${shards[i].group.reduce((a, r) => a + (weightOf.get(r) || 0), 0)} estimated test(s) ──\n`
  out(
    `brighttest: ${count} shards (${plan.basis} suite times), one engine each; the results are merged below\n` +
      header(0),
  )

  const argvBase = childArgv(argv)
  const runs = shards.map((s) => {
    const args = [
      deps.cli || CLI,
      ...argvBase,
      '--junit',
      s.junit,
      ...(coverage ? ['--lcov', s.lcov] : []),
      '--shard-plan',
      planFile,
      '--shard-index',
      String(s.i + 1),
    ]
    const t0 = now()
    const { done } = (deps.spawn || spawnTracked)(process.execPath, args, {
      guard: true,
      cwd: process.cwd(),
      onData: (text, stream) => {
        // the child's own JUnit file is a scratch file; the merged one is the user's
        if (stream === 'stdout')
          text = text.replace(/\n?JUnit report: [^\n]*[\\/]shards[\\/]\d+[\\/]junit\.xml\n/g, '\n')
        if (text === '') return
        s.chunks.push({ stream, text })
        if (stream === 'stdout') {
          const lines = (s.pending + text).split(/\r\n|\r|\n/)
          s.pending = lines.pop()
          for (const l of lines) s.stamps.push({ t: now(), text: l })
        }
        pump()
      },
    })
    return done.then((r) => {
      s.result = r
      s.done = true
      s.endT = now()
      s.wall = (s.endT - t0) / 1000
      pump()
    })
  })
  await Promise.all(runs)
  pump()

  // Results of every shard, by name.
  const codes = []
  let passed = 0
  let failed = 0
  let suites = 0
  const crashed = []
  for (const s of shards) {
    const r = s.result
    const text = s.chunks
      .filter((c) => c.stream === 'stdout')
      .map((c) => c.text)
      .join('')
    const m = TOTALS.exec(text)
    let code = r.error ? null : r.status
    if (r.signal) code = null
    const noJunit = !fs.existsSync(s.junit)
    if (code === null || (code !== 0 && !m && code !== 2 && code !== 3)) {
      crashed.push(
        `${names[s.i]} ${r.error ? `could not start (${r.error.message})` : r.signal ? `was killed by ${r.signal}` : `exited with code ${r.status} and no result`}`,
      )
      code = null
    }
    if (m) {
      passed += +m[1]
      failed += +m[2]
      if (m[3]) suites += +m[3]
    }
    s.code = code
    s.noJunit = noJunit
    codes.push(code)
  }

  // A failure or crash in shard 2 or later may come from the split: a spec that reads state an earlier spec left behind
  // (a Scene global, the registry) now runs without it. Shard 1 starts exactly like a one-process run, so its failures
  // are real. Run everything once in one process: that run is the verdict and writes the reports.
  const suspect = shards.filter((s) => s.i > 0 && (s.code === null || s.code === 1)).map((s) => names[s.i])
  if (suspect.length && !deps.noFallback) {
    out(`\n${'─'.repeat(56)}\n`)
    err(
      `  brighttest (${label}): ${suspect.join(', ')} failed; running every spec again in one process to tell real failures from effects of the split\n`,
    )
    const { done } = (deps.spawn || spawnTracked)(
      process.execPath,
      [deps.cli || CLI, ...withoutShards(argv), '--shards', '1'],
      { guard: true, cwd: process.cwd(), onData: (text, stream) => (stream === 'stderr' ? err(text) : out(text)) },
    )
    const r = await done
    fs.rmSync(root, { recursive: true, force: true })
    const code = r.error || r.signal ? 1 : r.status
    if (code === 0)
      err(
        `  brighttest (${label}): the one-process run passed, so the failures in ${suspect.join(', ')} came from the split: a spec depends on state an earlier spec leaves behind. Keep those specs together with "shardGroups" in brighttest.json (see the CLI reference), or run with --shards 1. This run's result is the one-process result.\n`,
      )
    else err(`  brighttest (${label}): the one-process run failed too, so the failures are not caused by the split\n`)
    return code
  }

  // Merged JUnit.
  let junitFailed = false
  if (opts.junit) {
    const parts = shards.map((s, i) =>
      fs.existsSync(s.junit)
        ? { xml: fs.readFileSync(s.junit, 'utf8') }
        : { missing: crashed.find((c) => c.startsWith(names[i])) || `${names[i]} wrote no JUnit file` },
    )
    try {
      fs.mkdirSync(path.dirname(path.resolve(opts.junit)), { recursive: true })
      fs.writeFileSync(path.resolve(opts.junit), mergeJunit(parts))
    } catch (e) {
      junitFailed = true
      err(`[brighttest ${label}] could not write --junit ${opts.junit}: ${e.message}\n`)
    }
  }

  // Merged LCOV and its table.
  let lcovFailed = false
  let lcovNote = ''
  let pct = null
  if (coverage) {
    const lcovPath = opts.lcov || 'coverage/lcov.info'
    const have = shards.map((s) => (fs.existsSync(s.lcov) ? fs.readFileSync(s.lcov, 'utf8') : null))
    if (have.every((t) => t !== null)) {
      const merged = mergeLcov(have)
      try {
        const dest = path.resolve(lcovPath)
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        fs.writeFileSync(dest, merged.text)
        lcovNote = `  LCOV: ${lcovPath}  (${merged.count} file record(s), merged from ${count} shards)\n`
        const { printCoverageTable } = require('./coverage-report')
        const tableOut = []
        const w = process.stdout.write
        // the table writes to stdout directly; route it through `out` so tests and ordering stay consistent
        process.stdout.write = (s) => (tableOut.push(String(s)), true)
        try {
          pct = printCoverageTable(merged.text, cfg, !!process.stdout.isTTY)
        } finally {
          process.stdout.write = w
        }
        out('\n' + tableOut.join(''))
      } catch (e) {
        lcovFailed = true
        err(`[brighttest ${label}] could not write --lcov ${lcovPath}: ${e.message}\n`)
      }
    } else {
      const lost = shards.filter((_, i) => have[i] === null).map((s) => names[s.i])
      err(`  brighttest (${label}): no merged LCOV: ${lost.join(', ')} wrote none\n`)
      lcovFailed = codes.every((c) => c === 0)
    }
  }

  // Recorded suite times for the next plan (only shards that finished their run).
  const secs = {}
  for (const s of shards) if (s.code === 0 || s.code === 1) Object.assign(secs, suiteSeconds(s.stamps, s.endT))
  if (Object.keys(secs).length) writeTimes(timesFile, lane, secs)

  // The totals, one failure line per bad shard, the verdict.
  const rule = '─'.repeat(56)
  out(`\n${rule}\n`)
  for (const c of crashed)
    err(
      `  brighttest (${label}): ${c}; its results are incomplete (${plan.shards[names.findIndex((x) => c.startsWith(x))].length} spec file(s))\n`,
    )
  for (const s of shards) {
    if (s.code !== 0 && s.code !== null) err(`  brighttest (${label}): ${names[s.i]} exited with code ${s.code}\n`)
  }
  out(
    `  brighttest (${label}, ${count} shards): ${passed} passed, ${failed} failed` +
      (suites ? ` · ${suites} suites` : '') +
      (pct != null ? ` · lines ${pct.toFixed(2)}%` : '') +
      '\n',
  )
  if (lcovNote) out(lcovNote)
  out(`${rule}\n`)
  fs.rmSync(root, { recursive: true, force: true })
  const code = mergeExit(codes)
  if (code !== 0) return code
  return lcovFailed || junitFailed ? 1 : 0
}

module.exports = {
  ShardConfigError,
  parseShards,
  autoShards,
  machine,
  specWeight,
  listSpecs,
  planContiguous,
  checkGroups,
  runOrder,
  atoms,
  planShards,
  withoutShards,
  shardExcludes,
  loadShard,
  mergeLcov,
  mergeJunit,
  mergeExit,
  childArgv,
  suiteSeconds,
  readTimes,
  writeTimes,
  runShards,
}
