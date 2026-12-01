import { describe, it, expect, afterEach, vi } from 'vitest'
import { createRequire } from 'module'
import fs from 'fs'
import os from 'os'
import path from 'path'

const require = createRequire(import.meta.url)
const rules = require('../lib/instrument/net-rules.js')
const { startHarness, request } = require('./fixtures/net/harness.js')

const cleanups = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()()
})
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-bodyio-'))
  cleanups.push(() => fs.rmSync(d, { recursive: true, force: true }))
  return d
}

describe('file mock body cache', () => {
  it('reads an unchanged file once and re-reads after its mtime changes', () => {
    const root = tmp()
    const f = path.join(root, 'body.json')
    fs.writeFileSync(f, '{"a":1}')
    const spy = vi.spyOn(fs, 'readFileSync')
    const count = () => spy.mock.calls.filter((c) => String(c[0]).endsWith('body.json')).length
    expect(rules.resolveBody({ file: 'body.json' }, root).toString()).toBe('{"a":1}')
    expect(rules.resolveBody({ file: 'body.json' }, root).toString()).toBe('{"a":1}')
    expect(count()).toBe(1)
    fs.writeFileSync(f, '{"a":22}')
    const t = new Date(Date.now() + 5000)
    fs.utimesSync(f, t, t)
    expect(rules.resolveBody({ file: 'body.json' }, root).toString()).toBe('{"a":22}')
    expect(count()).toBe(2)
  })

  it('keeps the missing-file error text', () => {
    expect(() => rules.resolveBody({ file: 'nope.json' }, tmp())).toThrow('file not found: nope.json')
  })
})

describe('file mock on the request path', () => {
  it('makes no synchronous fs calls on a file mock hit, including the first', async () => {
    const root = tmp()
    fs.writeFileSync(path.join(root, 'body.json'), '{"a":1}')
    const h = await startHarness({ root })
    cleanups.push(() => h.stop())
    h.proxy.ruleSet.addConfig([{ url: 'https://h.test/**', status: 200, file: 'body.json' }])
    const names = ['realpathSync', 'statSync', 'readFileSync', 'lstatSync', 'existsSync']
    const spies = names.map((n) => vi.spyOn(fs, n))
    for (let i = 0; i < 3; i++) {
      const r = await request(`${h.base}https://h.test/n${i}`)
      expect(String(r.body)).toBe('{"a":1}')
    }
    expect(spies.flatMap((s) => s.mock.calls.map((c) => String(c[0]))).filter((p) => p.startsWith(root))).toEqual([])
  })
})

describe('spill and eviction I/O', () => {
  it('spills over-budget bodies without synchronous file calls on the request path and reads them back', async () => {
    const bodyDir = path.join(tmp(), 'bodies')
    const h = await startHarness({ bodyDir, spillBytes: 1024, ringBytes: 12 * 1024 })
    cleanups.push(() => h.stop())
    h.proxy.ruleSet.addConfig([{ url: 'https://h.test/**', status: 200, body: 'r'.repeat(5 * 1024) }])
    const names = ['writeFileSync', 'mkdirSync', 'unlinkSync', 'readFileSync', 'appendFileSync']
    const spies = names.map((n) => vi.spyOn(fs, n))
    for (let i = 0; i < 4; i++)
      await request(`${h.base}https://h.test/n${i}`, { method: 'POST', body: 'q'.repeat(2048) })
    const sync = spies.flatMap((s) => s.mock.calls.map((c) => String(c[0]))).filter((p) => p.startsWith(bodyDir))
    expect(sync).toEqual([])
    await h.proxy.settled()
    // eviction removed files of dropped entries; the survivors read back
    expect(h.proxy.bodyFiles().length).toBeLessThan(8)
    expect(fs.readdirSync(bodyDir).length).toBe(h.proxy.bodyFiles().length)
    const ev = h.events.filter((e) => e.kind === 'net.response').pop().data
    expect(h.proxy.getBody(ev.bodyRef).toString()).toBe('r'.repeat(5 * 1024))
  })
})

describe('requestIds', () => {
  it('returns the same ids as requests()', async () => {
    const h = await startHarness({})
    cleanups.push(() => h.stop())
    h.proxy.ruleSet.addConfig([{ url: 'https://h.test/**', status: 200, body: 'ok' }])
    for (let i = 0; i < 3; i++) await request(`${h.base}https://h.test/n${i}`)
    expect(h.proxy.requestIds()).toEqual(h.proxy.requests().map((e) => e.id))
    expect(h.proxy.requestIds()).toHaveLength(3)
  })
})
