#!/usr/bin/env node
'use strict'
// Soak the net proxy ring: N passthrough requests with ~300 KB response bodies against a local loopback origin,
// sampling heap + external (Buffer) memory. Memory is flat when the end level stays near the level after warm-up.
//   node --expose-gc scripts/soak-net-proxy.js --requests 10000 [--kb 300] [--spill] [--json]
// Bound a full run: timeout 600 node --expose-gc scripts/soak-net-proxy.js --requests 10000
const http = require('http')
const os = require('os')
const fs = require('fs')
const path = require('path')
const { createNetProxy, targetFromPath } = require('../lib/instrument/net-proxy')

const mem = () => {
  if (global.gc) global.gc()
  const m = process.memoryUsage()
  return m.heapUsed + m.external
}
const mb = (n) => Math.round((n / 1048576) * 10) / 10

async function run({ requests = 10000, kb = 300, spill = false, ringBytes, sampleEvery = 0, log = () => {} } = {}) {
  const payload = Buffer.alloc(kb * 1024, 0x61)
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(payload.length) })
    res.end(payload)
  })
  await new Promise((r) => origin.listen(0, '127.0.0.1', r))
  const oport = origin.address().port
  const dir = spill ? fs.mkdtempSync(path.join(os.tmpdir(), 'bt-soak-')) : null
  const proxy = createNetProxy({
    upstreamHosts: [`127.0.0.1:${oport}`],
    unmatched: 'passthrough',
    warn: () => {},
    ...(dir ? { bodyDir: path.join(dir, 'bodies'), spillBytes: 64 * 1024 } : {}),
    ...(ringBytes ? { ringBytes } : {}),
  })
  const token = 'tok-soak'
  const front = http.createServer((req, res) => {
    const target = targetFromPath(req.url)
    if (target === null) {
      res.writeHead(404)
      res.end()
      return
    }
    proxy.handle(req, res, target).catch(() => res.destroy())
  })
  await new Promise((r) => front.listen(0, '127.0.0.1', r))
  const fport = front.address().port
  const agent = new http.Agent({ keepAlive: true, maxSockets: 8 })
  const one = (i) =>
    new Promise((resolve, reject) => {
      http
        .get(
          { host: '127.0.0.1', port: fport, path: `/bt/${token}/net/;http://127.0.0.1:${oport}/f${i}`, agent },
          (res) => {
            res.resume()
            res.on('end', resolve)
          },
        )
        .on('error', reject)
    })
  const start = mem()
  let peak = start
  let warm = null
  const warmAt = Math.max(1, Math.floor(requests / 10))
  try {
    for (let i = 0; i < requests; i += 8) {
      const n = Math.min(8, requests - i)
      await Promise.all(Array.from({ length: n }, (_, j) => one(i + j)))
      const done = i + n
      if (sampleEvery && done % sampleEvery < 8) {
        const m = mem()
        peak = Math.max(peak, m)
        log(`${done} requests: ${mb(m)} MB`)
      }
      if (warm === null && done >= warmAt) {
        warm = mem()
        peak = Math.max(peak, warm)
      }
    }
    if (typeof proxy.settled === 'function') await proxy.settled()
    const end = mem()
    peak = Math.max(peak, end)
    return {
      requests,
      kb,
      startBytes: start,
      warmBytes: warm === null ? end : warm,
      endBytes: end,
      peakBytes: peak,
      ringSize: proxy.size,
      bodyBytes: proxy.bodyBytes,
      memoryBodyBytes: proxy.memoryBodyBytes,
    }
  } finally {
    agent.destroy()
    proxy.close()
    await new Promise((r) => front.close(r))
    await new Promise((r) => origin.close(r))
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
}

module.exports = { run }

if (require.main === module) {
  const a = process.argv.slice(2)
  const val = (f, d) => {
    const i = a.indexOf(f)
    return i >= 0 ? Number(a[i + 1]) : d
  }
  run({
    requests: val('--requests', 10000),
    kb: val('--kb', 300),
    spill: a.includes('--spill'),
    sampleEvery: val('--sample', 1000),
    log: (m) => console.log(m),
  })
    .then((r) => {
      if (a.includes('--json')) console.log(JSON.stringify(r))
      else
        console.log(
          `start ${mb(r.startBytes)} MB, after warm-up ${mb(r.warmBytes)} MB, end ${mb(r.endBytes)} MB, peak ${mb(r.peakBytes)} MB; ring ${r.ringSize} entries, ${mb(r.bodyBytes)} MB of bodies (${mb(r.memoryBodyBytes)} MB in memory)`,
        )
    })
    .catch((e) => {
      console.error(e)
      process.exit(1)
    })
}
