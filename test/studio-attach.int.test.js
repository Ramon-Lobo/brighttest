import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'

const require = createRequire(import.meta.url)
const studio = require('../lib/studio/server.js')
const lease = require('../lib/device-lease.js')
const { createEventLog } = require('../lib/instrument/events.js')
const { createStateOps } = require('../lib/instrument/state-ops.js')
const { startHarness, request } = require('./fixtures/net/harness.js')
const { createFakeRoku } = require('./fixtures/fake-roku/server.js')
const cli = path.join(__dirname, '..', 'bin', 'cli.js')

// `state get --studio` and `net list --studio` through bin/cli.js against a real Studio server in this process:
// a fake Roku on loopback, a fake hub (state ops) and a real net proxy fed one request. The CLI runs in a child
// process (async, so this process keeps serving). The Studio holds the device under a temp lease dir; the CLI
// takes none. Values are fixtures, not credentials.
let dir, proj, fake, server, port, ecpPort, harness, hub
const env = () => ({
  PATH: process.env.PATH,
  HOME: proj,
  BRIGHTTEST_LEASE_DIR: path.join(dir, 'leases'),
  BRIGHTTEST_CACHE: path.join(dir, 'devices.json'),
  ROKU_ECP_PORT: String(ecpPort),
})
const bt = (args, extra = {}) =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      [cli, ...args],
      { cwd: proj, env: { ...env(), ...extra }, timeout: 60000 },
      (e, stdout, stderr) =>
        resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: stdout, err: stderr }),
    )
  })
const getApi = (p) =>
  new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: p }, (res) => {
        let b = ''
        res.on('data', (c) => (b += c))
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b) }))
      })
      .on('error', reject)
  })
const post = (p, body) =>
  new Promise((resolve, reject) => {
    const r = http.request(
      { host: '127.0.0.1', port, method: 'POST', path: p, headers: { 'Content-Type': 'application/json' } },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode))
      },
    )
    r.on('error', reject)
    r.end(JSON.stringify(body))
  })

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-studio-attach-'))
  proj = path.join(dir, 'proj')
  fs.mkdirSync(path.join(dir, 'leases'), { recursive: true })
  fs.mkdirSync(proj)
  // The project's own masks: Studio does not know them (it was started without this config).
  fs.writeFileSync(
    path.join(proj, 'brighttest.json'),
    JSON.stringify({
      instrument: { state: { redact: { paths: ['global.user.tier'] } }, net: { redact: { headers: ['x-demo-key'] } } },
    }),
  )
  fake = createFakeRoku({ scenario: 'healthy', ecpPort: 0, installerPort: 0, consolePort: 0, debugPort: 0 })
  ecpPort = (await fake.start()).ecpPort
  fake.setAgentText(
    JSON.stringify({
      v: 1,
      seq: 7,
      snapshot: {
        layers: { global: { user: { tier: 'free', nickname: 'Zed', token: 'tok-1' } }, scene: { current: 'Home' } },
      },
      truncated: [],
    }),
  )
  Object.assign(process.env, {
    ROKU_ECP_PORT: String(ecpPort),
    BRIGHTTEST_LEASE_DIR: path.join(dir, 'leases'),
    BRIGHTTEST_CACHE: path.join(dir, 'devices.json'),
  })
  const log = createEventLog({ sessionId: 'sess1' })
  const bus = new EventEmitter()
  hub = {
    sessionId: 'sess1',
    hellos: 1,
    lastHelloAt: 1000,
    log,
    stateOps: createStateOps({ session: 'sess1' }),
    events: bus,
    push: () => {
      throw new Error('the CLI must never push a command')
    },
  }
  harness = await startHarness({
    redact: {},
    emit: (k, d) => bus.emit('event', log.push({ src: 'hub', kind: k, data: d })),
  })
  harness.proxy.ruleSet.add({ id: 'a', url: 'https://api.example.test/v1/*', status: 200, json: { ok: true } })
  await request(harness.base + 'https://user:hunter2@api.example.test/v1/home?page=1', {
    headers: { 'x-demo-key': 'key-abc-123', 'x-ok': 'fine' },
  })
  server = await studio.start({
    host: '127.0.0.1',
    password: 'rokudev-test',
    port: 0,
    rootDir: dir,
    net: {
      proxy: harness.proxy,
      hub,
      events: bus,
      log,
      redactPaths: ['global.user.nickname'],
      redact: {},
      hello: () => ({ hellos: 4, agentHellos: 1, netHellos: 3, lastHelloAt: 1 }),
    },
    leaseOpts: { acquireOpts: { dir: path.join(dir, 'leases'), timers: false, identity: {} }, tickMs: 20 },
  })
  port = server.address().port
  expect(await post('/api/lease', { action: 'acquire' })).toBe(200)
})
afterAll(async () => {
  server.close()
  await harness.stop()
  await fake.stop()
  delete process.env.ROKU_ECP_PORT
  delete process.env.BRIGHTTEST_LEASE_DIR
  delete process.env.BRIGHTTEST_CACHE
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('--studio through bin/cli.js against a real Studio', () => {
  it('the lease record names the Studio and its port', () => {
    const [s] = lease.status({ env: { BRIGHTTEST_LEASE_DIR: path.join(dir, 'leases') } })
    expect(s.holder.holder.purpose).toBe(`studio :${port}`)
  })

  it('state get --studio equals /api/state after the local re-mask, and takes no lease', async () => {
    const before = fs.readdirSync(path.join(dir, 'leases'))
    const api = await getApi('/api/state?fresh=1')
    expect(api.json.layers.global.state.user).toEqual({
      tier: 'free',
      nickname: '<redacted:nickname>',
      token: '<redacted:token>',
    })
    const r = await bt(['state', 'get', '--studio', '--host', '127.0.0.1', '--json'])
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    const o = JSON.parse(r.out)
    expect(o).toMatchObject({ source: 'agent', via: 'studio', studio: `http://127.0.0.1:${port}` })
    expect(o.value.global.user).toEqual({
      tier: '<redacted:tier>', // masked by the CLI's own config only
      nickname: '<redacted:nickname>',
      token: '<redacted:token>',
    })
    expect(o.value.scene).toEqual(api.json.layers.scene.state)
    expect(JSON.stringify(o)).not.toMatch(/Zed|tok-1|free/)
    expect(fs.readdirSync(path.join(dir, 'leases'))).toEqual(before)
    // still the Studio's lease afterwards
    expect(lease.status({ env: { BRIGHTTEST_LEASE_DIR: path.join(dir, 'leases') } })[0].holder.holder.purpose).toBe(
      `studio :${port}`,
    )
  })

  it('state get --studio narrows with --layer and --path (human mode)', async () => {
    const r = await bt(['state', 'get', '--studio', '--host', '127.0.0.1', '--layer', 'scene', '--path', 'current'])
    expect(r.code).toBe(0)
    expect(r.out).toBe('"Home"\n')
    expect(r.err).toMatch(new RegExp(`via Studio :${port}, layer scene, path current`))
  })

  it('--studio-url needs no host', async () => {
    const r = await bt(['state', 'get', '--studio-url', `http://127.0.0.1:${port}`, '--layer', 'scene', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.out).value).toEqual({ current: 'Home' })
  })

  it('net list --studio shows the masked row, the header and no userinfo or key', async () => {
    const r = await bt(['net', 'list', '--studio', '--host', '127.0.0.1', '--json'])
    expect(r.code).toBe(0)
    expect(r.out).not.toMatch(/hunter2|key-abc-123/)
    const row = JSON.parse(r.out.trim().split('\n')[0])
    expect(row).toMatchObject({ method: 'GET', status: 200, url: 'https://api.example.test/v1/home?page=1' })
    expect(row.headers['x-ok']).toBe('fine')
    expect(r.err).toMatch(new RegExp(`via Studio :${port}, 1 of 1 request, hellos agent 1 / net`))
  })

  it('exit 69 when no Studio holds the device', async () => {
    const r = await bt(['state', 'get', '--studio', '--host', '127.0.0.2'])
    expect(r.code).toBe(69)
    expect(r.err).toMatch(/no Studio holds 127.0.0.2/)
  })

  it('exit 75 when another holder has the device', async () => {
    const other = await lease.acquire({
      dir: path.join(dir, 'leases'),
      key: '127.0.0.3_p' + ecpPort,
      agent: 'device-qa#1',
      purpose: 'e2e run',
      pid: process.ppid,
      waitMs: 0,
      exitOnLost: false,
      timers: false,
      identity: {},
    })
    try {
      const r = await bt(['net', 'list', '--studio', '--host', '127.0.0.3'])
      expect(r.code).toBe(75)
      expect(r.err).toMatch(/held by device-qa#1 \(e2e run\), not by a Studio/)
    } finally {
      other.release()
    }
  })

  it('a dead --studio-url is exit 69', async () => {
    const r = await bt(['state', 'get', '--studio-url', 'http://127.0.0.1:1'])
    expect(r.code).toBe(69)
  })

  it('a Studio that yielded the device is exit 69 and is not woken by the read', async () => {
    expect(await post('/api/lease', { action: 'release' })).toBe(200)
    const reads = fake.log.filter((e) => e.endpoint === '/query/sgnodes/all').length
    const r = await bt(['state', 'get', '--studio', '--host', '127.0.0.1'])
    expect(r.code).toBe(69)
    expect(fake.log.filter((e) => e.endpoint === '/query/sgnodes/all').length).toBe(reads)
    expect(lease.status({ env: { BRIGHTTEST_LEASE_DIR: path.join(dir, 'leases') } })[0].holder).toBeNull()
  })
})
