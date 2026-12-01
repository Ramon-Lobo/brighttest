import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

// STA-S-T10 runtime (headless, fork engine): the focus op, the task layer, BT_dwHash/BT_dwEmit and BT_taskSnap.
// The Scene, the agent observer and real threads are not exercised here (device: DQ-5).
const brsCli = path.resolve(__dirname, '../node_modules/@ramonlobo/brs-node/bin/brs.cli.js')
const SRC = path.resolve(__dirname, '../lib/instrument/runtime/source')
const strip = (f) =>
  fs
    .readFileSync(path.join(SRC, f), 'utf8')
    .split('\n')
    .filter((l) => !l.startsWith('#'))
    .join('\n')
const RUNTIME = ['bt/BT_core.brs', 'bt/BT_write.brs', 'btop/BT_mOp.brs'].map(strip).join('\n')

let tmp
// findNode only resolves a tree owned by a component (a detached Node tree answers Invalid on engine 2.7.x, and on a
// device), so the scene stand-in is a real component, loaded from a one-component package root in the temp dir.
const writeHostPkg = (dir) => {
  fs.mkdirSync(path.join(dir, 'components'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'manifest'), 'title=bt-host\nmajor_version=1\nminor_version=0\nbuild_version=0\n')
  fs.writeFileSync(
    path.join(dir, 'components', 'BtHost.xml'),
    '<?xml version="1.0" encoding="utf-8" ?>\n<component name="BtHost" extends="Node"></component>\n',
  )
}
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-t10rt-'))
  writeHostPkg(tmp)
})
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

const MAIN = `
sub main()
    g = CreateObject("roSGNode", "Node")
    g.addFields({ user: { tier: "free" }, count: 1 })
    g.addFields({ "__btEv": {}, "__btSub": true })
    g.addFields({ holder: CreateObject("roSGNode", "Node") })
    sc = CreateObject("roSGNode", "BtHost")
    p = CreateObject("roSGNode", "Node") : p.id = "panel" : sc.appendChild(p)
    ctx = { global: g, scene: sc, cfg: BT_config(), state: { subscribed: false } }
    print "F1:" + FormatJson(BT_wApply({ op: "focus", args: { node: { id: "panel" } } }, ctx))
    print "F2:" + FormatJson(BT_wApply({ op: "focus", args: { node: { id: "nope" } } }, ctx))
    print "F3:" + FormatJson(BT_wApply({ op: "dispatch", args: {} }, ctx))
    h0 = BT_dwHash(g)
    g.count = 3 ' the fork engine saturates GetCRC32 at 2^31-1 (about half of all strings), so this value is picked to keep both hashes distinct
    h1 = BT_dwHash(g)
    BT_dwEmit(g, "dispatchAction", { type: "user/upgraded", payload: { tier: "premium", authToken: "dummy-secret" } }, h0)
    print "H:" + FormatJson({ same: h0 = h1, len: Len(h0) > 0 })
    BT_dwEmit(g, "other", invalid, h1)
    d0 = BT_dwDrain(g, "s1").split(Chr(10))
    print "E:" + d0[0]
    print "E2:" + d0[1]
    print "E3:" + FormatJson({ n: d0.count(), empty: BT_dwDrain(g, "s1") = "" })
    for i = 1 to 13
        BT_dwEmit(g, "burst", { type: "k" + i.toStr() }, h0)
    end for
    d1 = BT_dwDrain(g, "s1").split(Chr(10))
    print "Q1:" + FormatJson({ n: d1.count() - 1, first: ParseJson(d1[0]), last: ParseJson(d1[12]) })
    for i = 1 to 70
        BT_dwEmit(g, "flood", { type: "f" + i.toStr() }, h0)
    end for
    d2 = BT_dwDrain(g, "s1").split(Chr(10))
    print "Q2:" + FormatJson({ n: d2.count() - 1, first: ParseJson(d2[0]), last: ParseJson(d2[63]), second: ParseJson(d2[1]) })
    g2 = CreateObject("roSGNode", "Node")
    BT_dwEmit(g2, "nofield", { type: "x" }, h0)
    print "N1:" + FormatJson({ survived: true, drain: BT_dwDrain(g2, "s1") = "" })
    g.setField("__btEv", {})
    BT_dwEmit(g, "bad1", invalid, h0)
    g.setField("__btEv", { q: 5 })
    BT_dwEmit(g, "bad2", invalid, h0)
    g.setField("__btEv", { q: 5 })
    print "N2:" + FormatJson({ n: BT_dwDrain(g, "s1").split(Chr(10)).count() - 1 })
    m.alpha = 1
    m.nested = { k: "v" }
    BT_taskSnap(g, "Poller", "entry", m)
    BT_taskSnap(g, "Poller", "exit", m)
    layers = BT_layers(g, sc, BT_config(), [])
    print "T:" + FormatJson(layers.task)
    print "K:" + FormatJson(layers.global.keys())
    print "S:" + FormatJson(BT_wApply({ op: "snapshot", args: {} }, ctx))
end sub
`
let out
beforeAll(async () => {
  const file = path.join(tmp, 't10.brs')
  fs.writeFileSync(
    file,
    `function BT_config() as object\n    return { token: "${'a'.repeat(32)}", hub: { host: "127.0.0.1", port: 1 }, caps: {}, publish: {} }\nend function\n${RUNTIME}\n${MAIN}`,
  )
  const child = spawn(process.execPath, [brsCli, '-r', '.', path.basename(file)], {
    cwd: tmp,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  out = ''
  const timer = setTimeout(() => child.kill('SIGKILL'), 60000)
  child.stdout.on('data', (d) => {
    out += d
  })
  child.stderr.on('data', (d) => {
    out += d
  })
  await new Promise((resolve) =>
    child.on('close', () => {
      clearTimeout(timer)
      resolve()
    }),
  )
}, 90000)
const tag = (t) => {
  const l = out.split(/\r?\n/).find((x) => x.startsWith(t))
  return l === undefined ? undefined : JSON.parse(l.slice(t.length))
}

describe('focus op', () => {
  it('focuses a node by id and names it; an unknown id is NODE_NOT_FOUND', () => {
    expect(tag('F1:')).toEqual({ ok: true, result: { focus: 'panel' } })
    expect(tag('F2:').error).toMatch(/^NODE_NOT_FOUND/)
  })
  it('dispatch stays not supported (BTStore is STA-S-T11)', () => {
    expect(tag('F3:').error).toMatch(/^NOT_SUPPORTED/)
  })
})

describe('dispatch wrap runtime', () => {
  it('the hash follows the global state and the event carries type, payload, both hashes and the source', () => {
    expect(tag('H:')).toEqual({ same: false, len: true })
    const e = tag('E:').data
    expect(tag('E:')).toMatchObject({ kind: 'state.action', session: 's1' })
    expect(e).toMatchObject({ source: 'wrap:dispatchAction', type: 'user/upgraded' })
    expect(e.hashBefore).not.toBe(e.hashAfter)
    expect(e.payload.tier).toBe('premium')
    expect(e.payload.authToken).toMatch(/^<redacted:/)
    expect(tag('E2:').data).toMatchObject({ source: 'wrap:other' })
    expect(tag('E2:').data).not.toHaveProperty('type')
  })

  it('keeps every event of a burst between ticks (13 of 13) and drains to empty', () => {
    expect(tag('E3:')).toEqual({ n: 3, empty: true }) // two lines plus the trailing empty piece
    const q = tag('Q1:')
    expect(q.n).toBe(13)
    expect(q.first.data.type).toBe('k1')
    expect(q.last.data.type).toBe('k13')
    expect(q.first.data).not.toHaveProperty('dropped')
  })

  it('a 64-entry FIFO drops the oldest on overflow and reports the drop count on the next event', () => {
    const q = tag('Q2:')
    expect(q.n).toBe(64)
    expect(q.first.data.type).toBe('f7')
    expect(q.first.data.dropped).toBe(6)
    expect(q.second.data).not.toHaveProperty('dropped')
    expect(q.last.data.type).toBe('f70')
  })
})

describe('dispatch wrap queue robustness', () => {
  it('emitting on a node without the __btEv field does not crash (warning only, like before the queue)', () => {
    expect(tag('N1:')).toEqual({ survived: true, drain: true })
  })

  it('a malformed queue ({} or {"q":5}) resets to an empty queue instead of crashing', () => {
    expect(tag('N2:')).toEqual({ n: 0 })
  })
})

describe('hash with a node in the global fields (H3)', () => {
  it('the hash still follows the state and no FormatJSON error is logged', () => {
    expect(out).not.toMatch(/FormatJSON/i)
    expect(out.split('\n').filter((l) => /ERROR/.test(l) && !/nonexistent field "__btEv"/.test(l))).toEqual([]) // the one expected warning is the field-less emit (N1)
    const e = tag('E:').data
    expect(e.hashBefore).not.toBe(e.hashAfter)
    expect(e.hashBefore.length).toBeGreaterThan(0)
  })
})

describe('Task snapshots runtime', () => {
  it('publish the filtered m under the task layer and keep the bookkeeping fields out of the global layer', () => {
    const t = tag('T:')
    expect(t.Poller.event).toBe('exit')
    expect(t.Poller.m).toEqual({ alpha: 1, nested: { k: 'v' } })
    expect(tag('K:')).toEqual(expect.arrayContaining(['count', 'user']))
    expect(tag('K:').filter((k) => k.startsWith('__bt'))).toEqual([])
    expect(JSON.stringify(tag('S:'))).toContain('"task"')
  })
})
