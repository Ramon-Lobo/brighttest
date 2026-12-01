import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const lease = require('../lib/device-lease.js')
const dc = require('../lib/device-command.js')
const { StudioLease } = require('../lib/studio/lease.js')

// `device ask-release`: it only leaves a request on the lease. Temp lease dir, documentation addresses, fake clock.
const HOST = '192.0.2.5'
const cli = path.join(__dirname, '..', 'bin', 'cli.js')
const KEYS = [
  'BRIGHTTEST_CACHE',
  'BRIGHTTEST_LEASE_DIR',
  'BRIGHTTEST_LEASE',
  'ROKU_HOST',
  'ROKU_PASSWORD',
  'ROKU_ECP_PORT',
]
const saved = {}
let dir, out, err, clock
const made = []

const seams = () => ({
  dir,
  now: () => clock.t,
  sleep: async (ms) => {
    clock.t += ms
    await new Promise((r) => setImmediate(r))
  },
  timers: false,
  identity: {},
})
const other = (extra = {}) =>
  lease.acquire({
    ...seams(),
    host: HOST,
    agent: 'device-qa#1',
    purpose: 'e2e run',
    pid: process.ppid,
    waitMs: 0,
    exitOnLost: false,
    ...extra,
  })
const studio = () => {
  const s = new StudioLease({
    host: HOST,
    cfg: { deviceLease: { studioIdle: '10m', studioYield: '60s', wait: '30s' } },
    env: { BRIGHTTEST_LEASE_DIR: dir },
    now: () => clock.t,
    log: () => {},
    acquireOpts: seams(),
  })
  made.push(s)
  return s
}
const ask = (o = {}, deps = {}) =>
  dc.cmdAskRelease({ deviceAction: 'ask-release', host: HOST, as: 'dev#2', ...o }, deps)
const stdout = () => out.mock.calls.map((c) => c.join(' ')).join('\n')
const store = () => lease.createStore({ dir })
const holderOf = () =>
  store()
    .status({ key: undefined })
    .find((s) => s.holder)

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-ask-release-'))
  clock = { t: Date.now() }
  for (const k of KEYS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
  process.env.BRIGHTTEST_CACHE = path.join(dir, 'devices.json')
  process.env.BRIGHTTEST_LEASE_DIR = dir
  out = vi.spyOn(console, 'log').mockImplementation(() => {})
  err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})
afterEach(() => {
  for (const s of made.splice(0)) {
    try {
      s.release('test over')
    } catch {
      /* gone */
    }
  }
  vi.restoreAllMocks()
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('device ask-release', () => {
  it('says the device is free and exits 0 when nobody holds it', async () => {
    expect(await ask()).toBe(0)
    expect(stdout()).toMatch(/free: nothing to release/)
  })

  it('releases an idle Studio at once so the next waiter can take the device', async () => {
    const s = studio()
    expect(await s.ensure({ user: true })).toBe(true)
    // Studio reads the request on its tick; the command waits for that and reports the release.
    const code = await ask({}, { sleep: async () => s.tick(), settleMs: 2000 })
    expect(code).toBe(0)
    expect(stdout()).toMatch(/Studio was idle and yielded/)
    expect(s.holding).toBe(false)
    const waiter = await other()
    expect(waiter.lost).toBeFalsy()
    waiter.release()
  })

  it('records the request but keeps the lease while Studio is running a flow', async () => {
    const s = studio()
    await s.ensure({ user: true })
    await s.during(async () => {
      await ask({}, { sleep: async () => s.tick(), settleMs: 300 })
      s.tick()
    })
    expect(s.holding).toBe(true)
    expect(stdout()).toMatch(/not released|has not released/)
    const h = holderOf()
    expect(h.releaseRequest.by).toBe('dev#2')
  })

  it('records the request only for a command holder and never releases it', async () => {
    const held = await other()
    expect(await ask()).toBe(0)
    expect(stdout()).toMatch(/device-qa#1/)
    expect(stdout()).toMatch(/was not released/)
    const h = holderOf()
    expect(h.holder.leaseId).toBe(held.record.leaseId)
    expect(h.releaseRequest.by).toBe('dev#2')
    held.release()
  })

  it('shows the pending request in device status', async () => {
    const held = await other()
    await ask()
    out.mockClear()
    expect(await dc.run({ deviceAction: 'status', host: HOST }, {})).toBe(0)
    expect(stdout()).toMatch(/release requested by dev#2/)
    held.release()
  })

  it('ignores a request left for an earlier holder', async () => {
    const first = await other()
    await ask()
    first.release()
    const second = await other()
    expect(holderOf().releaseRequest).toBeUndefined()
    second.release()
  })

  it('exits 2 when several devices are cached and no host is given', async () => {
    fs.writeFileSync(
      process.env.BRIGHTTEST_CACHE,
      JSON.stringify({
        lastHost: '192.0.2.2',
        devices: {
          '192.0.2.1': { password: 'a', lastUsed: Date.now() },
          '192.0.2.2': { password: 'b', lastUsed: Date.now() },
        },
      }),
    )
    expect(await dc.cmdAskRelease({ deviceAction: 'ask-release' }, {})).toBe(2)
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toMatch(/multiple devices are cached/)
  })
})

describe('device help', () => {
  it('lists ask-release', () => {
    const r = spawnSync(process.execPath, [cli, 'device', '--help'], { encoding: 'utf8', timeout: 20000 })
    expect(r.status).toBe(0)
    expect(r.stdout).toMatch(/device ask-release/)
  })
})
