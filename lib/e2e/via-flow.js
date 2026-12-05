'use strict'
// The `--via <flow>` step of `brighttest e2e screens learn`: an authored flow that puts the device on the screen to
// learn. It runs with the `e2e run` step engine, but writes nothing and starts nothing (no screenshots, video, log
// capture, hub, route facts or draft trace), so net and state steps (which need the hub) are refused up front.
//
//   prepareVia(file, { cfg, cwd }) -> { ok: true, ... } | { ok: false, errors: string[] }   (offline, no device)
//   runVia(prepared, { device, cfg, signal, write, c, app }) -> { ok, failure?, skipped?, aborted? }

const fs = require('fs')
const path = require('path')
const run = require('./run')
const { loadFlow, parseFlow, FlowError } = require('./flow')
const netSteps = require('./net-steps')
const stateSteps = require('./state-steps')
const { ConfigError } = require('../config')

const MAX_DEPTH = 10

const toPosix = (p) => p.split(path.sep).join('/')

const LOG_OPS = new Set(['assertLog', 'expectNoLog'])

// What a flow (or subflow) needs that a via run does not provide: the hub ('net', 'state') or log capture ('log').
function unsupportedNeed(flow) {
  if (netSteps.usesNet(flow)) return 'net'
  if (stateSteps.usesState(flow)) return 'state'
  if ((flow.steps || []).some((st) => LOG_OPS.has(st.op))) return 'log'
  return null
}

const needText = (kind) =>
  kind === 'log'
    ? 'log steps (assertLog, expectNoLog) need log capture, which learn --via does not run'
    : `${kind} steps need the instrument hub, which learn --via does not start`

// Is `abs` outside `root`? (`pathApi` is a parameter so a test can feed Windows paths.)
function outsideRoot(root, abs, pathApi = path) {
  const rel = pathApi.relative(root, abs)
  return rel === '..' || rel.startsWith('..' + pathApi.sep) || pathApi.isAbsolute(rel)
}

// Load a statically named subflow the way `runFlow` will at run time (relative to its parent, ${env} substituted).
function readSubflow(parentFile, step) {
  const file = path.resolve(path.dirname(parentFile), step.file)
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { error: `runFlow: cannot read ${step.file}` }
  }
  const env = step.env || {}
  text = text.replace(/\$\{(\w+)\}/g, (m, k) => (k in env ? String(env[k]) : m))
  try {
    return { file, flow: parseFlow(text) }
  } catch (e) {
    return { error: `runFlow ${step.file}: ${e.message}` }
  }
}

/**
 * Offline checks of a `--via` flow. `file` is as the user typed it (relative to `cwd`).
 * @param {string} file
 * @param {{ cfg?: Record<string, any>|null, cwd?: string }} [o]
 */
function prepareVia(file, { cfg = null, cwd = process.cwd() } = {}) {
  const abs = path.resolve(cwd, file)
  if (!fs.existsSync(abs)) return { ok: false, errors: [`--via: no such file: ${file}`] }
  let flow
  try {
    flow = loadFlow(abs)
  } catch (e) {
    return { ok: false, errors: [`--via ${file}: ${e instanceof FlowError ? e.message : String(e.message)}`] }
  }
  const projectRoot = path.resolve(cwd)
  if (outsideRoot(projectRoot, abs))
    return { ok: false, errors: [`--via ${file}: the flow must be inside the project (${projectRoot})`] }
  const errors = []
  const need = unsupportedNeed(flow)
  if (need) errors.push(`--via ${file}: ${needText(need)}; use a flow without ${need} steps`)

  // The flow's screen maps, resolved the way `e2e run` resolves them (same findings text).
  let screenLib
  let resolved
  try {
    screenLib = run.loadScreenLibrary(cfg, { cwd })
    resolved = run.resolveScreens(flow.config.screens, screenLib, abs)
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    resolved = { maps: [], findings: [{ file: 'brighttest.json', pointer: '', message: e.message }] }
    screenLib = null
  }
  if (!resolved.findings.length) {
    const rel = screenLib ? toPosix(path.relative(screenLib.root, abs)) : 'flow'
    resolved.findings = run.focusScreenFindings(flow, resolved.maps, rel)
  }
  if (resolved.findings.length)
    errors.push(`--via ${file}: screen maps: ${resolved.findings.map((x) => run.screenFindingText(x)).join('; ')}`)

  // Statically named subflows, to any depth: a net or state step there would fail after keys were pressed.
  const seen = new Set() // subflow + env already checked (a repeat reports nothing new)
  const onPath = new Set([abs]) // the files of the walk now in progress: a file met again is a cycle
  const walk = (parentFile, parent, maps, depth) => {
    for (const step of parent.steps) {
      if (step.op !== 'runFlow') continue
      if (depth + 1 > MAX_DEPTH) {
        errors.push(`--via ${file}: runFlow: nesting too deep (cycle via ${step.file}?)`)
        return
      }
      const sub = readSubflow(parentFile, step)
      if (sub.error) {
        errors.push(`--via ${file}: ${sub.error}`)
        continue
      }
      if (onPath.has(sub.file)) {
        errors.push(`--via ${file}: runFlow: nesting too deep (cycle via ${step.file}?)`)
        continue
      }
      const key = `${sub.file}\n${JSON.stringify(step.env || {})}`
      if (seen.has(key)) continue
      seen.add(key)
      const subNeed = unsupportedNeed(sub.flow)
      if (subNeed) errors.push(`--via ${file}: subflow ${step.file}: ${needText(subNeed)}`)
      let subMaps = maps
      if (sub.flow.config.screens !== undefined && screenLib) {
        const r = run.resolveScreens(sub.flow.config.screens, screenLib, sub.file)
        if (r.findings.length)
          errors.push(
            `--via ${file}: runFlow ${step.file}: screen maps: ${r.findings.map((x) => run.screenFindingText(x)).join('; ')}`,
          )
        else subMaps = r.maps
      }
      onPath.add(sub.file)
      walk(sub.file, sub.flow, subMaps, depth + 1)
      onPath.delete(sub.file)
    }
  }
  walk(abs, flow, resolved.maps, 0)

  if (errors.length) return { ok: false, errors }
  return {
    ok: true,
    file: abs,
    rel: toPosix(path.relative(projectRoot, abs)),
    flow,
    steps: flow.steps.length,
    appId: flow.appId || null,
    screens: resolved.maps,
    screenLib,
    root: (screenLib && screenLib.root) || path.resolve(cwd),
  }
}

/**
 * Run a prepared via flow on `device` (the caller holds the lease). Never throws for a step failure.
 * @returns {Promise<{ ok: boolean, failure?: { step: string, code: string|null, message: string }, skipped?: string, aborted?: boolean, passed?: number }>}
 */
async function runVia(prepared, { device, cfg = null, signal = null, write = () => {}, c, app } = {}) {
  const { flow } = prepared
  const colors = c || require('../reporter').palette(false)
  const guarded = run.guardDevice(device, signal)
  const runCfg = cfg && cfg.rootDir ? cfg : { ...(cfg || {}), rootDir: prepared.root }
  const aborted = () => !!(signal && signal.aborted)
  let info
  try {
    info = await guarded.deviceInfo()
  } catch (e) {
    if (aborted()) return { ok: false, aborted: true }
    return { ok: false, failure: { step: 'device info', code: e && e.code ? e.code : null, message: e.message } }
  }
  if (flow.requires) {
    const why = require('./flow').checkRequires(flow.requires, info)
    if (why) return { ok: false, skipped: why }
  }
  const opts = { screenshotsMode: 'off', logs: false, ...(app ? { app } : {}) }
  const ctx = run.makeCtx({
    device: guarded,
    cfg: runCfg,
    opts,
    flow,
    deviceInfo: info,
    screens: prepared.screens,
    screenLib: prepared.screenLib,
  })
  ctx.signal = signal
  let res
  try {
    res = await run.runFlow(flow, ctx, colors, write)
  } catch (e) {
    if (aborted()) return { ok: false, aborted: true }
    return { ok: false, failure: { step: 'run', code: e && e.code ? e.code : null, message: e.message } }
  }
  if (aborted()) return { ok: false, aborted: true }
  if (res.failure) return { ok: false, failure: res.failure }
  if (res.skipped) return { ok: false, skipped: res.skipped }
  return { ok: true, passed: res.passed }
}

module.exports = { prepareVia, runVia, outsideRoot }
