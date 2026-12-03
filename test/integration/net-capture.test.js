import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'
import { execFile } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { run } = require('../../lib/net-capture.js')
const hubMod = require('../../lib/instrument/hub.js')
const cli = path.join(__dirname, '..', '..', 'bin', 'cli.js')

const TOKEN = 'b'.repeat(32)
const DEVICE = '192.168.1.50'
const cleanup = []
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f()
})

function req(port, p, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method }, (res) => {
      let b = ''
      res.on('data', (c) => (b += c))
      res.on('end', () => resolve({ status: res.statusCode, body: b }))
    })
    r.on('error', reject)
    r.end(body)
  })
}

async function fakeUpstream() {
  const seen = []
  const srv = http.createServer((q, s) => {
    seen.push(q.url)
    s.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'sid=SECRETCOOKIE' })
    s.end(JSON.stringify({ ok: true, secret: 'RESPONSEBODYSECRET' }))
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  cleanup.push(() => new Promise((r) => srv.close(r)))
  return { port: srv.address().port, seen }
}

// A real hub and net proxy; only the device peer check (loopback stands in for the device) and the lease are faked.
function setup(upPort, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-capture-int-'))
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }))
  const proc = new EventEmitter()
  proc.pid = process.pid + 100000
  const lease = { leaseId: 'lease-int', lost: false, expired: false, onLost: null, onExpire: null, release() {} }
  let hub = null
  const err = []
  const out = []
  const deps = {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    env: { BRIGHTTEST_HUB_TOKEN: TOKEN },
    process: proc,
    tmpdir: dir,
    deviceCommand: {
      ambiguousHostMessage: () => null,
      resolveTarget: () => ({ host: DEVICE, password: null, source: 'flag', ecpPort: 8060 }),
      announceCachedHost: () => {},
    },
    acquireForLane: async () => ({ lease }),
    startLanHub: async (o) => {
      hub = await hubMod.startLanHub(o)
      return hub
    },
    hubExtra: { bindHost: '127.0.0.1', port: 0, peerOf: () => DEVICE },
  }
  const cfg = {
    stagingDir: path.join(dir, 'stage'),
    instrument: {
      net: { upstreamHosts: [`127.0.0.1:${upPort}`], redact: { query: ['sig'] } },
      hub: { port: 8790 },
    },
  }
  cleanup.push(async () => {
    proc.emit('SIGINT') // a failed assertion must not leave a running capture behind
    if (hub) await hub.stop()
  })
  return { deps, cfg, dir, proc, out, err, lease, hub: () => hub, ...extra }
}

async function untilHub(s) {
  const t0 = Date.now()
  while (!s.hub() && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 10))
  expect(s.hub()).toBeTruthy()
  return s.hub().port
}

describe('net capture with a real hub (loopback stands in for the device)', () => {
  it('records proxied exchanges to NDJSON and HAR with redaction, then stops cleanly', async () => {
    const up = await fakeUpstream()
    const s = setup(up.port)
    const out = path.join(s.dir, 'cap.ndjson')
    const har = path.join(s.dir, 'cap.har')
    const done = run({ out, har, duration: '30s', json: true }, s.cfg, s.deps)
    const port = await untilHub(s)

    const hello = await req(port, `/bt/${TOKEN}/hello?role=net`)
    expect(JSON.parse(hello.body)).toMatchObject({ active: true })
    const target = `http://127.0.0.1:${up.port}/items?sig=SIGVALUE&page=2`
    const base = JSON.parse(hello.body).netBase
    for (let i = 0; i < 3; i++) {
      const r = await req(port, `${base}${target}`, { method: 'POST', body: 'REQBODYSECRET' })
      expect(r.status).toBe(200)
    }
    // a host that is not allowed is refused, and shows as a refused row
    const refused = await req(port, `${base}http://127.0.0.1:1/blocked`)
    expect(refused.status).toBe(403)

    s.proc.emit('SIGINT')
    expect(await done).toBe(0)

    const lines = fs
      .readFileSync(out, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    expect(lines).toHaveLength(4)
    expect(lines.filter((l) => l.source === 'passthrough')).toHaveLength(3)
    expect(lines.find((l) => l.source === 'refused')).toMatchObject({ status: 403 })
    const text = fs.readFileSync(out, 'utf8') + s.out.join('')
    for (const secret of ['SIGVALUE', 'REQBODYSECRET', 'RESPONSEBODYSECRET', 'SECRETCOOKIE'])
      expect(text).not.toContain(secret)
    expect(lines[0]).not.toHaveProperty('body')
    expect(lines[0]).toMatchObject({ method: 'POST', host: `127.0.0.1:${up.port}` })

    const harText = fs.readFileSync(har, 'utf8')
    // The HAR keeps bodies as the other HAR writers do; with no body rules configured they are not masked.
    expect(harText).toContain('REQBODYSECRET')
    expect(harText).toContain('RESPONSEBODYSECRET')
    expect(s.err.join('')).toContain('the HAR keeps request and response bodies')
    expect(JSON.parse(harText).log.entries).toHaveLength(3)
    expect(harText).not.toContain('SIGVALUE')
    expect(harText).not.toContain('SECRETCOOKIE')

    // streamed rows on stdout: three passthrough plus the refused one
    expect(s.out.join('').trim().split('\n')).toHaveLength(4)
    const e = s.err.join('')
    expect(e).toContain('hellos agent 0 / net 1')
    expect(e).toContain('relaunch the app')
    expect(e).toContain('1 refused')

    // nothing left: hub port closed, body dir gone, handlers removed
    await expect(req(port, `/bt/${TOKEN}/hello`)).rejects.toBeTruthy()
    expect(fs.existsSync(path.join(s.dir, `brighttest-capture-${s.proc.pid}`))).toBe(false)
    expect(s.proc.listenerCount('SIGINT') + s.proc.listenerCount('SIGTERM') + s.proc.listenerCount('exit')).toBe(0)
  })

  it('with body rules set the HAR masks the matching keys and no warning is printed', async () => {
    const up = await fakeUpstream()
    const s = setup(up.port)
    s.cfg.instrument.net.redact = { bodyKeys: ['secret'] }
    const har = path.join(s.dir, 'rules.har')
    const done = run({ har, quiet: true, duration: '30s', out: path.join(s.dir, 'r.ndjson') }, s.cfg, s.deps)
    const port = await untilHub(s)
    const base = JSON.parse((await req(port, `/bt/${TOKEN}/hello?role=net`)).body).netBase
    expect((await req(port, `${base}http://127.0.0.1:${up.port}/items`)).status).toBe(200)
    s.proc.emit('SIGINT')
    expect(await done).toBe(0)
    const harText = fs.readFileSync(har, 'utf8')
    expect(harText).not.toContain('RESPONSEBODYSECRET')
    expect(harText).toContain('redacted')
    expect(s.err.join('')).not.toContain('the HAR keeps request and response bodies')
  })

  it('the NDJSON keeps every request when the proxy ring evicts older ones', async () => {
    const up = await fakeUpstream()
    const s = setup(up.port)
    const { createNetProxy } = require('../../lib/instrument/net-proxy.js')
    s.deps.createNetProxy = (o) => createNetProxy({ ...o, ringMax: 3 })
    const out = path.join(s.dir, 'ring.ndjson')
    const done = run({ quiet: true, duration: '30s', out }, s.cfg, s.deps)
    const port = await untilHub(s)
    const base = JSON.parse((await req(port, `/bt/${TOKEN}/hello?role=net`)).body).netBase
    for (let i = 0; i < 40; i++) await req(port, `${base}http://127.0.0.1:${up.port}/i/${i}`)
    s.proc.emit('SIGINT')
    expect(await done).toBe(0)
    const lines = fs.readFileSync(out, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(40)
    expect(JSON.parse(lines[0]).url).toContain('/i/0')
    expect(JSON.parse(lines[39]).url).toContain('/i/39')
  })

  it('the duration stops it with no signal and frees the hub', async () => {
    const up = await fakeUpstream()
    const s = setup(up.port)
    const code = await run({ duration: '300ms', quiet: true, out: path.join(s.dir, 'd.ndjson') }, s.cfg, s.deps)
    expect(code).toBe(0)
    expect(fs.readFileSync(path.join(s.dir, 'd.ndjson'), 'utf8')).toBe('')
    await expect(req(s.hub().port, `/bt/${TOKEN}/hello`)).rejects.toBeTruthy()
  })

  it('a lost lease stops the hub and exits 77', async () => {
    const up = await fakeUpstream()
    const s = setup(up.port)
    const done = run({ duration: '30s', quiet: true, out: path.join(s.dir, 'l.ndjson') }, s.cfg, s.deps)
    const port = await untilHub(s)
    expect((await req(port, `/bt/${TOKEN}/hello?role=net`)).status).toBe(200)
    s.lease.onLost('reclaimed')
    expect(await done).toBe(77)
    await expect(req(port, `/bt/${TOKEN}/hello`)).rejects.toBeTruthy()
  })

  it('wraps a command, returns its exit code and ends the capture', async () => {
    const up = await fakeUpstream()
    const s = setup(up.port)
    s.lease.spawn = (cmd, args, o) => require('node:child_process').spawn(cmd, args, o)
    const code = await run(
      { cmd: [process.execPath, '-e', 'process.exit(3)'], quiet: true, out: path.join(s.dir, 'w.ndjson') },
      s.cfg,
      s.deps,
    )
    expect(code).toBe(3)
    await expect(req(s.hub().port, `/bt/${TOKEN}/hello`)).rejects.toBeTruthy()
  })
})

describe('brighttest net capture through bin/cli.js', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-capture-cli-'))
  const env = { ...process.env, ROKU_HOST: '', ROKU_PASSWORD: '', BRIGHTTEST_HUB_TOKEN: '', HOME: cwd }
  const exec = (args) =>
    new Promise((resolve) =>
      execFile(process.execPath, [cli, ...args], { cwd, env }, (e, stdout, stderr) =>
        resolve({ code: e ? e.code : 0, stdout, stderr }),
      ),
    )
  it('prints the help with the capture flags and exits 0', async () => {
    const r = await exec(['net', 'capture', '--help'])
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('brighttest net capture')
    expect(r.stdout).toContain('--duration')
    expect(r.stdout).toContain('--ecp-port')
    expect(r.stdout).toContain('upstreamHosts')
  })
  it('refuses a missing token with exit 2 before any device contact', async () => {
    const r = await exec(['net', 'capture', '--host', '192.0.2.1'])
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/BRIGHTTEST_HUB_TOKEN|upstreamHosts/)
  })
  it('refuses capture flags on other net actions and a bare --', async () => {
    expect((await exec(['net', 'token', '--ensure', '--duration', '5s'])).code).toBe(2)
    expect((await exec(['net', 'capture', '--'])).code).toBe(2)
    expect((await exec(['net', 'capture', 'extra'])).code).toBe(2)
    expect((await exec(['net', 'capture', '--ensure'])).code).toBe(2)
  })
})
