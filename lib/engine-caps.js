'use strict'
// Engine capability probe + `doctor --engines` support.
// Runs brs/probes/engine-caps with the resolved brs-cli (SceneGraph on), compares what the engine DOES with what
// its package metadata CLAIMS, and finds spec/component sources that rely on the non-device BRS-02 field.
const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')
const { engineFor, engineBin, diagnoseEngine, mismatchWarning } = require('./engines')
const { stripAnsi } = require('./rooibos-output')

// Capability probing deliberately still goes through the engine CLI (brs-cli), not lib/engine-run.js: it needs the
// engine's own identity and the SceneGraph extension, and does not read `deviceInfo`.
const PROBE_DIR = path.join(__dirname, '..', 'brs', 'probes', 'engine-caps')

// Human label per patch id the probe app reports.
const CAP_LABELS = {
  'BRS-01': 'invalid to scalar default',
  'BRS-02': 'Label.forceUpperCase',
  'BRS-03': 'Float element types',
  'BRS-04': 'loadDisplayMode case',
  'BRS-06': 'detached findNode',
  'BRS-07': '--device-data CLI flag',
  'BRS-08': 'CLI colorize cost guard',
  'BRS-09': 'RoFont binary-search ellipsis',
  'BRS-10': 'measuring canvas width 0 after EXIT',
  'BRS-11': 'lazy component environments',
  'BRS-12': 'O(1) Timer and Animation registries',
  'BRS-13': 'leftover registry (BrsLeftovers node)',
  'BRS-14': 'synchronous XMLHttpRequest via spawnSync (no zombie children)',
  'BRS-15': 'call-site receiver binding (no Callable.context)',
  'BRS-16': 'weak observer subscribers and WeakRef checkpoint per scene pass',
  'BRS-17': 'stopped Tasks released from the thread registry',
  'BRS-18': 'shared built-in methods per component class and one clock read per timer pass',
  'BRS-19': 'shared node method surface per node class',
  'BRS-20': 'node default field models kept on the class',
  'BRS-21': 'untouched default fields shared per node class',
  'BRS-24': 'one clock read per message port wait poll',
  'BRS-25': 'idle wait polls sleep briefly instead of spinning',
  'BRS-26': 'O(1) roMessagePort dequeue',
  'BRS-27': 'call signature matching without per-call temporaries',
  'BRS-29': 'component root m kept alive across nested calls',
  'BRS-28': 'per-isolate heap caps (app thread, coverage task, Task hosts)',
  'BRS-30': 'serve Task requests during the render thread frame wait',
  'BRS-31': 'file and line of what started each leftover (BrsLeftovers items)',
  'BRS-32': 'Task callFunc snapshot owned by the Task (no repeated release)',
  'BRS-33': 'serialization without copying shared class defaults',
  'BRS-34': 'Task render-queue posts delivered before the next field write',
  'BRS-35': 'Task out-of-memory ends the app; heap cap validation and flag warning',
  'BRS-36': 'lazy component setup keeps the caller location',
  'BRS-37': 'deserialized nodes rebuilt without copying kept defaults',
  'BRS-38': 'font field default node built on first use',
  'BRS-39': 'lazy font default built for the resolution it was created in',
  'BRS-40': 'no frame read-back or post when no host reads frames',
  'BRS-91': 'Sleep() and SwapBuffers pacing block instead of spinning a core',
  'BRS-92': 'mirrored Task field write not echoed back to its source thread',
  'BRS-93': 'frame-cap wait sleeps on a full Task fan-out slot instead of spinning',
  'BRS-94': 'unchanged field write does not stale the layout',
  'BRS-95': 'detached nodes released at a suite boundary (BrsLeftovers release)',
  'BRS-96': 'major GC hint at a suite boundary once many observing nodes are alive',
  'BRS-97': 'grid, list and target-group item components reused when the content is set again',
  'BRS-98':
    "leftover items carry the label they were created under; a child animation reports its container's start location",
  'RSG-TS':
    'SceneGraph internals the opt-in TypeScript host (--ts-host) relies on; checked at run time by lib/rsg2-host/sg-facade.js, not an engine patch',
  'BRS-99':
    'a node created with createObject("roSGNode") in a component or the Scene reports its creator as getParent()',
}

// CLI-level patches: they change brs-cli options and console output, not what a script run by the probe app can
// observe, so there is no runtime probe. They are checked from the stamp metadata only (probe column n/a).
// BRS-09/BRS-10 are RoFont timing/exit-path behaviour (ellipsis search cost, measuring after the host sets EXIT);
// they cannot be probed deterministically and safely from a script, so they are metadata-only too.
// BRS-11, BRS-12, BRS-14 to BRS-21, BRS-24 to BRS-27 and BRS-28 to BRS-30 and BRS-32 to BRS-36 are memory and CPU changes (lazy environments,
// registry costs, receiver binding, weak references, registry release, shared method tables and default fields, wait
// polling, port dequeue, call matching, component root lifetime, heap caps, Task serving and snapshots, post ordering, out-of-memory handling, caller
// locations): they keep script-visible
// behaviour the same, so a script cannot probe them either. BRS-37 to BRS-40 (node rebuild, lazy font defaults, frame
// skip) and BRS-91 (blocking Sleep) are CPU and memory changes of the same kind, as are BRS-92 to BRS-94 (no echoed
// mirror writes, no spin on a full fan-out slot, no layout stale mark for an unchanged write). BRS-95 and BRS-96 release
// detached nodes (and hint a GC) inside the BrsLeftovers hook at a suite boundary: they only run when --leftovers is not
// off, and a script cannot observe them. BRS-97 (item component reuse) is a memory and CPU change, and BRS-98 only
// adds fields to the leftovers report, so neither has a probe. BRS-99 (the creator becomes the parent of a node made
// with createObject("roSGNode")) is metadata-only as well.
const METADATA_ONLY = new Set([
  'RSG-TS',
  'BRS-07',
  'BRS-08',
  'BRS-09',
  'BRS-10',
  'BRS-11',
  'BRS-12',
  'BRS-14',
  'BRS-15',
  'BRS-16',
  'BRS-17',
  'BRS-18',
  'BRS-19',
  'BRS-20',
  'BRS-21',
  'BRS-24',
  'BRS-25',
  'BRS-26',
  'BRS-27',
  'BRS-29',
  'BRS-28',
  'BRS-30',
  'BRS-32',
  'BRS-33',
  'BRS-34',
  'BRS-35',
  'BRS-36',
  'BRS-37',
  'BRS-38',
  'BRS-39',
  'BRS-40',
  'BRS-91',
  'BRS-92',
  'BRS-93',
  'BRS-94',
  'BRS-95',
  'BRS-96',
  'BRS-97',
  'BRS-98',
  'BRS-99',
])

const NON_DEVICE_NOTE =
  'non-device behavior: a real Roku has no Label.forceUpperCase; this spec will not match the device'

// Run the probe app with the resolved brs-node. Returns { ok, caps: {id: 0|1}, ms, error? }.
function runProbe(cfg, opts = {}) {
  const t0 = Date.now()
  let cli
  try {
    cli = engineBin('brsNode', cfg, opts)
  } catch (e) {
    return { ok: false, caps: {}, ms: 0, error: e.message }
  }
  const res = spawnSync(process.execPath, [cli, '-r', '.', path.join('source', 'main.brs')], {
    cwd: PROBE_DIR,
    encoding: 'utf8',
    timeout: opts.timeoutMs || 30000,
    killSignal: 'SIGKILL',
  })
  const ms = Date.now() - t0
  if (res.error)
    return { ok: false, caps: {}, ms, error: res.error.code === 'ETIMEDOUT' ? 'probe timed out' : res.error.message }
  const caps = {}
  for (const raw of ((res.stdout || '') + (res.stderr || '')).split(/\r\n|\r|\n/)) {
    const m = stripAnsi(raw).match(/^\s*CAP\s+(\S+)\s+([01])\s*$/)
    if (m) caps[m[1]] = +m[2]
  }
  if (!Object.keys(caps).length) {
    const tail = ((res.stderr || '') + (res.stdout || '')).trim().split('\n').slice(-3).join(' | ')
    return { ok: false, caps, ms, error: `probe printed no CAP lines${tail ? ` (${tail})` : ''}` }
  }
  return { ok: true, caps, ms }
}

// Compare metadata (eng.caps, from the stamp or UPSTREAM_SINCE) with probe results. Every id either side knows
// about gets a row (CLI-level ids are metadata-only, never a mismatch). A claimed id the probe did not report counts as absent (probe has no evidence for it).
// An unstamped patched-named build has no metadata to contradict: its rows are informational only.
function compareCaps(eng, probe) {
  const metadataKnown = !(eng.flavor === 'patched' && !eng.stamp)
  const ids = [...new Set([...Object.keys(CAP_LABELS), ...eng.caps, ...Object.keys(probe.caps)])].sort()
  const rows = ids.map((id) => {
    const meta = eng.caps.includes(id)
    const cliOnly = METADATA_ONLY.has(id)
    const live = cliOnly ? null : probe.caps[id] === 1
    return {
      id,
      label: CAP_LABELS[id] || null,
      metadata: metadataKnown ? meta : null,
      probe: live,
      nonDevice: eng.nonDevice.includes(id) || id === 'BRS-02',
      mismatch: !cliOnly && metadataKnown && meta !== live,
    }
  })
  return { rows, metadataKnown, mismatches: rows.filter((r) => r.mismatch) }
}

const yn = (v) => (v === null ? 'n/a' : v ? 'yes' : 'absent')

// doctor --engines: returns the exit code. out/err are writers (tests); json prints a machine record.
function doctorEngines(
  cfg,
  { json = false, out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s), opts = {} } = {},
) {
  const brs = engineFor('brsNode', cfg, opts)
  const roo = engineFor('rooibos', cfg, opts)
  const probe = runProbe(cfg, opts)
  const cmp = probe.ok ? compareCaps(brs, probe) : { rows: [], metadataKnown: true, mismatches: [] }
  const code = probe.ok && !cmp.mismatches.length ? 0 : 1
  // A resolved copy whose version differs from the dependency is a warning only: it never changes the exit code.
  const versionWarnings = [brs, roo]
    .map((e) => ({ e, d: diagnoseEngine(e) }))
    .filter((x) => x.d.mismatch)
    .map((x) => ({
      kind: x.e.kind,
      name: x.e.name,
      version: x.e.version,
      pinned: x.d.pinned,
      dir: x.d.shownDir,
      text: mismatchWarning(x.e, x.d),
    }))
  if (json) {
    out(
      JSON.stringify(
        {
          brsNode: { name: brs.name, version: brs.version, flavor: brs.flavor },
          rooibos: { name: roo.name, version: roo.version, flavor: roo.flavor, caps: roo.caps },
          probe: { ok: probe.ok, ms: probe.ms, error: probe.error || null },
          metadataKnown: cmp.metadataKnown,
          caps: cmp.rows,
          mismatches: cmp.mismatches.map((r) => r.id),
          versionWarnings: versionWarnings.map(({ text, ...w }) => w),
          ok: code === 0,
        },
        null,
        2,
      ) + '\n',
    )
    return code
  }
  out(`brs-node: ${brs.name}@${brs.version}  flavor: ${brs.flavor}${brs.stamp ? '' : '  (no brighttest stamp)'}\n`)
  out(
    `rooibos:  ${roo.name}@${roo.version}  flavor: ${roo.flavor}${roo.caps.length ? `  caps: ${roo.caps.join(', ')}` : ''}\n\n`,
  )
  for (const w of versionWarnings) err(`${w.text}\n`)
  if (!probe.ok) {
    err(`engine-caps probe FAILED: ${probe.error}\n`)
    return 1
  }
  out(`${'cap'.padEnd(8)}${'metadata'.padEnd(10)}${'probe'.padEnd(8)}note\n`)
  for (const r of cmp.rows) {
    const notes = [
      r.label,
      r.nonDevice ? 'NON-DEVICE (brighttest convenience, not on a real Roku)' : null,
      r.mismatch ? 'MISMATCH' : null,
    ].filter(Boolean)
    out(`${r.id.padEnd(8)}${yn(r.metadata).padEnd(10)}${yn(r.probe).padEnd(8)}${notes.join('; ')}\n`)
  }
  out('\n')
  if (!cmp.metadataKnown)
    out(
      'note: this engine has no brighttest stamp, so metadata cannot be compared; the probe column is the evidence.\n',
    )
  if (cmp.mismatches.length) {
    for (const r of cmp.mismatches)
      err(`engine-caps MISMATCH ${r.id}: metadata says ${yn(r.metadata)}, probe says ${yn(r.probe)}\n`)
    err('A patch was lost or added without updating the stamp. Reinstall the engine or fix package.json#brighttest.\n')
    return 1
  }
  out(`probe: ok (${probe.ms} ms); metadata and probe agree\n`)
  return 0
}

// Find `forceUpperCase` use in project sources. Returns [{ file (rootDir-relative), line }].
function findForceUpperCaseUse(rootDir, stagingDir) {
  const hits = []
  const skip = new Set(['node_modules', '.git', 'out', 'build', 'dist', 'coverage'])
  const exts = new Set(['.brs', '.bs', '.xml'])
  ;(function walk(dir) {
    let ents
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of ents) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (skip.has(e.name) || e.name.startsWith('.') || (stagingDir && path.resolve(p) === path.resolve(stagingDir)))
          continue
        walk(p)
      } else if (exts.has(path.extname(e.name))) {
        let text
        try {
          text = fs.readFileSync(p, 'utf8')
        } catch {
          continue
        }
        text.split(/\r\n|\r|\n/).forEach((l, i) => {
          if (/forceUpperCase/i.test(l))
            hits.push({ file: path.relative(rootDir, p).split(path.sep).join('/'), line: i + 1 })
        })
      }
    }
  })(rootDir)
  return hits
}

// Run-time warning lines (stderr) when the resolved brs-node HAS BRS-02 and the project uses the field.
// Stock engines lack the field, so no warning there. Returns the lines (also written via err).
function warnNonDeviceUse(cfg, { err = (s) => process.stderr.write(s), opts = {} } = {}) {
  let eng
  try {
    eng = engineFor('brsNode', cfg, opts)
  } catch {
    return []
  }
  if (!eng.caps.includes('BRS-02')) return []
  const lines = findForceUpperCaseUse(cfg.rootDir, cfg.stagingDir).map(
    (h) => `nondevice-field: Label.forceUpperCase used in ${h.file}:${h.line} (${NON_DEVICE_NOTE})`,
  )
  for (const l of lines) err(`${l}\n`)
  return lines
}

module.exports = {
  PROBE_DIR,
  CAP_LABELS,
  METADATA_ONLY,
  NON_DEVICE_NOTE,
  runProbe,
  compareCaps,
  doctorEngines,
  findForceUpperCaseUse,
  warnNonDeviceUse,
}
