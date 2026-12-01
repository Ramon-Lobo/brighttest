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
  upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.end(Buffer.alloc(BIG, 7))
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  upPort = upstream.address().port
})
afterEach(async () => {
  if (hub) await hub.stop()
  if (session) session.close()
  hub = null
  session = null
  upstream.closeAllConnections && upstream.closeAllConnections()
  await new Promise((r) => upstream.close(r))
  fs.rmSync(dir, { recursive: true, force: true })
})

// The exchange is recorded just after the client sees the end of the response: wait for the spill to land.
async function spilled(proxy) {
  const deadline = Date.now() + 5000
  while (!proxy.bodyFiles().length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
  await proxy.settled()
}

describe('e2e net session body spill', () => {
  it('spills a body over the budget into the staging directory and reads it back through getBody', async () => {
    const flow = { ...parseFlow('appId: dev\nsteps:\n  - clearHttp\n'), name: 'f' }
    flow.config.net = { upstreamHosts: [`127.0.0.1:${upPort}`], unmatched: 'passthrough' }
    session = ns.planSession([{ file: 'x' }], cfg, () => flow)
    hub = await hubMod.startHub({ tokens: [TOKEN], lease: hubMod.localLease(), netProxy: session.proxy })
    await new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: hub.port, path: `/bt/${TOKEN}/net/;http://127.0.0.1:${upPort}/big` }, (res) => {
          res.resume()
          res.on('end', resolve)
        })
        .on('error', reject)
    })
    await spilled(session.proxy)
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

describe('e2e net session cleanup', () => {
  it('removes its bodies directory on close and leaves the rest of the staging dir', async () => {
    const flow = { ...parseFlow('appId: dev\nsteps:\n  - clearHttp\n'), name: 'f' }
    flow.config.net = { upstreamHosts: [`127.0.0.1:${upPort}`], unmatched: 'passthrough' }
    session = ns.planSession([{ file: 'x' }], cfg, () => flow)
    hub = await hubMod.startHub({ tokens: [TOKEN], lease: hubMod.localLease(), netProxy: session.proxy })
    await new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: hub.port, path: `/bt/${TOKEN}/net/;http://127.0.0.1:${upPort}/big` }, (res) => {
          res.resume()
          res.on('end', resolve)
        })
        .on('error', reject)
    })
    await spilled(session.proxy)
    const bodies = path.join(cfg.stagingDir, 'net', 'bodies')
    expect(fs.existsSync(bodies)).toBe(true)
    const keep = path.join(cfg.stagingDir, 'keep.txt')
    fs.writeFileSync(keep, 'x')
    await hub.stop()
    hub = null
    session.close()
    session.close() // closing twice is harmless
    session = null
    expect(fs.existsSync(bodies)).toBe(false)
    expect(fs.existsSync(keep)).toBe(true)
  })

  it('does not remove a body directory outside the staging dir', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-net-out-'))
    try {
      const flow = { ...parseFlow('appId: dev\nsteps:\n  - clearHttp\n'), name: 'f' }
      flow.config.net = { upstreamHosts: ['127.0.0.1:1'] }
      const c2 = { ...cfg, stagingDir: path.join(outside, 'stage') }
      const s = ns.planSession([{ file: 'x' }], c2, () => flow)
      s.close()
      expect(fs.existsSync(outside)).toBe(true)
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })
})
