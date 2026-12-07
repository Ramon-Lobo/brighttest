'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const rules = require('./net-rules')
const { globToRegExp } = require('../common/glob')
const { walkFiles } = require('../common/walk')
const { createNetProxy, assertPassthroughHosts } = require('./net-proxy')

// Headless-lane network session (NET-N-T5; design network-interception.md 4.4).
// prepare(cfg, opts) builds the rule set from `instrument.net.fixtures`, the proxy (mock / fault / passthrough /
// record) and the event list, or returns null when the run does not use `net`. headless.js hands session.proxy and
// session.token to the hub, and session.ctx(hub) to the build (BT_config.brs). finish() writes the run NDJSON
// (`<stagingDir>/net/last-run.ndjson`, redacted), the HAR when recording, and prints failing requests.

const NET_KEYS = ['fixtures', 'unmatched', 'upstreamHosts', 'redact']
const POLICIES = ['fail', 'passthrough']

function netBlock(cfg) {
  const n = cfg && cfg.instrument && cfg.instrument.net
  return n && typeof n === 'object' && !Array.isArray(n) ? n : {}
}

// The proxy options one project config gives every surface (Studio hub and MCP session):
// { upstreamHosts, unmatched, redact }. An invalid `unmatched` throws NetRuleError, unless `lenient` (MCP: ignored, the
// proxy keeps its safe default). `unmatched: passthrough` with no upstream host throws too (assertPassthroughHosts),
// unless `check: false` (Studio only warns at startup). `unmatched` is undefined when the project sets none.
function netProxyOptions(cfg, { lenient = false, check = true } = {}) {
  const n = netBlock(cfg)
  let unmatched = n.unmatched
  if (unmatched !== undefined && !POLICIES.includes(unmatched)) {
    if (!lenient) throw new rules.NetRuleError('instrument.net.unmatched must be "fail" or "passthrough"')
    unmatched = undefined
  }
  const upstreamHosts = Array.isArray(n.upstreamHosts) ? n.upstreamHosts : []
  if (check) assertPassthroughHosts(unmatched, upstreamHosts, 'instrument.net')
  const redact = n.redact && typeof n.redact === 'object' && !Array.isArray(n.redact) ? n.redact : {}
  return { upstreamHosts, unmatched, redact }
}

// True when the run needs the net hub: a --net-* flag, `instrument.net` set to true or to an object with a
// fixture-level key, or any spec that references BTNet_*. Without any of these a headless run is unchanged.
function isActive(cfg, opts = {}) {
  if (opts.netRecord || opts.netUnmatched) return true
  const raw = cfg && cfg.instrument && cfg.instrument.net
  if (raw === true) return true
  const n = netBlock(cfg)
  if (NET_KEYS.some((k) => n[k] !== undefined)) return true
  return require('../config').findNetSpecs(cfg, { runnable: true }).length > 0
}

// Expand fixture patterns (declaration order, each pattern's matches sorted) confined to the project root.
function expandFixtures(root, patterns) {
  if (patterns === undefined) return []
  if (!Array.isArray(patterns) || !patterns.every((p) => typeof p === 'string'))
    throw new rules.NetRuleError('instrument.net.fixtures must be an array of glob strings')
  const realRoot = fs.realpathSync(root)
  const all = walkFiles(root).map((rel) => ({ abs: path.join(root, rel), rel }))
  const out = []
  for (const pat of patterns) {
    if (path.isAbsolute(pat) || pat.split(/[\\/]/).includes('..'))
      throw new rules.NetRuleError(`instrument.net.fixtures pattern "${pat}" must stay inside the project root`)
    const re = globToRegExp(pat.replace(/^\.\//, ''))
    const hits = all.filter((f) => re.test(f.rel))
    if (!hits.length) throw new rules.NetRuleError(`instrument.net.fixtures pattern "${pat}" matched no files`)
    for (const h of hits) {
      const real = fs.realpathSync(h.abs)
      if (real !== realRoot && !real.startsWith(realRoot + path.sep))
        throw new rules.NetRuleError(`fixture ${h.rel} resolves outside the project root`)
      if (!out.includes(h.abs)) out.push(h.abs)
    }
  }
  return out
}

// 'GET https://host/p?q=1' -> 'GET /p'
function unmatchedLabel(detail) {
  const s = String(detail || '')
  const sp = s.indexOf(' ')
  const method = sp > 0 ? s.slice(0, sp) : 'GET'
  const rest = sp > 0 ? s.slice(sp + 1) : s
  try {
    return `${method} ${new URL(rest).pathname}`
  } catch (e) {
    return `${method} ${rest.split(/[?#]/)[0]}`
  }
}

function runId() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

function prepare(
  cfg,
  opts = {},
  { log = (m) => process.stdout.write(`${m}\n`), warn = (m) => process.stderr.write(`${m}\n`) } = {},
) {
  if (!isActive(cfg, opts)) return null
  const n = netBlock(cfg)
  if (opts.netUnmatched !== undefined && !POLICIES.includes(opts.netUnmatched))
    throw new rules.NetRuleError('--net-unmatched must be "fail" or "passthrough"')
  if (n.unmatched !== undefined && !POLICIES.includes(n.unmatched))
    throw new rules.NetRuleError('instrument.net.unmatched must be "fail" or "passthrough"')
  const root = cfg.rootDir
  const netDir = path.join(cfg.stagingDir, 'net')
  const ruleSet = rules.createRuleSet({ root })
  const files = expandFixtures(root, n.fixtures)
  for (const f of files) ruleSet.addConfig(rules.loadRulesFile(f), { source: 'fixture' })

  const record = !!opts.netRecord
  const recordFile = record
    ? path.resolve(typeof opts.netRecord === 'string' ? opts.netRecord : path.join(netDir, `${runId()}.har`))
    : null
  const unmatched = opts.netUnmatched || n.unmatched || (record ? 'passthrough' : undefined)
  const upstreamHosts = Array.isArray(n.upstreamHosts) ? n.upstreamHosts : []
  assertPassthroughHosts(unmatched, upstreamHosts, 'instrument.net')
  const events = []
  const emit = (kind, data) => {
    events.push({ v: 1, ts: new Date().toISOString(), kind, data: { ...data, lane: 'headless' } })
  }
  const proxy = createNetProxy({
    ruleSet,
    root,
    emit,
    upstreamHosts,
    record,
    unmatched,
    redact: n.redact || {},
    warn,
    bodyDir: path.join(netDir, 'bodies'),
  })
  if (record)
    log(
      `[brighttest] net: recording passthrough traffic to ${recordFile}; upstream hosts: ${proxy.allowedHosts().join(', ')}`,
    )

  const token = crypto.randomBytes(16).toString('hex')
  let finished = false
  return {
    token,
    proxy,
    ruleSet,
    events,
    recordFile,
    fixtureFiles: files,
    ctx(hub) {
      return { token, host: hub.host, port: hub.port }
    },
    // Writes the NDJSON (+ HAR) and prints the failing requests. Safe to call twice.
    // `runInfo.interrupted` ({ name, startedAt }) names a test the engine's out-of-memory cut short: its in-flight
    // requests (made from just before it started) are marked and listed apart, not as failures of their own.
    finish(runInfo) {
      if (finished) return { failing: [] }
      finished = true
      proxy.close()
      fs.mkdirSync(netDir, { recursive: true })
      const ndjson = path.join(netDir, 'last-run.ndjson')
      fs.writeFileSync(ndjson, events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : ''))
      let recorded = 0
      if (record) {
        recorded = proxy.writeHar(recordFile)
        log(`[brighttest] net: recorded ${recorded} request(s) to ${recordFile}`)
      }
      const cut = runInfo && runInfo.interrupted
      const since = cut && cut.startedAt ? Date.parse(cut.startedAt) - 1000 : NaN
      const inFlight = (e) =>
        !!cut && e.kind === 'net.error' && (Number.isNaN(since) ? false : Date.parse(e.ts) >= since)
      let cutOff = 0
      if (cut) {
        for (const e of events) if (inFlight(e)) ((e.data.interrupted = true), cutOff++)
        if (cutOff) fs.writeFileSync(ndjson, events.map((e) => JSON.stringify(e)).join('\n') + '\n')
      }
      const all = events.filter((e) => e.kind === 'net.error')
      const failing = all.filter((e) => !e.data.interrupted)
      if (cutOff)
        log(
          `\n  ${cutOff} network error(s) belong to the test the engine's out-of-memory interrupted${cut.name ? ` (${cut.name})` : ''}: in-flight request(s) cut off by the crash, not failures of their own (marked "interrupted" in ${ndjson})`,
        )
      if (failing.length) {
        log(`\n  Network failures (${failing.length})`)
        for (const e of failing.slice(0, 20)) log(`    ${e.data.kind}: ${e.data.detail || ''}`)
        if (failing.length > 20) log(`    ... and ${failing.length - 20} more (see ${ndjson})`)
      }
      // Unmatched requests: method and path only (no query, headers or bodies).
      const unmatchedReqs = failing.filter((e) => e.data.kind === 'unmatched').map((e) => unmatchedLabel(e.data.detail))
      if (unmatchedReqs.length) {
        log(`\n  Unmatched requests (${unmatchedReqs.length})`)
        for (const l of unmatchedReqs.slice(0, 20)) log(`    ${l}`)
        if (unmatchedReqs.length > 20) log(`    ... and ${unmatchedReqs.length - 20} more`)
      }
      return { failing, ndjson, recorded, unmatched: unmatchedReqs }
    },
  }
}

module.exports = { prepare, isActive, expandFixtures, netBlock, netProxyOptions, POLICIES }
