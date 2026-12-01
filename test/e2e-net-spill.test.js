import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { loadConfig } from '../lib/config.js'
import { parseFlow } from '../lib/e2e/flow.js'
import ns from '../lib/e2e/net-steps.js'
import hubMod from '../lib/instrument/hub.js'

// The e2e session's proxy spills bodies over the budget to its staging directory and reads them back through getBody.
const TOKEN = 'tok-net-spill'
const BIG = 2 * 1024 * 1024
let dir, cfg, hub, session, upstream, upPort

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-net-spill-'))
  cfg = loadConfig(dir, null)
  upstream = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(Buffer.alloc(BIG, 7)) })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  upPort = upstream.address().port
})
afterEach(async () => {
  if (hub) await hub.stop(); if (session) session.close(); hub = null; session = null
  upstream.closeAllConnections && upstream.closeAllConnections()
  await new Promise((r) => upstream.close(r))
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('e2e net session body spill', () => {
  it('spills a body over the budget into the staging directory and reads it back through getBody', async () => {
    const flow = { ...parseFlow('appId: dev\nsteps:\n  - clearHttp\n'), name: 'f' }
    flow.config.net = { upstreamHosts: [`127.0.0.1:${upPort}`], unmatched: 'passthrough' }
    session = ns.planSession([{ file: 'x' }], cfg, () => flow)
    hub = await hubMod.startHub({ tokens: [TOKEN], lease: hubMod.localLease(), netProxy: session.proxy })
    await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: hub.port, path: `/bt/${TOKEN}/net/;http://127.0.0.1:${upPort}/big` }, (res) => { res.resume(); res.on('end', resolve) }).on('error', reject)
    })
    const files = session.proxy.bodyFiles()
    expect(files).toHaveLength(1)
    expect(files[0].startsWith(path.join(cfg.stagingDir, 'net', 'bodies'))).toBe(true)
    expect(fs.statSync(files[0]).size).toBe(BIG)
    const [entry] = session.proxy.exchanges()
    const body = entry.resBody()
    expect(body.length).toBe(BIG)
    expect(body.equals(Buffer.alloc(BIG, 7))).toBe(true)
  })
})
