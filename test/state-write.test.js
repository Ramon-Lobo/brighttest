import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { runSet, runSnapshot, defaultAsk } = require('../lib/state-write.js')
const { createFakeRoku } = require('./fixtures/fake-roku/server.js')

// Unit: fake lease, fake device command, fake hub, fake runStateOnce. No device, no network, no sleep.
// SECRET is a sentinel: it must never appear in stdout, stderr, the lease purpose or an error.
const SECRET = 'S3NT1NEL-value-9f2c'
const TOKEN = 'ab'.repeat(16)
const tmps = []
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-state-write-'))
  tmps.push(d)
  return d
}
afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function harness({
  leaseCode,
  agent = true,
  runError,
  runResult,
  hubError,
  extra,
  isTTY = false,
  answer = 'y',
  env,
} = {}) {
  const calls = {
    acquire: [],
    once: [],
    hubs: [],
    ask: [],
    released: 0,
    stopped: 0,
    announced: 0,
    order: [],
    agentChecks: 0,
  }
  const out = []
  const err = []
  const proc = new EventEmitter()
  const lease = {
    leaseId: 'lease-12345678',
    release: () => {
      calls.released++
      calls.order.push('release')
    },
  }
  const hub = {
    port: 8790,
    agentLive: () => true,
    stop: async () => {
      calls.stopped++
      calls.order.push('hubstop')
    },
  }
  const deps = {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    env: env || { BRIGHTTEST_HUB_TOKEN: TOKEN, BRIGHTTEST_AGENT: 'qa#1' },
    process: proc,
    isTTY,
    ask: async (q) => {
      calls.ask.push(q)
      calls.order.push('ask')
      return answer
    },
    deviceCommand: {
      ambiguousHostMessage: () => null,
      resolveTarget: () => ({ host: '192.0.2.10', password: null, source: 'flag', ecpPort: 8060 }),
      announceCachedHost: () => {
        calls.announced++
      },
    },
    acquireForLane: async (a) => {
      calls.acquire.push(a)
      calls.order.push('acquire')
      return leaseCode != null ? { code: leaseCode } : { lease }
    },
    deferSigint: () => () => {},
    createDevice: (o) => ({ fake: true, ...o }),
    appstate: require('../lib/e2e/appstate.js'),
    stateOnce: {
      requireAgentNode: async () => {
        calls.agentChecks++
        if (!agent) throw Object.assign(new Error('not instrumented'), { code: 'STATE_NOT_INSTRUMENTED' })
      },
      runStateOnce: async (o) => {
        calls.once.push(o)
        if (runError) throw runError
        const r = runResult || { detail: 'ok', extra: null }
        return typeof r === 'function' ? r(o) : r
      },
    },
    startLanHub: async (o) => {
      calls.hubs.push(o)
      calls.order.push('hub')
      if (hubError) throw hubError
      return hub
    },
    hub: require('../lib/instrument/hub.js'),
    ...extra,
  }
  const all = () => out.join('') + err.join('')
  return { deps, calls, out, err, proc, lease, all }
}
const zero = (h) => {
  expect(h.calls.acquire).toHaveLength(0)
  expect(h.calls.agentChecks).toBe(0)
  expect(h.calls.once).toHaveLength(0)
  expect(h.calls.hubs).toHaveLength(0)
}
const cfgMask = { instrument: { state: { redact: { paths: ['global.user.pin'] } } } }
const setOpts = (o = {}) => ({ path: 'user.tier', value: '"premium"', yes: true, ...o })

describe('state set: refusals before any lease or device call', () => {
  it('--studio is refused (exit 2) with nothing sent', async () => {
    const h = harness()
    expect(await runSet(setOpts({ studio: true }), {}, h.deps)).toBe(2)
    expect(h.err.join('')).toContain('never go through Studio')
    zero(h)
    const h2 = harness()
    expect(await runSet(setOpts({ studioUrl: 'http://127.0.0.1:1' }), {}, h2.deps)).toBe(2)
    zero(h2)
  })
  it('no --raw, no simulator or headless target', async () => {
    for (const k of ['raw', 'simulator', 'headless']) {
      const h = harness()
      expect(await runSet(setOpts({ [k]: true }), {}, h.deps)).toBe(2)
      zero(h)
    }
  })
  it('a <redacted:...> placeholder is refused (REDACTED_VALUE), in a value and in ops', async () => {
    const h = harness()
    const code = await runSet(setOpts({ value: '{"a":"<redacted:token>"}', json: true }), {}, h.deps)
    expect(code).toBe(2)
    expect(JSON.parse(h.out.join('')).error.code).toBe('REDACTED_VALUE')
    zero(h)
    const dir = tmp()
    const f = path.join(dir, 'ops.json')
    fs.writeFileSync(f, JSON.stringify([{ path: 'a.b', value: '<redacted:pin>' }]))
    const h2 = harness()
    expect(await runSet({ opsFile: f, yes: true }, {}, h2.deps)).toBe(2)
    zero(h2)
  })
  it('bad usage: no value, two value flags, --ops-file with --path, non-JSON --value (text not echoed)', async () => {
    for (const o of [
      { path: 'a.b', yes: true },
      { path: 'a.b', value: '1', string: 'x', yes: true },
      { path: 'a.b', opsFile: '/nope', yes: true },
      { path: 'a.b', value: SECRET, yes: true },
      { path: '.bad', value: '1', yes: true },
      { path: 'a', value: '1', layer: 'nope', yes: true },
      { path: 'a', value: '1', layer: 'node', yes: true },
      { path: 'a', value: '1', connectTimeout: '10', yes: true },
      { path: 'a', value: '1', connectTimeout: '10m', yes: true },
      { path: 'a', value: '1', out: 'x.json', yes: true },
    ]) {
      const h = harness()
      expect(await runSet(o, {}, h.deps), JSON.stringify(o)).toBe(2)
      expect(h.all()).not.toContain(SECRET)
      zero(h)
    }
  })
  it('registry: nested path and ops are refused; <section>.<key> goes out as registry.write', async () => {
    const h = harness()
    expect(await runSet(setOpts({ layer: 'registry', path: 'a.b.c' }), {}, h.deps)).toBe(2)
    expect(await runSet(setOpts({ layer: 'registry', path: 'nokey' }), {}, h.deps)).toBe(2)
    zero(h)
    const ok = harness()
    expect(
      await runSet(setOpts({ layer: 'registry', path: 'prefs.theme', value: '"dark"', json: true }), {}, ok.deps),
    ).toBe(0)
    expect(JSON.parse(ok.out.join(''))).toMatchObject({
      ok: true,
      op: 'registry.write',
      layer: 'registry',
      path: 'prefs.theme',
    })
  })
  it('a missing hub token is exit 2 STATE_NO_HUB_TOKEN before the lease', async () => {
    const h = harness({ env: {} })
    expect(await runSet(setOpts({ json: true }), {}, h.deps)).toBe(2)
    expect(JSON.parse(h.out.join('')).error.code).toBe('STATE_NO_HUB_TOKEN')
    zero(h)
  })
  it('no terminal and no --yes: exit 2, nothing sent; a prompt answer other than y cancels with exit 1', async () => {
    const h = harness({ isTTY: false })
    expect(await runSet(setOpts({ yes: false }), {}, h.deps)).toBe(2)
    expect(h.err.join('')).toContain('pass --yes')
    expect(h.calls.ask).toHaveLength(0)
    zero(h)
    const n = harness({ isTTY: true, answer: 'n' })
    expect(await runSet(setOpts({ yes: false }), {}, n.deps)).toBe(1)
    expect(n.err.join('')).toContain('nothing was sent')
    zero(n)
  })
})

describe('state set: --dry-run', () => {
  it('prints the plan and stops before the lease; a masked value is never shown', async () => {
    const h = harness()
    const code = await runSet(
      { layer: 'global', path: 'user.pin', value: JSON.stringify(SECRET), dryRun: true },
      cfgMask,
      h.deps,
    )
    expect(code).toBe(0)
    expect(h.out.join('')).toContain('<string,')
    expect(h.out.join('')).toContain('BRIGHTTEST_HUB_TOKEN: set')
    expect(h.all()).not.toContain(SECRET)
    expect(h.out.join('')).not.toContain(TOKEN)
    zero(h)
  })
  it('shows an unmasked inline value, but never one that came from --value-file; --json is one object', async () => {
    const h = harness()
    await runSet({ path: 'user.tier', value: '"premium"', dryRun: true }, {}, h.deps)
    expect(h.out.join('')).toContain('"premium"')
    const dir = tmp()
    const f = path.join(dir, 'v.json')
    fs.writeFileSync(f, JSON.stringify(SECRET))
    const hf = harness()
    expect(await runSet({ path: 'user.tier', valueFile: f, dryRun: true, json: true }, {}, hf.deps)).toBe(0)
    expect(hf.all()).not.toContain(SECRET)
    const j = JSON.parse(hf.out.join(''))
    expect(j).toMatchObject({ ok: true, dryRun: true, op: 'set', hubToken: 'set' })
    zero(hf)
  })
  it('a sensitive key name masks the value too, and a missing token is reported not fatal', async () => {
    const h = harness({ env: {} })
    expect(await runSet({ path: 'auth.access_token', value: JSON.stringify(SECRET), dryRun: true }, {}, h.deps)).toBe(0)
    expect(h.all()).not.toContain(SECRET)
    expect(h.out.join('')).toContain('NOT set')
    zero(h)
  })
})

describe('state set: the write path', () => {
  it('a re-entrant lease with no --as or BRIGHTTEST_AGENT names the outer holder in the audit line', async () => {
    const h = harness({ env: { BRIGHTTEST_HUB_TOKEN: TOKEN } })
    const orig = h.deps.acquireForLane
    h.deps.acquireForLane = async (a) => {
      const got = await orig(a)
      if (got.lease) got.lease.record = { holder: { agent: 'outer#7' } }
      return got
    }
    const code = await runSet(
      { layer: 'global', path: 'user.pin', value: '"x"', yes: true, json: true },
      cfgMask,
      h.deps,
    )
    expect(code).toBe(0)
    expect(h.err.join('')).toMatch(/lease lease-12 as outer#7/)
    expect(h.err.join('')).not.toContain('as unknown')
  })
  it('--yes: command lease, state-only hub, one set command, audit line, nothing echoed', async () => {
    const h = harness()
    const code = await runSet(
      { layer: 'global', path: 'user.pin', value: JSON.stringify(SECRET), yes: true, as: 'qa#1', json: true },
      cfgMask,
      h.deps,
    )
    expect(code).toBe(0)
    expect(h.calls.order).toEqual(['acquire', 'hub', 'hubstop', 'release'])
    const a = h.calls.acquire[0]
    expect(a).toMatchObject({
      verb: 'state-set',
      hygiene: false,
      allowBypass: false,
      command: ['brighttest', 'state', 'set'],
    })
    expect(a.opts.wait).toBe('0')
    expect(a.opts.purpose).toBe('state set global:user.pin')
    expect(JSON.stringify(a)).not.toContain(SECRET)
    const hubArg = h.calls.hubs[0]
    expect(hubArg.netProxy).toBeUndefined()
    expect(hubArg.deviceHost).toBe('192.0.2.10')
    expect(hubArg.tokens).toHaveLength(1)
    expect(hubArg.redactPaths).toEqual(['global.user.pin'])
    const o = h.calls.once[0]
    expect(o.step).toMatchObject({ op: 'setState', layer: 'global', path: 'user.pin', value: SECRET })
    expect(o.connectMs).toBe(35000)
    expect(o.staysOpen).toBe(false)
    expect(h.err.join('')).toMatch(
      /\[brighttest\] state set applied: host 192\.0\.2\.10, layer global, path user\.pin, value <string, \d+ bytes>, ack applied, lease lease-12 as qa#1/,
    )
    expect(JSON.parse(h.out.join(''))).toEqual({
      ok: true,
      op: 'set',
      layer: 'global',
      path: 'user.pin',
      ack: 'applied',
      host: '192.0.2.10',
    })
    expect(h.all()).not.toContain(SECRET)
  })
  it('Ctrl-C at the prompt is exit 130 with nothing sent; a closed prompt or a rejecting ask is a cancel (exit 1)', async () => {
    const c = harness({ isTTY: true, answer: null })
    expect(await runSet(setOpts({ yes: false }), {}, c.deps)).toBe(130)
    expect(c.err.join('')).toContain('nothing was sent')
    zero(c)
    const e = harness({ isTTY: true, answer: '' })
    expect(await runSet(setOpts({ yes: false }), {}, e.deps)).toBe(1)
    zero(e)
    const r = harness({ isTTY: true })
    r.deps.ask = async () => {
      throw new Error('closed')
    }
    expect(await runSet(setOpts({ yes: false }), {}, r.deps)).toBe(1)
    zero(r)
  })
  it('the prompt is asked before the lease; y proceeds', async () => {
    const h = harness({ isTTY: true, answer: 'yes' })
    expect(await runSet(setOpts({ yes: false }), {}, h.deps)).toBe(0)
    expect(h.calls.order.slice(0, 2)).toEqual(['ask', 'acquire'])
    expect(h.calls.ask[0]).toContain('192.0.2.10')
  })
  it('--ops-file sends one atomic batch; --value-file and stdin keep the value out of argv', async () => {
    const dir = tmp()
    const f = path.join(dir, 'ops.json')
    fs.writeFileSync(
      f,
      JSON.stringify([
        { path: 'a.b', value: 1 },
        { path: 'a.c', value: SECRET },
      ]),
    )
    const h = harness()
    expect(await runSet({ opsFile: f, yes: true, ack: 'reflected' }, {}, h.deps)).toBe(0)
    expect(h.calls.once[0].step.ops).toHaveLength(2)
    expect(h.calls.acquire[0].opts.purpose).toBe('state set global (2 ops)')
    expect(h.all()).not.toContain(SECRET)
    const hs = harness({ extra: { readStdin: () => JSON.stringify({ k: SECRET }) } })
    expect(await runSet({ path: 'x.y', valueFile: '-', yes: true }, {}, hs.deps)).toBe(0)
    expect(hs.calls.once[0].step.value).toEqual({ k: SECRET })
    expect(hs.all()).not.toContain(SECRET)
  })
  it('--string sends text; --purpose replaces the default purpose', async () => {
    const h = harness()
    expect(await runSet({ path: 'x.y', string: '{"not":"json"}', yes: true, purpose: 'qa pass' }, {}, h.deps)).toBe(0)
    expect(h.calls.once[0].step.value).toBe('{"not":"json"}')
    expect(h.calls.acquire[0].opts.purpose).toBe('qa pass')
  })
  it('exit codes: busy 75, lease dir 78, not instrumented 3 (no hub), hub port in use 1', async () => {
    const busy = harness({ leaseCode: 75 })
    expect(await runSet(setOpts(), {}, busy.deps)).toBe(75)
    expect(busy.calls.hubs).toHaveLength(0)
    expect(await runSet(setOpts(), {}, harness({ leaseCode: 78 }).deps)).toBe(78)
    const ni = harness({ agent: false })
    expect(await runSet(setOpts(), {}, ni.deps)).toBe(3)
    expect(ni.calls.hubs).toHaveLength(0)
    expect(ni.calls.released).toBe(1)
    const inUse = harness({ hubError: Object.assign(new Error('x'), { code: 'EADDRINUSE' }) })
    expect(await runSet(setOpts(), {}, inUse.deps)).toBe(1)
    expect(inUse.err.join('')).toContain('already in use')
    expect(inUse.calls.released).toBe(1)
  })
  it('a failed command is exit 1 with its code; the value is scrubbed from the message; hub and lease still end', async () => {
    const h = harness({
      runError: Object.assign(new Error(`set: type mismatch for ${SECRET}`), { code: 'STATE_CMD_FAILED' }),
    })
    expect(await runSet({ path: 'a.b', string: SECRET, yes: true, json: true }, {}, h.deps)).toBe(1)
    const e = JSON.parse(h.out.join('')).error
    expect(e.code).toBe('STATE_CMD_FAILED')
    expect(h.all()).not.toContain(SECRET)
    expect(h.calls.order).toEqual(['acquire', 'hub', 'hubstop', 'release'])
    for (const code of ['STATE_AGENT_UNREACHABLE', 'STATE_AGENT_GONE', 'STATE_ACK_TIMEOUT']) {
      const x = harness({ runError: Object.assign(new Error('m'), { code }) })
      expect(await runSet(setOpts(), {}, x.deps)).toBe(1)
    }
  })
  it('SIGINT and SIGTERM stop the command: hub stopped, lease released, listeners removed, exit 130 / 143', async () => {
    for (const [sig, want] of [
      ['SIGINT', 130],
      ['SIGTERM', 143],
    ]) {
      const hang = (o) => new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(o.signal.reason)))
      const h = harness({ runResult: hang })
      h.deps.stateOnce.runStateOnce = async (o) => {
        h.calls.once.push(o)
        setTimeout(() => h.proc.emit(sig), 5)
        return hang(o)
      }
      expect(await runSet(setOpts(), {}, h.deps)).toBe(want)
      expect(h.calls.order).toEqual(['acquire', 'hub', 'hubstop', 'release'])
      expect(h.proc.listenerCount('SIGINT') + h.proc.listenerCount('SIGTERM')).toBe(0)
      expect(h.err.join('')).toContain('may or may not have been applied')
    }
  })
  it('a lost lease aborts the command: exit 77, hub stopped, lease released', async () => {
    const h = harness()
    h.deps.stateOnce.runStateOnce = (o) =>
      new Promise((_, rej) => {
        h.calls.once.push(o)
        o.signal.addEventListener('abort', () => rej(o.signal.reason))
        setTimeout(() => h.lease.onLost('stolen'), 5)
      })
    expect(await runSet(setOpts(), {}, h.deps)).toBe(77)
    expect(h.calls.order).toEqual(['acquire', 'hub', 'hubstop', 'release'])
  })
  it('only set or registry.write are ever built for the hub', async () => {
    const { buildSetStep } = require('../lib/state-write.js')
    expect(buildSetStep({ path: 'a.b' }, { value: 1 }).cmd.op).toBe('set')
    expect(buildSetStep({ path: 's.k', layer: 'registry' }, { value: 1 }).cmd.op).toBe('registry.write')
  })
})

describe('defaultAsk', () => {
  const mk = () => {
    const { PassThrough } = require('node:stream')
    const input = new PassThrough()
    const output = new PassThrough()
    return { input, output }
  }
  it('returns the typed line, trimmed', async () => {
    const io = mk()
    const p = defaultAsk('ok? ', io)
    io.input.write('  y  \n')
    expect(await p).toBe('y')
  })
  it('resolves null on Ctrl-C and settles', async () => {
    const io = mk()
    const p = defaultAsk('ok? ', io)
    io.input.write('\u0003')
    expect(await p).toBeNull()
  })
  it('resolves an empty answer when the input ends (Ctrl-D)', async () => {
    const io = mk()
    const p = defaultAsk('ok? ', io)
    io.input.end()
    expect(await p).toBe('')
  })
})

describe('state snapshot', () => {
  const RAW = { global: { user: { tier: 'gold', pin: SECRET, access_token: 'tok' } }, scene: { focus: 'a' } }
  const snapRun = { runResult: { detail: 'n (2 layers)', extra: RAW } }
  const run = (o, cfg, h) => runSnapshot({ name: 'n1', ...o }, cfg || cfgMask, h.deps)

  it('masks with the local config, prints the layers, takes a command lease with a fixed purpose', async () => {
    const h = harness(snapRun)
    expect(await run({}, null, h)).toBe(0)
    const shown = JSON.parse(h.out.join(''))
    expect(shown.global.user.pin).toMatch(/^<redacted/)
    expect(shown.global.user.access_token).toMatch(/^<redacted/)
    expect(shown.global.user.tier).toBe('gold')
    expect(h.all()).not.toContain(SECRET)
    expect(h.calls.acquire[0]).toMatchObject({ verb: 'state-snapshot', command: ['brighttest', 'state', 'snapshot'] })
    expect(h.calls.acquire[0].opts.purpose).toBe('state snapshot')
    expect(h.calls.once[0].step).toMatchObject({ op: 'snapshot', name: 'n1' })
    expect(h.calls.once[0].after).toBeTypeOf('function')
    expect(h.calls.ask).toHaveLength(0) // no confirmation: nothing changes in the app
  })
  it('--layer narrows (case-insensitive), an unknown layer is exit 1; --json carries name, layers, bytes', async () => {
    const h = harness(snapRun)
    expect(await run({ layer: 'SCENE', json: true }, null, h)).toBe(0)
    const j = JSON.parse(h.out.join(''))
    expect(j.layers).toEqual({ scene: { focus: 'a' } })
    expect(j.name).toBe('n1')
    expect(j.bytes).toBe(JSON.stringify(j.layers).length)
    const bad = harness(snapRun)
    expect(await run({ layer: 'zzz' }, null, bad)).toBe(1)
  })
  it('the cap counts after masking: over it is exit 1 and nothing is written', async () => {
    const big = { global: { blob: 'x'.repeat(130 * 1024) } }
    const dir = tmp()
    const out = path.join(dir, 'f.json')
    const h = harness({ runResult: { detail: '', extra: big } })
    expect(await run({ out }, null, h)).toBe(1)
    expect(h.err.join('')).toContain('cap')
    expect(fs.existsSync(out)).toBe(false)
    // a masked value does not count toward the cap
    const masked = { global: { user: { pin: 'y'.repeat(130 * 1024) } } }
    const ok = harness({ runResult: { detail: '', extra: masked } })
    expect(await run({}, null, ok)).toBe(0)
  })
  it('--out writes the fixture shape, owner-only, masked; no overwrite without --force; symlinks refused', async () => {
    const dir = tmp()
    const out = path.join(dir, 'fixtures', 'state', 'n1.json')
    const h = harness(snapRun)
    expect(await run({ out }, null, h)).toBe(0)
    const doc = JSON.parse(fs.readFileSync(out, 'utf8'))
    expect(Object.keys(doc)).toEqual(['v', 'name', 'layers'])
    expect(doc.v).toBe(1)
    expect(doc.name).toBe('n1')
    expect(fs.readFileSync(out, 'utf8')).not.toContain(SECRET)
    if (process.platform !== 'win32') expect(fs.statSync(out).mode & 0o777).toBe(0o600)
    const again = harness(snapRun)
    expect(await run({ out }, null, again)).toBe(2)
    zero(again)
    fs.chmodSync(out, 0o644)
    expect(await run({ out, force: true }, null, harness(snapRun))).toBe(0)
    if (process.platform !== 'win32') expect(fs.statSync(out).mode & 0o777).toBe(0o600) // --force resets the old mode
    const link = path.join(dir, 'link.json')
    fs.symlinkSync(out, link)
    const l = harness(snapRun)
    expect(await run({ out: link, force: true }, null, l)).toBe(2)
    zero(l)
    const d = harness(snapRun)
    expect(await run({ out: dir }, null, d)).toBe(2)
    zero(d)
  })
  it('default name is cli-<yyyymmdd-hhmmss>; a bad name, --force without --out and set-only flags are exit 2 before the lease', async () => {
    const h = harness(snapRun)
    h.deps.now = () => new Date(2026, 11, 4, 9, 8, 7)
    expect(await runSnapshot({ json: true }, cfgMask, h.deps)).toBe(0)
    expect(JSON.parse(h.out.join('')).name).toBe('cli-20261204-090807')
    for (const o of [
      { name: 'bad name' },
      { name: 'a/b' },
      { force: true },
      { yes: true },
      { value: '1' },
      { path: 'a' },
      { studio: true },
    ]) {
      const x = harness(snapRun)
      expect(await runSnapshot(o, cfgMask, x.deps), JSON.stringify(o)).toBe(2)
      zero(x)
    }
    const nt = harness({ ...snapRun, env: {} })
    expect(await runSnapshot({ name: 'n' }, {}, nt.deps)).toBe(2)
    zero(nt)
  })
  it('exit codes: 3 not instrumented, 75 busy, 1 agent unreachable', async () => {
    expect(await run({}, null, harness({ agent: false }))).toBe(3)
    expect(await run({}, null, harness({ leaseCode: 75 }))).toBe(75)
    const u = harness({ runError: Object.assign(new Error('m'), { code: 'STATE_AGENT_UNREACHABLE' }) })
    expect(await run({}, null, u)).toBe(1)
    expect(u.calls.order).toEqual(['acquire', 'hub', 'hubstop', 'release'])
  })
})

describe('the snapshot file is a Studio fixture', () => {
  it("Studio's fixture loader reads a file written by state snapshot --out", async () => {
    const studio = require('../lib/studio/server.js')
    const { createEventLog } = require('../lib/instrument/events.js')
    const { createStateOps } = require('../lib/instrument/state-ops.js')
    const dir = tmp()
    const out = path.join(dir, 'fixtures', 'state', 'seed-cli.json')
    const h = harness({
      runResult: { detail: '', extra: { global: { user: { tier: 'gold' } }, scene: { focus: 'a' } } },
    })
    expect(await runSnapshot({ name: 'seed-cli', out }, {}, h.deps)).toBe(0)

    const fake = createFakeRoku({ scenario: 'healthy', ecpPort: 0, installerPort: 0, consolePort: 0, debugPort: 0 })
    const a = await fake.start()
    const prev = {
      port: process.env.ROKU_ECP_PORT,
      ld: process.env.BRIGHTTEST_LEASE_DIR,
      cache: process.env.BRIGHTTEST_CACHE,
    }
    process.env.ROKU_ECP_PORT = String(a.ecpPort)
    process.env.BRIGHTTEST_LEASE_DIR = dir
    process.env.BRIGHTTEST_CACHE = path.join(dir, 'devices.json')
    const log = createEventLog({ sessionId: 'sess1' })
    const stateOps = createStateOps({ session: 'sess1' })
    const hub = {
      sessionId: 'sess1',
      hellos: 1,
      lastHelloAt: 1,
      log,
      stateOps,
      pushed: [],
      events: new EventEmitter(),
      push: () => ({}),
    }
    const server = await studio.start({
      host: '127.0.0.1',
      password: 'rokudev-test',
      port: 0,
      rootDir: dir,
      net: { proxy: {}, hub, events: hub.events, log, redactPaths: [] },
      leaseOpts: { acquireOpts: { dir, timers: false, identity: {} }, tickMs: 20 },
    })
    try {
      const port = server.address().port
      const post = (p, body) =>
        new Promise((resolve, reject) => {
          const r = http.request(
            { host: '127.0.0.1', port, method: 'POST', path: p, headers: { 'Content-Type': 'application/json' } },
            (res) => {
              let b = ''
              res.on('data', (c) => (b += c))
              res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b) }))
            },
          )
          r.on('error', reject)
          r.end(JSON.stringify(body))
        })
      const loaded = await post('/api/state/fixtures', { action: 'load', name: 'seed-cli' })
      expect(loaded.status).toBe(200)
      expect(stateOps.getSnapshot('seed-cli')).toEqual({ global: { user: { tier: 'gold' } }, scene: { focus: 'a' } })
    } finally {
      server.close()
      await fake.stop()
      for (const [k, v] of [
        ['ROKU_ECP_PORT', prev.port],
        ['BRIGHTTEST_LEASE_DIR', prev.ld],
        ['BRIGHTTEST_CACHE', prev.cache],
      ]) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })
})
