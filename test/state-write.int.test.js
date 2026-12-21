import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { runSet, runSnapshot } = require('../lib/state-write.js')
const hubMod = require('../lib/instrument/hub.js')
const dcReal = require('../lib/device-command.js')
const { createFakeRoku } = require('./fixtures/fake-roku/server.js')
const cli = path.join(__dirname, '..', 'bin', 'cli.js')

// Integration, no device: a fake ECP device publishes the agent node, the hub is the real startLanHub (loopback stands
// in for the device peer), and a fake agent says hello, long-polls for commands and acks them over HTTP like the app.
// The lease is the real lease code in a temp directory. Values are fixtures, not credentials.
const TOKEN = 'cd'.repeat(16)
const PEER = '192.168.1.50'
const SECRET = 'INT-SENTINEL-4471'
const DOC = { v: 1, seq: 1, snapshot: { layers: { global: { user: { tier: 'free' } }, scene: { focus: 'a' } } } }
const cleanup = []
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f()
})

async function boot({ agentText = JSON.stringify(DOC), tree } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-state-write-int-'))
  const leaseDir = path.join(dir, 'lease')
  fs.mkdirSync(leaseDir)
  const stub = createFakeRoku({ scenario: 'healthy', agentText, ...(tree ? { tree } : {}) })
  const a = await stub.start()
  cleanup.push(async () => {
    await stub.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const proc = new EventEmitter()
  const out = []
  const err = []
  const seen = { cmds: [], hubs: [], hubOpts: [], acks: [] }
  const env = { BRIGHTTEST_HUB_TOKEN: TOKEN, BRIGHTTEST_LEASE_DIR: leaseDir, BRIGHTTEST_AGENT: 'int#1' }
  let agentAbort = null
  const agent = (script) => {
    agentAbort = new AbortController()
    const { signal } = agentAbort
    return (hub) => {
      const base = `http://127.0.0.1:${hub.port}/bt/${TOKEN}`
      void (async () => {
        try {
          const h = await (await fetch(`${base}/hello`, { signal })).json()
          let after = h.seq
          while (!signal.aborted) {
            const r = await fetch(`${base}/cmd?session=${h.session}&after=${after}`, { signal })
            if (r.status !== 200) continue
            for (const c of await r.json()) {
              after = Math.max(after, c.seq)
              if (c.op !== 'subscribe') seen.cmds.push(c) // the hub's own cadence command is not a state command
              const res = script ? script(c) : { result: {} }
              const lines = ['received', 'applied'].map((phase) =>
                JSON.stringify({
                  kind: 'cmd.ack',
                  session: h.session,
                  data: {
                    id: c.id,
                    seq: c.seq,
                    phase,
                    ok: !(res.error && phase === 'applied'),
                    ...(phase === 'applied' && res.error ? { error: res.error } : {}),
                    ...(phase === 'applied' && res.result ? { result: res.result } : {}),
                  },
                }),
              )
              await fetch(`${base}/events`, { method: 'POST', body: lines.join('\n'), signal })
            }
          }
        } catch {
          /* aborted or hub stopped */
        }
      })()
    }
  }
  cleanup.push(() => agentAbort && agentAbort.abort())
  const mk = (script, { hello = true } = {}) => {
    const onHub = hello ? agent(script) : () => {}
    return {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      env,
      process: proc,
      isTTY: false,
      deviceCommand: {
        ...dcReal,
        ambiguousHostMessage: () => null,
        resolveTarget: () => ({ host: '127.0.0.1', password: null, source: 'flag', ecpPort: a.ecpPort }),
        announceCachedHost: () => {},
      },
      startLanHub: async (o) => {
        seen.hubOpts.push(o)
        const hub = await hubMod.startLanHub({ ...o, deviceHost: PEER }) // the hub answers one peer: the fake device address
        seen.hubs.push(hub)
        onHub(hub)
        return hub
      },
      hubExtra: { bindHost: '127.0.0.1', port: 0, peerOf: () => PEER },
      deferSigint: () => () => {},
      connectMs: 3000,
      stepMs: 2000,
    }
  }
  const holders = () => fs.readdirSync(leaseDir).filter((k) => fs.existsSync(path.join(leaseDir, k, 'holder.json')))
  return { dir, a, stub, proc, out, err, seen, mk, holders, env }
}

const portOpen = (port) =>
  new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port }, () => {
      s.destroy()
      resolve(true)
    })
    s.on('error', () => resolve(false))
  })
// After a command: no lease holder, no listening hub, no signal listener.
async function expectClean(t) {
  expect(t.holders()).toEqual([])
  for (const h of t.seen.hubs) expect(await portOpen(h.port)).toBe(false)
  expect(t.proc.listenerCount('SIGINT') + t.proc.listenerCount('SIGTERM')).toBe(0)
}

describe('state set against a fake agent (real hub, real lease)', () => {
  it('--yes sets a global value: the agent receives one set op, the hub has no net proxy, nothing is left behind', async () => {
    const t = await boot()
    const deps = t.mk()
    const code = await runSet({ path: 'user.tier', value: JSON.stringify(SECRET), yes: true, json: true }, {}, deps)
    expect(t.err.join(''), t.err.join('')).toContain('state set applied')
    expect(code).toBe(0)
    expect(t.seen.cmds).toHaveLength(1)
    expect(t.seen.cmds[0]).toMatchObject({ op: 'set', args: { layer: 'global', path: 'user.tier', value: SECRET } })
    expect(t.seen.hubOpts[0].netProxy).toBeUndefined()
    expect(JSON.parse(t.out.join(''))).toMatchObject({
      ok: true,
      op: 'set',
      layer: 'global',
      path: 'user.tier',
      host: '127.0.0.1',
    })
    expect(t.out.join('') + t.err.join('')).not.toContain(SECRET)
    await expectClean(t)
  })
  it('a bare state set presses no key (no Home hygiene) and still takes and releases the lease', async () => {
    const t = await boot()
    const deps = t.mk()
    let holderDuring = null
    const real = deps.deviceCommand.acquireForLane
    deps.acquireForLane = async (a) => {
      expect(a.hygiene).toBe(false)
      const got = await real(a)
      holderDuring = t.holders().length
      return got
    }
    expect(await runSet({ path: 'user.tier', value: '"gold"', yes: true }, {}, deps)).toBe(0)
    expect(t.stub.keypresses).toEqual([])
    expect(holderDuring).toBeGreaterThan(0)
    await expectClean(t)
  })
  it('a registry write goes out as registry.write; an --ops-file is one set command with all ops', async () => {
    const t = await boot()
    expect(await runSet({ layer: 'registry', path: 'prefs.theme', string: 'dark', yes: true }, {}, t.mk())).toBe(0)
    expect(t.seen.cmds[0]).toMatchObject({
      op: 'registry.write',
      args: { section: 'prefs', key: 'theme', value: 'dark' },
    })
    await expectClean(t)

    const t2 = await boot()
    const f = path.join(t2.dir, 'ops.json')
    fs.writeFileSync(
      f,
      JSON.stringify([
        { path: 'user.tier', value: 'gold' },
        { path: 'user.n', value: 3 },
      ]),
    )
    expect(await runSet({ opsFile: f, yes: true }, {}, t2.mk())).toBe(0)
    expect(t2.seen.cmds).toHaveLength(1)
    expect(t2.seen.cmds[0]).toMatchObject({
      op: 'set',
      args: {
        layer: 'global',
        ops: [
          { path: 'user.tier', value: 'gold' },
          { path: 'user.n', value: 3 },
        ],
      },
    })
    await expectClean(t2)
  })
  it('the agent refuses the command: exit 1 with the code, and nothing is left behind', async () => {
    const t = await boot()
    const code = await runSet(
      { path: 'user.tier', value: '1', yes: true, json: true },
      {},
      t.mk((c) => (c.op === 'set' ? { error: 'type mismatch' } : { result: {} })),
    )
    expect(code).toBe(1)
    expect(t.out.join('')).toContain('STATE_CMD_FAILED')
    await expectClean(t)
  })
  it('an agent that never dials: exit 1 STATE_AGENT_UNREACHABLE after the connect wait, hub and lease released', async () => {
    const t = await boot()
    const deps = t.mk(null, { hello: false })
    deps.connectMs = 400
    deps.hintMs = 50
    expect(await runSet({ path: 'user.tier', value: '1', yes: true }, {}, deps)).toBe(1)
    expect(t.err.join('')).toContain('did not connect')
    expect(t.err.join('')).toContain('waiting for the app agent')
    await expectClean(t)
  })
  it('an app that does not publish the agent node: exit 3, no hub is started', async () => {
    const t = await boot({ tree: 'dialog-root' })
    expect(await runSet({ path: 'a.b', value: '1', yes: true }, {}, t.mk())).toBe(3)
    expect(t.seen.hubs).toHaveLength(0)
    await expectClean(t)
  })
  it('SIGINT while waiting for the agent ends the command cleanly (exit 130)', async () => {
    const t = await boot()
    const deps = t.mk(null, { hello: false })
    deps.connectMs = 10000
    setTimeout(() => t.proc.emit('SIGINT'), 300)
    expect(await runSet({ path: 'a.b', value: '1', yes: true }, {}, deps)).toBe(130)
    await expectClean(t)
  })
})

describe('state snapshot against a fake agent', () => {
  it('--out writes { v: 1, name, layers } masked; a second run needs --force', async () => {
    const t = await boot()
    const out = path.join(t.dir, 'seed.json')
    const raw = { global: { user: { tier: 'gold', access_token: SECRET } }, scene: { focus: 'a' } }
    const deps = t.mk((c) => (c.op === 'snapshot' ? { result: { layers: raw } } : { result: {} }))
    expect(await runSnapshot({ name: 'seed', out }, {}, deps)).toBe(0)
    expect(t.seen.cmds.map((c) => c.op)).toEqual(['snapshot'])
    const doc = JSON.parse(fs.readFileSync(out, 'utf8'))
    expect(doc).toMatchObject({ v: 1, name: 'seed' })
    expect(doc.layers.global.user.tier).toBe('gold')
    expect(doc.layers.global.user.access_token).toMatch(/^<redacted/)
    expect(fs.readFileSync(out, 'utf8') + t.out.join('') + t.err.join('')).not.toContain(SECRET)
    await expectClean(t)
    expect(await runSnapshot({ name: 'seed', out }, {}, t.mk())).toBe(2)
  })
})

describe('bin/cli.js dispatch and refusals (no device)', () => {
  const run = (args, env = {}) =>
    spawnSync(process.execPath, [cli, ...args], {
      encoding: 'utf8',
      timeout: 20000,
      env: { PATH: process.env.PATH, HOME: os.tmpdir(), ...env },
      cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'bt-state-cli-')),
    })
  it('state set --dry-run prints the plan, exit 0, no device needed', () => {
    const r = run(['state', 'set', '--host', '192.0.2.9', '--path', 'user.tier', '--value', '"premium"', '--dry-run'], {
      BRIGHTTEST_HUB_TOKEN: TOKEN,
    })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('state set plan')
    expect(r.stdout).toContain('192.0.2.9')
    expect(r.stdout).not.toContain(TOKEN)
  })
  it('refuses: --studio, --raw, a restore action, get-only flags on set, set flags on get', () => {
    for (const args of [
      ['state', 'set', '--path', 'a', '--value', '1', '--studio'],
      ['state', 'set', '--path', 'a', '--value', '1', '--raw'],
      ['state', 'restore', '--name', 'x'],
      ['state', 'snapshot', '--yes'],
      ['state', 'get', '--yes'],
      ['state', 'get', '--value', '1'],
    ]) {
      const r = run(args)
      expect(r.status, args.join(' ')).toBe(2)
    }
  })
  it('without a terminal and without --yes it exits 2 and sends nothing', () => {
    const r = run(['state', 'set', '--host', '192.0.2.9', '--path', 'a.b', '--value', '1'], {
      BRIGHTTEST_HUB_TOKEN: TOKEN,
    })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('--yes')
  })
  it('help says it changes the running app and names --dry-run, --yes and the connect wait', () => {
    const r = run(['state', '--help'])
    expect(r.stdout).toMatch(/CHANGES THE RUNNING APP/)
    for (const w of ['--dry-run', '--yes', '--connect-timeout', '--value-file']) expect(r.stdout).toContain(w)
  })
})
