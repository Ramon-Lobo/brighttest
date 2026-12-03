'use strict'
// Device-facing actions of `brighttest e2e screens`: `learn` (capture a screen map with arrow keys) and
// `check --host` (read-only recognition report). bin/cli.js only parses flags and dispatches here.
//
// Every dependency a test needs to fake goes through `deps`:
//   cwd, cfg, createDevice, acquireForLane, isTTY, ask(question) -> Promise<boolean>, signal, out(line), err(line)
// Exit codes: 0 ok | 2 usage or refusal | 3 invalid draft, map or validation failure | 75 device busy |
//             130 stopped with Ctrl-C (the partial draft is written first) | 1 unexpected error

const fs = require('fs')
const path = require('path')
const maps = require('./screen-maps')
const learnLib = require('./screen-learn')
const fg = require('./focus-graph')
const sg = require('./sgnodes')
const sel = require('./select')

const DEFAULT_LIBRARY = path.join('flows', 'screens')
const NAME = /^[a-z0-9][a-z0-9-]{0,47}$/
const READ_OPTS = { retries: 3, backoffMs: 150 }

function io(deps) {
  return {
    out: deps.out || ((l) => console.log(l)),
    err: deps.err || ((l) => console.error(l)),
  }
}

const usage = (say, msgs) => {
  for (const m of msgs) say.err(`[brighttest e2e screens] ${m}`)
  say.err('see: brighttest e2e screens --help')
  return 2
}

// First directory of the project's `e2e.screens` setting, else flows/screens.
function libraryDirs(cfg) {
  const v = cfg && cfg.e2e && cfg.e2e.screens
  const list = typeof v === 'string' ? [v] : Array.isArray(v) ? v : []
  const dirs = list.filter((x) => typeof x === 'string' && x)
  return dirs.length ? dirs : [DEFAULT_LIBRARY]
}

function parseKeys(text) {
  if (text === undefined) return { keys: undefined }
  const keys = String(text)
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean)
  if (!keys.length) return { error: '--keys needs at least one arrow key (Up, Down, Left, Right)' }
  const bad = keys.filter((k) => !maps.ARROWS.includes(k))
  if (bad.length) return { error: `--keys accepts arrow keys only (Up, Down, Left, Right), got ${bad.join(', ')}` }
  return { keys }
}

// The device as the learn engine sees it. The system dialog check reads the tree the engine just read (or the one
// preflight needs first, which is then handed to the engine so a dry run reads once).
function makeAdapter(device, appId) {
  const { blockingOverlay, READY_DEFAULTS } = require('./ready')
  let last = null
  let pending = null
  const adapter = {
    async readTree() {
      if (pending) {
        const t = pending
        pending = null
        return t
      }
      last = (await sg.fetchTree(device, READ_OPTS)).roots
      return last
    },
    async press(key) {
      await device.keypress(key)
    },
    async state() {
      const app = await device.activeApp().catch(() => null)
      if (!last) {
        last = (await sg.fetchTree(device, READ_OPTS)).roots
        pending = last
      }
      const appInFront = !!app && String(app.id) === String(appId)
      return { appInFront, dialog: blockingOverlay(last, READY_DEFAULTS) === 'system-dialog', crashed: false }
    },
  }
  return adapter
}

async function withDevice(o, deps, say, verb, fn) {
  const cfg = deps.cfg || null
  const run = require('./run')
  const cwd = deps.cwd || process.cwd()
  const dc = require('../device-command')
  const ambiguous = dc.ambiguousHostMessage({ host: o.host, cwd })
  if (ambiguous) return usage(say, [ambiguous])
  const { hosts, passwords } = run.parseTargets({ host: o.host, cwd })
  if (!hosts.length) {
    return usage(say, [
      'a device is required: --host <ip>, ROKU_HOST (environment or project .env), or one cached device (brighttest devices)',
    ])
  }
  const host = hosts[0]
  const password = passwords.get(host)
  const got = await (deps.acquireForLane || dc.acquireForLane)({
    cfg,
    opts: { as: o.as, purpose: o.purpose, wait: o.wait },
    host,
    password,
    purpose: o.purpose || verb,
    verb,
    hygiene: false, // no Home presses: the device stays on the screen it was put on
  })
  if (got.code != null) return got.code
  try {
    const device = (deps.createDevice || require('./ecp').createDevice)({ host, password })
    return await fn(device, host)
  } finally {
    if (got.lease) got.lease.release()
  }
}

const REFUSALS = {
  'app-not-in-front': 'the app is not in front (put the screen up on the device, or pass --app <id>)',
  'system-dialog': 'a system dialog is in front',
  'nothing-focused': 'nothing is focused on this screen',
  unnameable: 'no node on this screen has an id a map could refer to',
}

function printPlan(say, p, host, name) {
  say.out(`screen learn plan for "${name}" on ${host}`)
  say.out(`  screen label:     ${p.label || '(none)'}`)
  say.out(`  focused node:     ${p.focused}`)
  say.out(`  candidates:       ${p.candidates.length}`)
  say.out(`  match rule:       ${JSON.stringify(p.match)}`)
  say.out(`  keys:             ${p.keys.join(', ')}`)
  say.out(`  press budget:     ${p.budget}`)
}

function printDiff(say, diff) {
  const edge = (e) => `${e.from} ${e.key} -> ${JSON.stringify(e.to)}`
  say.out('diff against the existing map (this run vs the file):')
  if (diff.empty) say.out('  no differences')
  for (const e of diff.edges.added) say.out(`  added edge:    ${edge(e)}`)
  for (const e of diff.edges.changed) say.out(`  changed edge:  ${edge(e)} (was ${JSON.stringify(e.was)})`)
  for (const e of diff.edges.removed)
    say.out(`  not observed:  ${edge(e)} (the file's edge, not seen in this run; kept in the file)`)
  for (const c of diff.composites.added) say.out(`  added composite:    ${c.ref}`)
  for (const c of diff.composites.changed) say.out(`  changed composite:  ${c.ref}`)
  for (const c of diff.composites.removed)
    say.out(`  not observed:  composite ${c.ref} (the file's entry, not seen in this run; kept in the file)`)
  say.out('  An update keeps `complete`, provenance, match, ref and note as they are in the file.')
}

function printSummary(say, s) {
  say.out('summary:')
  say.out(`  nodes reached:       ${s.reached.length}`)
  say.out(
    `  nodes never reached: ${s.neverReached.length}${s.neverReached.length ? ` (${s.neverReached.join(', ')})` : ''}`,
  )
  say.out(`  exits:               ${s.exits}`)
  say.out(`  presses used:        ${s.presses}`)
  say.out(`  stop reason:         ${s.stopReason}`)
  if (s.error) say.out(`  error:               ${s.error}`)
  if (s.matchWeak) say.out('  note: no node stayed visible in every read; the match rule is weak, review it')
  for (const c of s.contradicted) say.out(`  contradicted: ${c.from} ${c.key} (was ${JSON.stringify(c.was)})`)
}

function defaultAsk(question) {
  return new Promise((resolve) => {
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stderr })
    rl.question(question, (a) => {
      rl.close()
      resolve(/^y(es)?$/i.test(String(a).trim()))
    })
  })
}

function writeFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

async function learn(args, o, deps = {}) {
  const say = io(deps)
  const cwd = deps.cwd || process.cwd()
  const errors = []
  for (const a of args) errors.push(`unexpected argument "${a}"`)
  if (!o.name) errors.push('learn needs --name <name> (lowercase letters, digits and dashes)')
  else if (!NAME.test(o.name)) errors.push(`--name "${o.name}" must be a slug: lowercase letters, digits and dashes`)
  const k = parseKeys(o.keys)
  if (k.error) errors.push(k.error)
  if (o.update && o.out)
    errors.push('--update and --out cannot be used together (--update writes to the file it names)')
  if (o.update && o.dryRun) errors.push('--update and --dry-run cannot be used together (a dry run presses nothing)')
  const budget = o.maxPresses === undefined ? learnLib.DEFAULTS.budget : o.maxPresses
  if (budget < 1 || budget > learnLib.MAX_BUDGET) errors.push(`--max-presses must be from 1 to ${learnLib.MAX_BUDGET}`)
  if (o.innerCap !== undefined && o.innerCap < 1) errors.push('--inner-cap must be at least 1')
  if (errors.length) return usage(say, errors)

  const isTTY = deps.isTTY === undefined ? !!(process.stdin.isTTY && process.stdout.isTTY) : deps.isTTY
  const outFile = o.update
    ? path.resolve(cwd, o.update)
    : o.out
      ? path.resolve(cwd, o.out)
      : path.resolve(cwd, libraryDirs(deps.cfg)[0], o.name + maps.FILE_SUFFIX)

  // Everything that can be refused is refused before the device is touched.
  let existing = null
  if (o.update) {
    if (!fs.existsSync(outFile)) return usage(say, [`no such file: ${o.update}`])
    const loaded = maps.loadMapFile(outFile)
    if (!loaded.map) {
      for (const f of loaded.findings) say.err(`${f.file}#${f.pointer}: ${f.severity} ${f.rule}: ${f.message}`)
      return 3
    }
    existing = loaded.map
  } else if (!o.dryRun && fs.existsSync(outFile) && !o.force) {
    return usage(say, [`${path.relative(cwd, outFile) || outFile} already exists; pass --force to overwrite it`])
  }
  if (!o.dryRun && !o.yes && !isTTY)
    return usage(say, ['learn presses arrow keys on the device: pass --yes to confirm without a terminal'])

  return withDevice(o, deps, say, 'e2e screens learn', async (device, host) => {
    const appId = o.app || 'dev'
    const adapter = makeAdapter(device, appId)
    const engineOpts = { name: o.name, keys: k.keys, budget, innerCap: o.innerCap }
    let p
    try {
      p = await learnLib.plan(adapter, engineOpts)
    } catch (e) {
      say.err(`[brighttest e2e screens] ${e.message}`)
      return e && e.code === 'CHANNEL_NOT_RUNNING' ? 2 : 1
    }
    if (p.refused) return usage(say, [`refusing to learn: ${REFUSALS[p.refused] || p.refused}`])
    printPlan(say, p, host, o.name)
    if (o.dryRun) {
      say.out('predicted edges (from geometry, not pressed):')
      if (!p.predicted.length) say.out('  none')
      for (const e of p.predicted) say.out(`  ${e.from} ${e.key} -> ${e.to}`)
      say.out('dry run: one tree read, no keys pressed')
      return 0
    }
    if (!o.yes) {
      const yes = await (deps.ask || defaultAsk)(`Press arrow keys on this screen (up to ${p.budget})? [y/N] `)
      if (!yes) {
        say.err('[brighttest e2e screens] not confirmed; no keys pressed')
        return 2
      }
    }

    // Ctrl-C stops the exploration (the device is put back first), then the partial draft is written.
    const ctl = new AbortController()
    const onSigint = () => ctl.abort()
    const signal = deps.signal || ctl.signal
    if (!deps.signal) process.once('SIGINT', onSigint)
    let r
    try {
      r = await learnLib.explore(adapter, { ...engineOpts, signal })
    } catch (e) {
      say.err(`[brighttest e2e screens] ${e.message}`)
      return 1
    } finally {
      process.removeListener('SIGINT', onSigint)
    }
    if (r.refused) return usage(say, [`refusing to learn: ${REFUSALS[r.refused] || r.refused}`])
    printSummary(say, r.summary)
    if (!r.validation.ok) {
      for (const f of r.validation.findings) say.err(`draft: ${f.severity} ${f.rule}: ${f.message}`)
      say.err('the draft is invalid; nothing was written')
      return 3
    }
    const stopCode = r.summary.stopReason === 'aborted' ? 130 : r.summary.stopReason === 'error' ? 1 : 0
    const partial = r.partial ? ' (partial: the run stopped before every node was tried)' : ''
    const where = path.relative(cwd, outFile) || outFile

    if (existing) {
      const merged = learnLib.mergeUpdate(existing, r.draft, { removeMissing: false })
      printDiff(say, merged.diff)
      if (!merged.validation.ok) {
        for (const f of merged.validation.findings) say.err(`merged map: ${f.severity} ${f.rule}: ${f.message}`)
        say.err('the merged map is invalid; nothing was written')
        return 3
      }
      if (!o.force) {
        say.out(`not written${partial}; pass --force to write the merge to ${where}`)
        return stopCode
      }
      writeFile(outFile, maps.serialize(merged.map))
      say.out(`updated ${where}${partial}`)
      return stopCode
    }
    writeFile(outFile, maps.serialize(r.draft))
    say.out(`wrote ${where}${partial}`)
    say.out('review it: rename aliases, prune the match rule, add refs, then run: brighttest e2e screens check')
    return stopCode
  })
}

// Refs a map uses: match, node aliases, composites and edge ends.
function refsOf(map) {
  const refs = new Set()
  const m = map.match || {}
  for (const r of m.present || []) refs.add(r)
  if (typeof m.focusWithin === 'string') refs.add(m.focusWithin)
  for (const r of Object.keys(map.nodes || {})) refs.add(r)
  for (const r of Object.keys(map.composites || {})) refs.add(r)
  for (const e of map.edges || []) {
    if (typeof e.from === 'string') refs.add(e.from)
    if (typeof e.to === 'string') refs.add(e.to)
  }
  return [...refs]
}

// One read-only tree read. Recognition here is the name match only: a map is recognised when its name equals
// the label of the focused screen (the id of the outermost visible id'd ancestor of the focused node). The full
// recognition (match rules) is not part of this report.
async function checkHost(args, o, deps = {}) {
  const say = io(deps)
  const cwd = deps.cwd || process.cwd()
  const entries = args.length ? args : libraryDirs(deps.cfg)
  const missing = entries.filter((p) => !fs.existsSync(path.resolve(cwd, p)))
  if (missing.length)
    return usage(
      say,
      missing.map((m) => `no such file or directory: ${m}`),
    )
  const lib = maps.loadLibrary(entries, { root: cwd })
  const errs = (lib.findings || []).filter((f) => f.severity === 'error')
  return withDevice(o, deps, say, 'e2e screens check', async (device, host) => {
    let roots
    try {
      roots = (await sg.fetchTree(device, READ_OPTS)).roots
    } catch (e) {
      say.err(`[brighttest e2e screens] ${e.message}`)
      return 2
    }
    const index = fg.indexTree(roots)
    const label = fg.screenLabel(index)
    const hit = lib.maps.find((m) => m.name === label) || null
    const unresolved = []
    if (hit) {
      for (const ref of refsOf(hit.map)) {
        const selector = hit.map.nodes && hit.map.nodes[ref] ? hit.map.nodes[ref] : { id: ref }
        let found
        try {
          found = sel.matchOne(roots, selector)
        } catch {
          found = null
        }
        if (!found) unresolved.push(ref)
      }
    }
    const report = {
      ok: errs.length === 0,
      host,
      screen: label,
      recognisedBy: 'name match only',
      map: hit ? hit.name : null,
      unresolvedRefs: unresolved,
      errors: errs,
    }
    if (o.json) say.out(JSON.stringify(report, null, 2))
    else {
      for (const f of errs) say.out(`${f.file}#${f.pointer}: ${f.severity} ${f.rule}: ${f.message}`)
      say.out(`screen on ${host}: ${label || '(nothing focused)'} (recognition: name match only)`)
      if (!hit) say.out('no map name matches this screen')
      else {
        say.out(`recognised by map: ${hit.name}`)
        if (!unresolved.length) say.out('every ref resolves on this screen')
        for (const r of unresolved) say.out(`  ref does not resolve: ${r}`)
      }
    }
    return errs.length ? 3 : 0
  })
}

module.exports = { learn, checkHost, parseKeys, libraryDirs }
