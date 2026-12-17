'use strict'
const coverageHeadless = require('./coverage-headless')
const device = require('./device')
const { laneFailures, parseSummary, treeCases } = require('./reporter')
const { stripAnsi, sameName, parseEngineOutput } = require('./rooibos-output')
const { findNodeSpecs, findNetSpecs, findMediaSpecs } = require('./config')

// Parse stock-Rooibos console output into a map of "suite | group | test" -> pass(boolean).
// Both the headless --coverage lane and the device lane use the same Rooibos reporter, so the keys
// line up and can be diffed directly.
// Rooibos pads the `<<<< END It:` marker to a fixed width, so a long test name cuts the marker to `name...<<` with no
// `(PASS|FAIL)`. Such a case is named from its `It:` start marker (which keeps the full name) and takes its verdict
// from the failures in the report tree (no failure listed: it passed; no report at all: the run ended early, so it
// failed). Two cases with the same key (the same name twice in one describe) get a `#2`, `#3`... suffix in run order
// so neither overwrites the other.
function parseRooibosCases(output) {
  const found = []
  let suite = '',
    group = '',
    started = null
  for (const rawLine of output.split(/\r\n|\r|\n/)) {
    // Strip ANSI color escapes: the headless (brs-engine) lane colorizes interpolated values
    // (true/false/numbers) in test names, but the real-device telnet output is plain — so the same
    // test would key differently per lane and show as unmatched. Normalize both to plain text.
    const raw = stripAnsi(rawLine)
    const line = raw.replace(/[>=<]+\s*$/, '').trimEnd()
    let m = line.match(/^\s*>\s*SUITE:\s*(.+)$/)
    if (m) {
      suite = m[1].trim()
      group = ''
      continue
    }
    m = line.match(/Describe:\s*(.+)$/)
    if (m) {
      group = m[1].trim()
      continue
    }
    m = raw.match(/^\s*>{6}\s*It:\s*(.+?)\s*>{2,}\s*$/)
    if (m) {
      started = m[1].trim()
      continue
    }
    m = raw.match(/<<<<\s*END It:\s+(.+?)\s*[<>=]*\s*$/)
    if (!m) continue
    const done = m[1].match(/^(.+?)\s+\((PASS|FAIL|CRASH)\)$/)
    const name = (started || (done ? done[1] : m[1].replace(/\s*\(?[A-Z]*\.{0,3}\)?$/, ''))).trim()
    found.push({ key: `${suite} | ${group} | ${name}`, name, status: done ? done[2] : null })
    started = null
  }
  return settleCaseMap(found, output)
}

function settleCaseMap(found, output) {
  const parsed = parseEngineOutput(output)
  const failures = parsed.failures.slice()
  const cases = new Map()
  const seen = new Map()
  for (const f of found) {
    let pass
    if (f.status) pass = f.status === 'PASS'
    else {
      const i = failures.findIndex((x) => sameName(x.name, f.name))
      if (i >= 0) failures.splice(i, 1)
      pass = i < 0 && parsed.summary != null
    }
    const n = (seen.get(f.key) || 0) + 1
    seen.set(f.key, n)
    cases.set(n === 1 ? f.key : `${f.key} #${n}`, pass)
  }
  return cases
}

// Pure diff of two parsed case maps. BTNet_ / BTMedia_ suites are headless-only by design (never run on the
// device): classified separately from the unexpected headless-only cases.
function diffCases(headlessCases, deviceCases, { netSuites = new Set(), mediaSuites = new Set() } = {}) {
  const agree = []
  const diverge = []
  const deviceOnly = []
  for (const [key, devPass] of deviceCases) {
    if (headlessCases.has(key)) {
      const hlPass = headlessCases.get(key)
      if (hlPass === devPass) agree.push(key)
      else diverge.push({ key, hlPass, devPass })
    } else {
      deviceOnly.push(key) // excluded headless (e.g. @deviceOnly) or a suite that did not complete headless
    }
  }
  const suiteOf = (k) => k.split(' | ')[0]
  const netOnly = [...headlessCases.keys()].filter((k) => !deviceCases.has(k) && netSuites.has(suiteOf(k)))
  const mediaOnly = [...headlessCases.keys()].filter(
    (k) => !deviceCases.has(k) && !netOnly.includes(k) && mediaSuites.has(suiteOf(k)),
  )
  const headlessOnly = [...headlessCases.keys()].filter(
    (k) => !deviceCases.has(k) && !netOnly.includes(k) && !mediaOnly.includes(k),
  )
  return { agree, diverge, deviceOnly, netOnly, mediaOnly, headlessOnly }
}

// Completeness of the headless leg, with the same rules the scene lane applies (coverage-headless report()): a kill
// reason, a child that died on a signal or non-zero exit before the Shutdown marker, or fewer tests run than the
// summary declared. Returns a list of reasons; empty means the leg is complete. Pure.
function headlessLegProblems(leg) {
  const out = String((leg && leg.output) || '')
  const problems = []
  if (leg && leg.killReason) problems.push(`headless run was stopped (${leg.killReason})`)
  const exit = leg && leg.exit
  if (exit && !/\[Rooibos Shutdown\]/.test(out) && (exit.signal || (exit.code != null && exit.code !== 0))) {
    problems.push(
      exit.signal ? `headless process killed by ${exit.signal}` : `headless process exited with code ${exit.code}`,
    )
  }
  const summary = parseSummary(out)
  if (summary) {
    const ran = Math.max(
      parseRooibosCases(out).size,
      summary.passed + summary.failed + summary.crashed + summary.ignored,
      treeCases(out).length,
    )
    if (ran < summary.total) problems.push(`headless: ${ran} of ${summary.total} declared tests ran`)
  }
  return problems
}

// The device leg is complete only when Rooibos printed its result line.
function deviceLegProblems(leg) {
  const out = String((leg && leg.output) || '')
  return /\[Rooibos Result\]/.test(out) ? [] : ['device run printed no [Rooibos Result]']
}

// Cross-check lane: run every suite BOTH headless (--coverage runner) and on the device, then diff the
// overlap to surface simulator-vs-device fidelity divergence. With the rooibos-roku promises patch,
// @SGNode node suites now run in BOTH lanes, so they're cross-checked too; anything that still runs only
// on the device (e.g. @deviceOnly, or a suite that doesn't complete headless) is reported as device-only.
// BTNet_/BTMedia_ suites run only headless by design and are reported separately; any other headless-only
// test fails the run.
async function run(cfg, opts, deps = {}) {
  const dc = require('./device-command')
  // `--device any` (no explicit host): checked now (fail fast), picked at the device phase's own lease below.
  const pf = dc.poolForLane(cfg, opts)
  if (pf.code != null) return pf.code
  const pool = pf.pool
  if (pool) {
    const bad = dc.poolPreflight(pool, opts)
    if (bad) {
      console.error(`[brighttest] ${bad}`)
      return 2
    }
  } else {
    const ambiguous = dc.ambiguousHostMessage(opts)
    if (ambiguous) {
      console.error(`[brighttest] --cross-check: ${ambiguous}`)
      return 2
    }
    const resolved = dc.resolveLaneOpts(opts)
    if (!resolved) {
      console.error(
        '[brighttest] --cross-check requires --host <ip> and --password <dev-password> (or ROKU_HOST / ROKU_PASSWORD)',
      )
      return 2
    }
    opts = resolved
  }

  if (cfg.instrument && cfg.instrument.enabled === true)
    console.log('[brighttest] instrument.enabled applies to the headless lanes only; ignored by cross-check')
  // The two legs are independent (headless simulator vs real device), so they run concurrently. Their results
  // are then examined in the original order (headless first), so exit codes and messages match a serial run.
  const headlessLeg = async () => {
    console.log('› headless run (brs-node simulator)…')
    // Net fixtures / BTNet_ specs: the headless leg runs under the hub + proxy; the device leg drops BTNet_ specs.
    const headlessRun = deps.headless || coverageHeadless.buildAndRun
    if (!deps.headless && require('./instrument/net-headless').isActive(cfg, opts)) {
      let leg = null
      const code = await require('./headless').runWithNet(
        cfg,
        { ...opts, _noInstrument: true },
        undefined,
        async (netCtx) => {
          leg = await headlessRun(cfg, { ...opts, _net: netCtx })
          return 0
        },
      )
      if (!leg) return { code: code || 1 }
      return { hl: leg }
    }
    return { hl: await headlessRun(cfg, opts) }
  }
  // The lease covers only the device phase: taken at its start, released when the device run ends.
  const deviceLeg = async () => {
    const acquireForLane = deps.acquireForLane || require('./device-command').acquireForLane
    const got = await acquireForLane(
      pool ? { cfg, opts, pool } : { cfg, opts, host: opts.host, password: opts.password },
    )
    if (got.code != null) return { code: got.code }
    let devOpts = opts
    if (pool) {
      const r = dc.resolveLaneOpts({ ...opts, host: got.host })
      if (!r) {
        if (got.lease) got.lease.release()
        console.error('[brighttest] --device any: no dev password for the chosen device')
        return { code: 2 }
      }
      devOpts = r
    }
    console.log('› device run (real Roku)…')
    try {
      return { dev: await (deps.buildAndRun || device.buildAndRun)(cfg, devOpts, { lease: got.lease }) }
    } finally {
      if (got.lease) got.lease.release()
    }
  }
  const [hlSettled, devSettled] = await Promise.allSettled([headlessLeg(), deviceLeg()])
  if (hlSettled.status === 'rejected') throw hlSettled.reason
  if (hlSettled.value.code != null) return hlSettled.value.code
  const hl = hlSettled.value.hl
  if (!hl.built) {
    process.stderr.write(hl.output)
    console.error('[brighttest] headless build failed')
    return 1
  }
  const headlessCases = parseRooibosCases(hl.output)
  if (devSettled.status === 'rejected') throw devSettled.reason
  if (devSettled.value.code != null) return devSettled.value.code
  const dev = devSettled.value.dev
  if (dev.timedOut) {
    console.error('[brighttest] device run timed out')
    return 1
  }
  const deviceCases = parseRooibosCases(dev.output)
  // An incomplete leg makes the comparison meaningless: report it and fail, whatever the diff says.
  const incomplete = [...headlessLegProblems(hl), ...deviceLegProblems(dev)]

  // Diff.
  const netSuites = new Set(findNetSpecs(cfg).flatMap((x) => x.suites))
  const mediaSuites = new Set(findMediaSpecs(cfg).flatMap((x) => x.suites))
  const { agree, diverge, deviceOnly, netOnly, mediaOnly, headlessOnly } = diffCases(headlessCases, deviceCases, {
    netSuites,
    mediaSuites,
  })
  // A crashed test prints no END marker in either lane, so compare the lane verdicts too: one side failed
  // (crash or RESULT: Fail) while the other passed is a divergence even with no per-test mismatch.
  const hlFailed = laneFailures(hl.output, [...headlessCases.values()].filter((v) => !v).length).failed > 0
  const devFailed = laneFailures(dev.output, [...deviceCases.values()].filter((v) => !v).length).failed > 0
  if (hlFailed !== devFailed && !diverge.length)
    diverge.push({ key: '(run result: crashed or failed test)', hlPass: !hlFailed, devPass: !devFailed })
  const nodeSpecCount = findNodeSpecs(cfg).length

  // Report.
  console.log('\n' + '='.repeat(60))
  console.log('  Cross-check: brs-node (headless) vs real device')
  console.log('='.repeat(60))
  console.log(`  agree            : ${agree.length}  (same result in both lanes)`)
  console.log(`  device-only      : ${deviceOnly.length}  (ran on device but not headless)`)
  if (headlessOnly.length) console.log(`  headless-only    : ${headlessOnly.length}  (unexpected — not seen on device)`)
  console.log(`  DIVERGENT        : ${diverge.length}  (headless ≠ device — fidelity risk)`)

  if (diverge.length) {
    console.log('\n  ⚠ Divergences (a test that behaves differently on the simulator vs the device):')
    for (const d of diverge) {
      console.log(`    • ${d.key}`)
      console.log(`        headless=${d.hlPass ? 'PASS' : 'FAIL'}  device=${d.devPass ? 'PASS' : 'FAIL'}`)
    }
  }
  if (netOnly.length)
    console.log(
      `  headless-only    : ${netOnly.length}  (BTNet_ network-fixture specs, skipped on the device by design)`,
    )
  if (mediaOnly.length)
    console.log(
      `  headless-only    : ${mediaOnly.length}  (BTMedia_ media-driver specs, skipped on the device by design)`,
    )
  if (headlessOnly.length) {
    console.log('\n  ⚠ Ran headless but not on device — often means the device run stopped early after a')
    console.log('    failure (Rooibos halts remaining suites on device). Showing up to 20:')
    for (const k of headlessOnly.slice(0, 20)) console.log(`    • ${k}`)
  }
  console.log('='.repeat(60))

  if (incomplete.length) {
    console.error('  ✗ Incomplete leg(s): the comparison cannot be trusted.')
    for (const p of incomplete) console.error(`    • ${p}`)
    return 1
  }
  if (headlessCases.size === 0 || deviceCases.size === 0) {
    console.error('  One of the lanes produced no test results — cannot cross-check.')
    return 1
  }
  if (headlessOnly.length) {
    console.error(
      `  ✗ ${headlessOnly.length} headless test(s) did not run on the device and are not an explained skip.`,
    )
    return 1
  }
  console.log(
    diverge.length === 0
      ? `  ✓ No divergence. Headless results match the device for all ${agree.length} shared tests.`
      : `  ✗ ${diverge.length} divergent test(s) — headless is not a faithful proxy for these.`,
  )
  console.log(
    `  (${deviceOnly.length} device-only test(s); ${nodeSpecCount} @SGNode suite(s) — now run headless too via --coverage.)`,
  )
  return diverge.length > 0 ? 1 : 0
}

module.exports = { run, parseRooibosCases, diffCases, headlessLegProblems, deviceLegProblems }
