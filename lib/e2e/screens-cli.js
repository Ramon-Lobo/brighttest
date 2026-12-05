'use strict'
// Device-facing actions of `brighttest e2e screens`: `learn` (capture a screen map with arrow keys) and
// `check --host` (read-only recognition report). bin/cli.js only parses flags and dispatches here.
//
// Every dependency a test needs to fake goes through `deps`:
//   cwd, cfg, createDevice, acquireForLane, isTTY, ask(question) -> Promise<boolean>, signal, out(line), err(line)
// Exit codes: 0 ok | 2 usage or refusal | 3 invalid draft, map or validation failure | 75 device busy |
//             130 stopped with Ctrl-C (the partial draft is written first) | 1 unexpected error or abnormal stop

const fs = require('fs')
const path = require('path')
const maps = require('./screen-maps')
const learnLib = require('./screen-learn')
const fg = require('./focus-graph')
const sg = require('./sgnodes')
const sel = require('./select')
const registry = require('../lease/registry')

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

// The project's `e2e.screens` entries (folders or map files), else flows/screens.
function libraryDirs(cfg) {
  const v = cfg && cfg.e2e && cfg.e2e.screens
  const list = typeof v === 'string' ? [v] : Array.isArray(v) ? v : []
  const dirs = list.filter((x) => typeof x === 'string' && x)
  return dirs.length ? dirs : [DEFAULT_LIBRARY]
}

const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

// Where a new map goes: the first entry that is a folder, else the first entry that is not a map file (it will be
// created), else flows/screens.
function outputDir(cfg, cwd) {
  const entries = libraryDirs(cfg)
  const dir = entries.find((e) => isDir(path.resolve(cwd, e))) || entries.find((e) => !e.endsWith(maps.FILE_SUFFIX))
  return dir || DEFAULT_LIBRARY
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

async function withDevice(o, deps, say, verb, fn, hygiene = false) {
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
    hygiene, // plain learn and check: no Home presses, the device stays on the screen it was put on
  })
  if (got.code != null) return got.code
  try {
    const device = (deps.createDevice || require('./ecp').createDevice)({ host, password })
    return await fn(device, host, got.lease)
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

function printPlan(say, p, host, name, derived, via) {
  say.out(`screen learn plan for "${name}" on ${host}`)
  if (derived) say.out("  name:             the screen's outer node id (pass --name to choose another)")
  say.out(`  screen label:     ${p.label || '(none)'}`)
  say.out(`  focused node:     ${p.focused}`)
  say.out(`  candidates:       ${p.candidates.length}`)
  say.out(`  match rule:       ${JSON.stringify(p.match)}`)
  say.out(`  keys:             ${p.keys.join(', ')}`)
  say.out(`  press budget:     ${p.budget}`)
  if (via) say.out(`  reached via:      ${via}`)
}

function printDiff(say, diff, draft) {
  const edge = (e) => `${e.from} ${e.key} -> ${JSON.stringify(e.to)}`
  // The merge drops a file edge the run saw wrap (a key that stays on the same node); every other unobserved edge stays.
  const wrapped = new Set()
  for (const [ref, c] of Object.entries((draft && draft.composites) || {}))
    for (const key of (c && c.wrap) || []) wrapped.add(`${ref}|${key}`)
  say.out('diff against the existing map (this run vs the file):')
  if (diff.empty) say.out('  no differences')
  for (const e of diff.edges.added) say.out(`  added edge:    ${edge(e)}`)
  for (const e of diff.edges.changed) say.out(`  changed edge:  ${edge(e)} (was ${JSON.stringify(e.was)})`)
  for (const e of diff.edges.removed) {
    if (wrapped.has(`${e.from}|${e.key}`))
      say.out(`  dropped edge:  ${edge(e)} (this run saw ${e.key} wrap on ${e.from}, so the merge drops it)`)
    else say.out(`  not observed:  ${edge(e)} (the file's edge, not seen in this run; kept in the file)`)
  }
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
  if (s.returnedToStart)
    say.out(`  returned to start:   ${s.returnedToStart}${s.returnNote ? ` (${s.returnNote})` : ''}`)
  say.out(`  draft complete:      ${s.complete ? 'yes' : 'no'}`)
  if (s.error) say.out(`  error:               ${s.error}`)
  if (s.matchWeak) say.out('  note: no node stayed visible in every read; the match rule is weak, review it')
  for (const c of s.contradicted) say.out(`  contradicted: ${c.from} ${c.key} (was ${JSON.stringify(c.was)})`)
}

// One y/N answer. Ctrl-C and end of input (a closed terminal) count as "no".
function defaultAsk(question, { input = process.stdin, output = process.stderr } = {}) {
  return new Promise((resolve) => {
    const rl = require('readline').createInterface({ input, output })
    let done = false
    const finish = (yes) => {
      if (done) return
      done = true
      resolve(yes)
    }
    rl.on('close', () => finish(false))
    rl.on('SIGINT', () => rl.close())
    rl.question(question, (a) => {
      finish(/^y(es)?$/i.test(String(a).trim()))
      rl.close()
    })
  })
}

// Write `text` to `file` without ever leaving a half-written file. Without `overwrite` an existing file is never
// replaced, even one created while the exploration ran (the temp file is hard-linked into place, which fails when
// the target exists).
function writeAtomic(file, text, overwrite) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`)
  fs.writeFileSync(tmp, text, { flag: 'wx' })
  try {
    if (overwrite) fs.renameSync(tmp, file)
    else {
      try {
        fs.linkSync(tmp, file)
      } catch (e) {
        if (e.code === 'EEXIST') throw Object.assign(e, { targetExists: true })
        if (fs.existsSync(file)) throw Object.assign(new Error('file exists'), { targetExists: true })
        fs.renameSync(tmp, file) // a file system without hard links
        return
      }
      fs.unlinkSync(tmp)
    }
  } catch (e) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* already gone */
    }
    throw e
  }
}

// Write the result; when that fails the exploration is not lost: the text goes to a temp file, or to stdout.
function saveResult(say, file, text, overwrite, where, stop = 0) {
  try {
    writeAtomic(file, text, overwrite)
    return null
  } catch (e) {
    const why = e && e.targetExists ? `${where} was created meanwhile; pass --force to overwrite it` : e.message
    say.err(`[brighttest e2e screens] could not write ${where}: ${why}`)
    let rescue
    try {
      rescue = path.join(fs.mkdtempSync(path.join(require('os').tmpdir(), 'brighttest-screen-')), path.basename(file))
      fs.writeFileSync(rescue, text)
      say.err(`[brighttest e2e screens] the draft was saved to ${rescue}`)
    } catch {
      say.err('[brighttest e2e screens] the draft follows on stdout')
      say.out(text)
    }
    return stop !== 0 ? stop : e && e.targetExists ? 2 : 1
  }
}

// Exit code of a run that wrote its draft: complete or budget-limited runs are fine, Ctrl-C is 130, every other
// stop (a lost screen, the app leaving, a dialog, a crash, an error) is 1.
const OK_STOPS = new Set(['exhausted', 'budget', 'wall-clock', 'unreachable'])
const stopCode = (reason) => (OK_STOPS.has(reason) ? 0 : reason === 'aborted' ? 130 : 1)

// A path as printed: relative to the working directory, with forward slashes on every platform.
const shown = (cwd, file) => (path.relative(cwd, file) || file).split(path.sep).join('/')

const hostError = (o) =>
  o.host !== undefined && !String(o.host).trim() ? '--host needs an address (got an empty value)' : null

async function learn(args, o, deps = {}) {
  const say = io(deps)
  const cwd = deps.cwd || process.cwd()
  const errors = []
  for (const a of args) errors.push(`unexpected argument "${a}"`)
  if (o.name && !NAME.test(o.name))
    errors.push(`--name "${o.name}" must be a slug: lowercase letters, digits and dashes`)
  const k = parseKeys(o.keys)
  if (k.error) errors.push(k.error)
  if (hostError(o)) errors.push(hostError(o))
  if (o.via !== undefined && !String(o.via).trim()) errors.push('--via needs a flow file (got an empty value)')
  if (o.update && o.out)
    errors.push('--update and --out cannot be used together (--update writes to the file it names)')
  if (o.update && o.dryRun) errors.push('--update and --dry-run cannot be used together (a dry run presses nothing)')
  const budget = o.maxPresses === undefined ? learnLib.DEFAULTS.budget : o.maxPresses
  if (budget < 1 || budget > learnLib.MAX_BUDGET) errors.push(`--max-presses must be from 1 to ${learnLib.MAX_BUDGET}`)
  if (o.innerCap !== undefined && o.innerCap < 1) errors.push('--inner-cap must be at least 1')
  if (errors.length) return usage(say, errors)

  const isTTY = deps.isTTY === undefined ? !!(process.stdin.isTTY && process.stdout.isTTY) : deps.isTTY
  let appId = o.app || 'dev'
  const engineOpts = { name: o.name, keys: k.keys, budget, innerCap: o.innerCap }
  let outFile = null
  let where = null
  let existing = null

  // Everything that can be refused is refused before the device is touched. Without --name the name is the
  // screen's outer node id, which is only known after the first read, so then the same checks run right after it
  // (still before the first key press).
  function prepare(name) {
    outFile = o.update
      ? path.resolve(cwd, o.update)
      : o.out
        ? path.resolve(cwd, o.out)
        : path.resolve(cwd, outputDir(deps.cfg, cwd), name + maps.FILE_SUFFIX)
    where = shown(cwd, outFile)
    if (o.update) {
      if (!fs.existsSync(outFile)) return usage(say, [`no such file: ${o.update}`])
      const loaded = maps.loadMapFile(outFile)
      if (!loaded.map) {
        for (const f of loaded.findings) say.err(`${f.file}#${f.pointer}: ${f.severity} ${f.rule}: ${f.message}`)
        return 3
      }
      name = name || loaded.map.name // with --update and no --name, the file's own name
      if (loaded.map.name !== name)
        return usage(say, [`--update file is the map "${loaded.map.name}", not "${name}" (--name must match)`])
      existing = loaded.map
    } else if (!o.dryRun && fs.existsSync(outFile) && !o.force) {
      return usage(say, [`${shown(cwd, outFile)} already exists; pass --force to overwrite it`])
    }
    if (!o.dryRun) {
      const dir = path.dirname(outFile)
      try {
        fs.mkdirSync(dir, { recursive: true })
        fs.accessSync(dir, fs.constants.W_OK)
      } catch (e) {
        return usage(say, [`cannot write to ${shown(cwd, dir)}: ${e.code || e.message}`])
      }
    }
    // another map in the library with this name would make name matching ambiguous
    const clash = siblingMaps(outFile, deps.cfg, cwd).find((m) => m.map.name === name)
    if (clash && !o.dryRun && !o.force)
      return usage(say, [
        `${shown(cwd, clash.file)} is already a map named "${name}"; choose another --name, or pass --force to write a second map with that name`,
      ])
    if (clash)
      say.err(
        `[brighttest e2e screens] warning: ${shown(cwd, clash.file)} is also a map named "${name}"${o.dryRun ? ' (a real run refuses without --force)' : ' (--force)'}`,
      )
    engineOpts.name = name
    return null
  }
  // --via: the flow is loaded and checked before anything else (no device call on a refusal)
  let via = null
  if (o.via !== undefined) {
    via = require('./via-flow').prepareVia(o.via, { cfg: deps.cfg, cwd })
    if (!via.ok) return usage(say, via.errors)
    appId = o.app || via.appId || 'dev'
  }
  const viaShown = via ? shown(cwd, via.file) : null
  let derived = false
  if (o.name || o.update) {
    const refused = prepare(o.name)
    if (refused !== null) return refused
  }
  if (!o.dryRun && !o.yes && !isTTY)
    return usage(say, ['learn presses arrow keys on the device: pass --yes to confirm without a terminal'])

  // The first Ctrl-C aborts `signal` and keeps the lease until the draft is written; a second one gives up at once.
  // The process-wide handler must not release the lease before the run has stopped (deferSigint).
  function openWindow(lease) {
    const ctl = new AbortController()
    let hits = 0
    const onSigint = () => {
      if (++hits === 1) return ctl.abort()
      try {
        if (lease) lease.release('signal')
      } catch {
        /* best-effort */
      }
      process.exit(130)
    }
    let undefer = () => {}
    if (!deps.signal) {
      process.on('SIGINT', onSigint)
      if (lease && registry.deferSigint) undefer = registry.deferSigint(lease)
    }
    return {
      signal: deps.signal || ctl.signal,
      close() {
        process.removeListener('SIGINT', onSigint)
        undefer()
      },
    }
  }

  // Ctrl-C stops the exploration (the device is put back first), then the partial draft is written. With --via the
  // Ctrl-C window opens before the flow and covers it too (`win`, see openWindow).
  async function explorePhase(adapter, lease, approved, win = null) {
    if (approved) {
      // the retake after the prompt: it must still be the screen the person approved
      let again
      try {
        again = await learnLib.plan(adapter, engineOpts)
      } catch (e) {
        say.err(`[brighttest e2e screens] ${e.message}`)
        return 1
      }
      if (again.refused) return usage(say, [`refusing to learn: ${REFUSALS[again.refused] || again.refused}`])
      if (again.label !== approved.label || again.focused !== approved.focused)
        return usage(say, ['the screen changed while the question waited; run learn again'])
    }
    const own = win || openWindow(lease)
    let r
    try {
      r = await learnLib.explore(adapter, { ...engineOpts, signal: own.signal })
    } catch (e) {
      say.err(`[brighttest e2e screens] ${e.message}`)
      return 1
    } finally {
      if (!win) own.close()
    }
    // the checks run again here, on a fresh read, before the first press
    if (r.refused) return usage(say, [`refusing to learn: ${REFUSALS[r.refused] || r.refused}`])
    printSummary(say, r.summary)
    if (!r.validation.ok) {
      for (const f of r.validation.findings) say.err(`draft: ${f.severity} ${f.rule}: ${f.message}`)
      say.err('the draft is invalid; nothing was written')
      return 3
    }
    const twin = siblingMaps(outFile, deps.cfg, cwd).find((m) =>
      sameMatch(m.map.match, existing ? existing.match : r.draft.match),
    )
    if (twin)
      say.err(
        `[brighttest e2e screens] warning: the match rule of "${engineOpts.name}" is identical to the one in ${shown(cwd, twin.file)} ("${twin.map.name}"); both maps would match the same screens, so tighten one of the match rules`,
      )
    const code = stopCode(r.summary.stopReason)
    const partial = r.partial ? ' (partial: the run stopped before every node was tried)' : ''
    if (code === 1)
      say.err(`[brighttest e2e screens] the run stopped abnormally (${r.summary.stopReason}); the draft is partial`)

    if (via && !existing) {
      // the capture engine does not know about --via: record how the screen was reached, and check the draft again
      r.draft.provenance = { ...(r.draft.provenance || {}), createdFrom: `via ${via.rel}` }
      const again = maps.validateMap(r.draft)
      if (!again.ok) {
        for (const f of again.findings) say.err(`draft: ${f.severity} ${f.rule}: ${f.message}`)
        say.err('the draft is invalid; nothing was written')
        return 3
      }
    }
    if (existing) {
      const merged = learnLib.mergeUpdate(existing, r.draft, { removeMissing: false })
      printDiff(say, merged.diff, r.draft)
      if (!merged.validation.ok) {
        for (const f of merged.validation.findings) say.err(`merged map: ${f.severity} ${f.rule}: ${f.message}`)
        say.err('the merged map is invalid; nothing was written')
        return 3
      }
      if (!o.force) {
        say.out(`not written${partial}; pass --force to write the merge to ${where}`)
        return code
      }
      const failed = saveResult(say, outFile, maps.serialize(merged.map), true, where, code)
      if (failed) return failed
      say.out(`updated ${where}${partial}`)
      return code
    }
    const failed = saveResult(say, outFile, maps.serialize(r.draft), !!o.force, where, code)
    if (failed) return failed
    say.out(`wrote ${where}${partial}`)
    say.out('review it: rename aliases, prune the match rule, add refs, then run: brighttest e2e screens check')
    return code
  }

  // --via: one question before the lease, then one lease window (Home hygiene first) from the flow to the draft.
  if (via && !o.dryRun && !o.yes) {
    const q = `Run ${viaShown} (${via.steps} step${via.steps === 1 ? '' : 's'}; it presses the keys it lists), then press arrow keys on the screen it reaches (up to ${budget})? [y/N] `
    if (!(await (deps.ask || defaultAsk)(q))) {
      say.err('[brighttest e2e screens] not confirmed; no keys pressed')
      return 2
    }
  }

  let approvedPlan = null
  // Plain learn holds the lease while the device is read and while it is driven, not while a person answers the
  // prompt. With --via the question came first and the lease is held from the flow to the end of the capture.
  const first = await withDevice(
    via ? { ...o, purpose: o.purpose || `e2e screens learn --via ${viaShown}` } : o,
    deps,
    say,
    'e2e screens learn',
    async (device, host, lease) => {
      let win = null
      try {
        if (via) {
          win = openWindow(lease)
          const res = await require('./via-flow').runVia(via, {
            device,
            cfg: deps.cfg,
            signal: win.signal,
            write: (t) => say.out(String(t).replace(/\n$/, '')),
            c: require('../reporter').palette(false),
            app: o.app,
          })
          if (res.aborted) {
            say.err('[brighttest e2e screens] stopped with Ctrl-C during the --via flow; nothing learned')
            return 130
          }
          if (res.skipped)
            return usage(say, [`refusing to learn: the --via flow's requires is not met (${res.skipped})`])
          if (!res.ok) {
            const f = res.failure
            say.err(`[brighttest e2e screens] the --via flow failed at step ${f.step}: ${f.message}; nothing learned`)
            return 1
          }
        }
        const adapter = makeAdapter(device, appId)
        let p
        try {
          p = await learnLib.plan(adapter, engineOpts)
        } catch (e) {
          say.err(`[brighttest e2e screens] ${e.message}`)
          return e && e.code === 'CHANNEL_NOT_RUNNING' ? 2 : 1
        }
        if (p.refused) return usage(say, [`refusing to learn: ${REFUSALS[p.refused] || p.refused}`])
        if (!engineOpts.name) {
          if (!p.label || !NAME.test(p.label))
            return usage(say, [
              p.label
                ? `the screen's outer node id "${p.label}" is not a valid map name (lowercase letters, digits and dashes); pass --name <name>`
                : 'no node above the focused one has an id to name the map after; pass --name <name>',
            ])
          derived = true
          const refused = prepare(p.label)
          if (refused !== null) return refused
        }
        printPlan(
          say,
          p,
          host,
          engineOpts.name,
          derived,
          via ? `${viaShown} (${via.steps} step${via.steps === 1 ? '' : 's'})` : null,
        )
        if (o.dryRun) {
          say.out('predicted edges (from geometry, not pressed):')
          if (!p.predicted.length) say.out('  none')
          for (const e of p.predicted) say.out(`  ${e.from} ${e.key} -> ${e.to}`)
          say.out(
            via
              ? 'dry run: the --via flow ran, no exploration keys pressed'
              : 'dry run: one tree read, no keys pressed',
          )
          if (win && win.signal.aborted) return 130
          return 0
        }
        if (via && win.signal.aborted) return 130
        if (o.yes || via) return await explorePhase(adapter, lease, null, win)
        approvedPlan = { label: p.label, focused: p.focused }
        return null
      } finally {
        if (win) win.close()
      }
    },
    !!via,
  )
  if (first !== null) return first
  const yes = await (deps.ask || defaultAsk)(`Press arrow keys on this screen (up to ${budget})? [y/N] `)
  if (!yes) {
    say.err('[brighttest e2e screens] not confirmed; no keys pressed')
    return 2
  }
  // Retake the lease with a new adapter: the app, dialog and focus are read again before the first press.
  return withDevice(o, deps, say, 'e2e screens learn', (device, host, lease) =>
    explorePhase(makeAdapter(device, appId), lease, approvedPlan),
  )
}

// The same file reached by another path (a symlink, another case on a case-insensitive disk, ./ or ..): compare
// what the file system says, and the path text only when a file cannot be read.
function sameFile(a, b) {
  try {
    const x = fs.statSync(a, { bigint: true })
    const y = fs.statSync(b, { bigint: true })
    return x.dev === y.dev && x.ino === y.ino
  } catch {
    return path.resolve(a) === path.resolve(b)
  }
}

// The other valid maps in the library a map is written to: the target folder and every `e2e.screens` entry
// (folders are read one level deep). The map file being written is left out.
function siblingMaps(outFile, cfg, cwd) {
  const files = new Set()
  const addDir = (dir) => {
    let names
    try {
      names = fs.readdirSync(dir).sort()
    } catch {
      return
    }
    for (const n of names) if (n.endsWith(maps.FILE_SUFFIX)) files.add(path.join(dir, n))
  }
  addDir(path.dirname(outFile))
  for (const e of libraryDirs(cfg)) {
    const abs = path.resolve(cwd, e)
    if (isDir(abs)) addDir(abs)
    else if (e.endsWith(maps.FILE_SUFFIX)) files.add(abs)
  }
  const out = []
  for (const file of files) {
    if (sameFile(file, outFile)) continue
    const loaded = maps.loadMapFile(file)
    if (loaded.map) out.push({ file, map: loaded.map })
  }
  return out
}

// Two match rules are identical when they list the same refs (order and repeats do not matter) and the same
// absent refs and the same focusWithin.
function sameMatch(a, b) {
  const set = (l) => [...new Set(l || [])].sort()
  const key = (m) => JSON.stringify([set(m && m.present), set(m && m.absent), (m && m.focusWithin) || null])
  return key(a) === key(b)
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
  if (hostError(o)) return usage(say, [hostError(o)])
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
      return e && e.code === 'CHANNEL_NOT_RUNNING' ? 2 : 1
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

module.exports = { learn, checkHost, parseKeys, libraryDirs, outputDir, defaultAsk, stopCode, printDiff }
