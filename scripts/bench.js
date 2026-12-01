#!/usr/bin/env node
'use strict'
// Small benchmark: a table of numbers per release, recorded by CI as an artifact (not a gate).
//   node scripts/bench.js [--out <dir>] [--only lane,e2e,studio,proxy] [--runs N] [--steps N] [--ticks N] [--requests N]
// Measures, with small fixed inputs and no device:
//   lane    default-lane (headless) wall time on two example apps, median of --runs runs
//   e2e     e2e step time against the fake Roku large-tree scenario (6k nodes)
//   studio  Studio idle CPU against the same fake: process CPU sampled over a fixed number of ticks
//   proxy   net-proxy heap and buffer memory before and after a fixed request count
// Writes bench.json and bench.md under --out (default scripts/bench-out/, gitignored). The device section is
// documented in scripts/BENCH.md and is not run here.
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawn, spawnSync } = require('child_process')

const ROOT = path.resolve(__dirname, '..')
const CLI = path.join(ROOT, 'bin', 'cli.js')
const FAKE = path.join(ROOT, 'test', 'fixtures', 'fake-roku', 'server.js')
const ALL = ['lane', 'e2e', 'studio', 'proxy']
const APPS = ['greenfield-app', 'legacy-app']
const DEFAULTS = {
  out: path.join(__dirname, 'bench-out'),
  only: ALL,
  runs: 3,
  steps: 20,
  ticks: 20,
  tickMs: 100,
  requests: 300,
  kb: 64,
}

function parseArgs(argv) {
  const o = { ...DEFAULTS, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`)
      return argv[++i]
    }
    const num = () => {
      const n = Number(next())
      if (!Number.isInteger(n) || n < 1) throw new Error(`${a} needs a positive integer`)
      return n
    }
    if (a === '--help' || a === '-h') o.help = true
    else if (a === '--out') o.out = path.resolve(next())
    else if (a === '--only') {
      o.only = next().split(',').filter(Boolean)
      const bad = o.only.filter((x) => !ALL.includes(x))
      if (bad.length) throw new Error(`unknown section: ${bad.join(',')}`)
    } else if (a === '--runs') o.runs = num()
    else if (a === '--steps') o.steps = num()
    else if (a === '--ticks') o.ticks = num()
    else if (a === '--requests') o.requests = num()
    else throw new Error(`unknown flag: ${a}`)
  }
  return o
}

const HELP = `node scripts/bench.js [--out <dir>] [--only lane,e2e,studio,proxy] [--runs N] [--steps N] [--ticks N] [--requests N]
Writes bench.json and bench.md under --out (default scripts/bench-out/). No device is used.`

// Pure helpers (unit-tested).
function median(xs) {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const round = (n, d = 1) => (typeof n === 'number' && isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n)
const mb = (n) => round(n / 1048576, 1)

// results: { meta, metrics: [{ section, name, value, unit, note? }], skipped: [{ section, reason }] }
function renderTable(results) {
  const rows = ['| Section | Metric | Value | Unit | Note |', '|---|---|---|---|---|']
  for (const m of results.metrics) rows.push(`| ${m.section} | ${m.name} | ${m.value} | ${m.unit} | ${m.note || ''} |`)
  for (const s of results.skipped) rows.push(`| ${s.section} | skipped | - | - | ${s.reason} |`)
  const meta = results.meta || {}
  const head = [
    `# brighttest benchmark`,
    '',
    `Version ${meta.version || 'unknown'}, node ${meta.node || 'unknown'}, ${meta.platform || 'unknown'}, ${meta.cpus || '?'} cpus.`,
    '',
  ]
  return head.concat(rows, '').join('\n')
}
function writeOutputs(dir, results) {
  fs.mkdirSync(dir, { recursive: true })
  const jsonPath = path.join(dir, 'bench.json')
  const mdPath = path.join(dir, 'bench.md')
  fs.writeFileSync(jsonPath, JSON.stringify(results, null, 2) + '\n')
  fs.writeFileSync(mdPath, renderTable(results))
  return { jsonPath, mdPath }
}

// Measurements.
function copyApp(name, tmp) {
  const d = fs.mkdtempSync(path.join(tmp, `${name}-`))
  fs.cpSync(path.join(ROOT, 'examples', name), d, {
    recursive: true,
    filter: (s) => !/[\\/](\.brighttest|coverage)$/.test(s),
  })
  return d
}
function benchLane(o, tmp, out) {
  for (const app of APPS) {
    if (!fs.existsSync(path.join(ROOT, 'examples', app))) {
      out.skipped.push({ section: 'lane', reason: `examples/${app} is missing` })
      continue
    }
    const dir = copyApp(app, tmp)
    const times = []
    for (let i = 0; i < o.runs; i++) {
      const t = process.hrtime.bigint()
      const r = spawnSync(process.execPath, [CLI], { cwd: dir, encoding: 'utf8' })
      times.push(Number(process.hrtime.bigint() - t) / 1e6)
      if (r.status !== 0) {
        out.skipped.push({ section: 'lane', reason: `${app} exited ${r.status}` })
        break
      }
    }
    if (times.length === o.runs)
      out.metrics.push({
        section: 'lane',
        name: `${app} default lane`,
        value: round(median(times), 0),
        unit: 'ms',
        note: `median of ${o.runs}, first run ${round(times[0], 0)} ms (cold)`,
      })
  }
}

function startFake(scenario) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        FAKE,
        '--scenario',
        scenario,
        '--ecp-port',
        '0',
        '--installer-port',
        '0',
        '--console-port',
        '0',
        '--debug-port',
        '0',
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    )
    let buf = ''
    child.once('error', reject)
    child.once('exit', (c) => reject(new Error(`fake roku exited ${c} before it was ready`)))
    child.stdout.on('data', (d) => {
      buf += d
      const m = /fake-roku scenario=\S+ (\{.*\})/.exec(buf)
      if (m) {
        child.removeAllListeners('exit')
        resolve({ child, ports: JSON.parse(m[1]) })
      }
    })
  })
}
const stopFake = (f) =>
  new Promise((r) => {
    if (!f || f.child.exitCode !== null) return r()
    f.child.once('exit', r)
    f.child.kill('SIGTERM')
  })

async function benchE2e(o, tmp, out, fake) {
  const e2e = require('../lib/e2e/run.js')
  const { createDevice } = require('../lib/e2e/ecp.js')
  const { loadConfig } = require('../lib/config.js')
  const dir = fs.mkdtempSync(path.join(tmp, 'e2e-'))
  const flow = path.join(dir, 'bench.e2e.yaml')
  const steps = ['  - launch'].concat(Array.from({ length: o.steps }, () => '  - assertVisible: { id: n100 }'))
  fs.writeFileSync(flow, `appId: dev\nsteps:\n${steps.join('\n')}\n`)
  const prevPort = process.env.ROKU_ECP_PORT
  process.env.ROKU_ECP_PORT = String(fake.ports.ecpPort)
  const w = { out: process.stdout.write, err: process.stderr.write }
  process.stdout.write = () => true
  process.stderr.write = () => true
  let code, ms
  try {
    const cfg = loadConfig(dir, null)
    const t = process.hrtime.bigint()
    code = await e2e.run(
      cfg,
      { e2eAction: 'run', flows: [flow], host: '127.0.0.1', screenshotsMode: 'off' },
      { createDevice, acquireForLane: async () => ({ lease: { release() {} } }) },
    )
    ms = Number(process.hrtime.bigint() - t) / 1e6
  } finally {
    process.stdout.write = w.out
    process.stderr.write = w.err
    if (prevPort === undefined) delete process.env.ROKU_ECP_PORT
    else process.env.ROKU_ECP_PORT = prevPort
  }
  if (code !== 0) {
    out.skipped.push({ section: 'e2e', reason: `flow exited ${code}` })
    return
  }
  out.metrics.push({
    section: 'e2e',
    name: 'time per step, 6k-node tree',
    value: round(ms / (o.steps + 1), 1),
    unit: 'ms',
    note: `${o.steps} id assertions plus launch, ${round(ms, 0)} ms total`,
  })
}

async function benchStudio(o, tmp, out, fake) {
  const prev = { port: process.env.ROKU_ECP_PORT, cache: process.env.BRIGHTTEST_CACHE }
  process.env.BRIGHTTEST_CACHE = path.join(tmp, 'devices.json')
  process.env.ROKU_ECP_PORT = String(fake.ports.ecpPort)
  const studio = require('../lib/studio/server.js')
  const root = fs.mkdtempSync(path.join(tmp, 'studio-'))
  // The password only authenticates against the local fake; it is a placeholder, not a device credential.
  const srv = await studio.start({ port: 0, rootDir: root, host: '127.0.0.1', password: 'fake-pw' })
  try {
    const port = srv.address().port
    await new Promise((resolve, reject) =>
      http
        .get({ host: '127.0.0.1', port, path: '/api/tree' }, (res) => {
          res.resume()
          res.on('end', resolve)
        })
        .on('error', reject),
    )
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    await sleep(o.tickMs)
    let cpuMs = 0,
      wallMs = 0
    for (let i = 0; i < o.ticks; i++) {
      const c0 = process.cpuUsage()
      const t0 = process.hrtime.bigint()
      await sleep(o.tickMs)
      const c = process.cpuUsage(c0)
      cpuMs += (c.user + c.system) / 1000
      wallMs += Number(process.hrtime.bigint() - t0) / 1e6
    }
    out.metrics.push({
      section: 'studio',
      name: 'idle CPU, 6k-node tree',
      value: round((cpuMs / wallMs) * 100, 1),
      unit: '% of one core',
      note: `${o.ticks} ticks of ${o.tickMs} ms, ${round(cpuMs / o.ticks, 2)} ms CPU per tick, Studio in this process`,
    })
  } finally {
    srv.close()
    if (prev.port === undefined) delete process.env.ROKU_ECP_PORT
    else process.env.ROKU_ECP_PORT = prev.port
    if (prev.cache === undefined) delete process.env.BRIGHTTEST_CACHE
    else process.env.BRIGHTTEST_CACHE = prev.cache
  }
}

async function benchProxy(o, out) {
  // Memory needs a collection before each reading; enable gc without a command-line flag.
  try {
    require('v8').setFlagsFromString('--expose-gc')
    global.gc = global.gc || require('vm').runInNewContext('gc')
  } catch (e) {
    /* readings are noisier without gc */
  }
  const { run } = require('./soak-net-proxy')
  const r = await run({ requests: o.requests, kb: o.kb })
  const note = `${o.requests} requests of ${o.kb} KB`
  out.metrics.push({ section: 'proxy', name: 'heap + buffers before soak', value: mb(r.startBytes), unit: 'MB', note })
  out.metrics.push({
    section: 'proxy',
    name: 'heap + buffers after soak',
    value: mb(r.endBytes),
    unit: 'MB',
    note: `peak ${mb(r.peakBytes)} MB, ring ${r.ringSize} entries`,
  })
}

async function main(argv) {
  const o = parseArgs(argv)
  if (o.help) {
    console.log(HELP)
    return 0
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const out = {
    meta: {
      version: pkg.version,
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      cpus: os.cpus().length,
      date: new Date().toISOString(),
      options: { runs: o.runs, steps: o.steps, ticks: o.ticks, requests: o.requests },
    },
    metrics: [],
    skipped: [],
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-bench-'))
  let fake = null
  try {
    if (o.only.includes('lane')) {
      console.log('lane ...')
      benchLane(o, tmp, out)
    }
    if (o.only.includes('e2e') || o.only.includes('studio')) fake = await startFake('large-tree-6k')
    if (o.only.includes('e2e')) {
      console.log('e2e ...')
      await benchE2e(o, tmp, out, fake)
    }
    if (o.only.includes('studio')) {
      console.log('studio ...')
      await benchStudio(o, tmp, out, fake)
    }
    if (o.only.includes('proxy')) {
      console.log('proxy ...')
      await benchProxy(o, out)
    }
    out.skipped.push({ section: 'device', reason: 'needs a device; run by hand, see scripts/BENCH.md' })
  } finally {
    await stopFake(fake)
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  const p = writeOutputs(o.out, out)
  console.log(renderTable(out))
  console.log(`wrote ${p.jsonPath} and ${p.mdPath}`)
  return 0
}

module.exports = { parseArgs, median, renderTable, writeOutputs, DEFAULTS }

if (require.main === module)
  main(process.argv.slice(2)).then(
    (c) => process.exit(c),
    (e) => {
      console.error(e.message)
      process.exit(1)
    },
  )
