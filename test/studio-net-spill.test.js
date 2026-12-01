import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'module'
import http from 'http'
import fs from 'fs'
import os from 'os'
import path from 'path'

const require = createRequire(import.meta.url)
const { studioHub } = require('../lib/studio/server.js')._test
const { targetFromPath } = require('../lib/instrument/net-proxy.js')

const cleanups = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
})

describe('studio hub proxy spill directory', () => {
  it('creates the proxy with the session spill directory and spills a body over the budget there', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-studio-spill-'))
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }))
    const bodyDir = path.join(root, 'net-bodies')
    let seenProxy = null
    const startLanHub = async ({ netProxy }) => {
      seenProxy = netProxy
      return { port: 1, stop: async () => {}, events: [], log: [] }
    }
    const hub = studioHub({
      host: '10.0.0.1',
      cfg: { rootDir: root },
      seam: { bodyDir, startLanHub, env: { BRIGHTTEST_HUB_TOKEN: 'a'.repeat(32) } },
    })
    hub.started({})
    await hub.ready()
    expect(seenProxy).not.toBeNull()
    cleanups.push(async () => {
      await hub.stop()
    })

    const server = http.createServer((req, res) => {
      seenProxy.handle(req, res, targetFromPath(req.url)).catch(() => res.destroy())
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    cleanups.push(
      () =>
        new Promise((r) => {
          server.closeAllConnections()
          server.close(r)
        }),
    )
    seenProxy.ruleSet.addConfig([{ url: 'https://h.test/**', status: 200 }])
    const big = Buffer.alloc(2 * 1024 * 1024, 97)
    await new Promise((resolve, reject) => {
      const req = http.request(
        `http://127.0.0.1:${server.address().port}/bt/t/net/;https://h.test/up`,
        { method: 'POST', agent: false },
        (res) => {
          res.resume()
          res.on('end', resolve)
        },
      )
      req.on('error', reject)
      req.end(big)
    })
    await seenProxy.settled()
    const files = seenProxy.bodyFiles()
    expect(files).toHaveLength(1)
    expect(files[0].startsWith(bodyDir)).toBe(true)
    expect(fs.statSync(files[0]).size).toBe(big.length)
  })
})
