import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'module'
import fs from 'fs'
import os from 'os'
import path from 'path'

const require = createRequire(import.meta.url)
const { startHarness, request } = require('./fixtures/net/harness.js')
const { createOrigin } = require('./fixtures/fake-origin/server.js')
const soak = require('../scripts/soak-net-proxy.js')

const cleanups = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
})
async function harness(o) {
  const h = await startHarness(o)
  cleanups.push(() => h.stop())
  return h
}
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-budget-'))
  cleanups.push(() => fs.rmSync(d, { recursive: true, force: true }))
  return d
}
const kb = (n, ch = 'x') => ch.repeat(n * 1024)

describe('proxy ring byte budget', () => {
  it('evicts the oldest entries until the total is under the byte budget', async () => {
    const h = await harness({ ringBytes: 350 * 1024 })
    h.proxy.ruleSet.addConfig([{ url: 'https://h.test/**', status: 200, body: kb(100) }])
    for (let i = 0; i < 8; i++) await request(`${h.base}https://h.test/n${i}`)
    expect(h.proxy.bodyBytes).toBeLessThanOrEqual(350 * 1024)
    expect(h.proxy.size).toBe(3)
    expect(h.proxy.requests().map((r) => r.url)).toEqual([
      'https://h.test/n5',
      'https://h.test/n6',
      'https://h.test/n7',
    ])
  })

  it('writes a body over the threshold to the spill dir, drops the memory copy and reads it back through getBody', async () => {
    const bodyDir = path.join(tmp(), 'bodies')
    const h = await harness({ bodyDir, spillBytes: 1024 })
    h.proxy.ruleSet.addConfig([{ url: 'https://h.test/**', status: 200, body: kb(5, 'r') }])
    const sent = kb(4, 'q')
    await request(`${h.base}https://h.test/p`, { method: 'POST', body: sent })
    await h.proxy.settled()
    expect(h.proxy.bodyFiles()).toHaveLength(2)
    expect(h.proxy.memoryBodyBytes).toBe(0)
    const ev = h.events.find((e) => e.kind === 'net.response').data
    expect(h.proxy.getBody(ev.bodyRef).toString()).toBe(kb(5, 'r'))
    const reqRef = h.events.find((e) => e.kind === 'net.request').data.bodyRef
    expect(h.proxy.getBody(reqRef).toString()).toBe(sent)
    expect(h.proxy.requests()[0].body).toBe(sent) // request body read back from disk
    expect(h.proxy.entry(ev.id).reqBody.toString()).toBe(sent)
  })

  it('keeps the body in memory and logs a warning when the spill dir is unwritable', async () => {
    const dir = tmp()
    const notADir = path.join(dir, 'file')
    fs.writeFileSync(notADir, 'x')
    const warns = []
    const h = await harness({ bodyDir: path.join(notADir, 'bodies'), spillBytes: 1024, warn: (m) => warns.push(m) })
    h.proxy.ruleSet.addConfig([{ url: 'https://h.test/**', status: 200, body: kb(5, 'r') }])
    await request(`${h.base}https://h.test/a`)
    await h.proxy.settled()
    const ev = h.events.find((e) => e.kind === 'net.response').data
    expect(h.proxy.getBody(ev.bodyRef).toString()).toBe(kb(5, 'r'))
    expect(h.proxy.spillFailures).toBe(1)
    expect(warns.some((w) => /cannot spill/.test(w))).toBe(true)
  })

  it('caps the recorded list, counts the overflow and logs a warning', async () => {
    const o = createOrigin({ port: 0 })
    const info = await o.start()
    cleanups.push(() => o.stop())
    const warns = []
    const h = await harness({
      upstreamHosts: [`127.0.0.1:${info.port}`],
      unmatched: 'passthrough',
      record: true,
      recordedMaxEntries: 3,
      warn: (m) => warns.push(m),
    })
    for (let i = 0; i < 6; i++) await request(`${h.base}${info.url}/large?kb=1&i=${i}`)
    expect(h.proxy.har().log.entries).toHaveLength(3)
    expect(h.proxy.recordedOverflow).toBe(3)
    expect(warns.filter((w) => /recorded exchange list is full/.test(w))).toHaveLength(1)
  })

  it('scaled soak: memory stays under a generous ceiling (300 requests of 300 KB, spill on)', async () => {
    const r = await soak.run({ requests: 300, kb: 300, spill: true })
    // Ceiling is deliberately loose (no forced GC under vitest): 90 MB of bodies would be held without the budget.
    expect(r.endBytes - r.startBytes).toBeLessThan(80 * 1024 * 1024)
    expect(r.memoryBodyBytes).toBe(0)
  }, 60000)
})
