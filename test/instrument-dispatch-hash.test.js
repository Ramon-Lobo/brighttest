import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

// Dispatch hashing only while a subscriber is live, and the structured event queue (headless, fork engine).
const brsCli = path.resolve(__dirname, '../node_modules/@ramonlobo/brs-node/bin/brs.cli.js')
const SRC = path.resolve(__dirname, '../lib/instrument/runtime/source')
const strip = (f) =>
  fs
    .readFileSync(path.join(SRC, f), 'utf8')
    .split('\n')
    .filter((l) => !l.startsWith('#'))
    .join('\n')
const RUNTIME = ['bt/BT_core.brs', 'bt/BT_write.brs', 'btop/BT_mOp.brs'].map(strip).join('\n')

const MAIN = `
sub main()
    g = CreateObject("roSGNode", "Node")
    g.addFields({ count: 1, "__btEv": {}, "__btSub": false })
    h = BT_dwHash(g)
    print "A:" + FormatJson({ hash: h })
    BT_dwEmit(g, "act", { type: "t1", payload: { n: 1 } }, h)
    print "A2:" + BT_dwDrain(g, "s")
    g.setField("__btSub", true)
    h2 = BT_dwHash(g)
    BT_dwEmit(g, "act", { type: "t2" }, h2)
    print "B:" + FormatJson({ nonEmpty: h2 <> "", same: BT_dwHash(g) = h2 })
    print "B2:" + BT_dwDrain(g, "s")
    ' the hash is over the user fields only: the queue and the flag do not enter it
    g.setField("__btEv", { q: [{ x: 1 }], d: 0 })
    print "B3:" + FormatJson({ same: BT_dwHash(g) = h2 })
    g.setField("__btEv", {})
    ' fixed sequence: 70 events overflow the 64-entry queue; the drained NDJSON is compared to the stored golden bytes
    n = CreateObject("roSGNode", "Node")
    n.addFields({ "__btEv": {}, "__btSub": false })
    for i = 1 to 70
        BT_dwEmit(n, "f", { type: "k" + i.toStr(), payload: { i: i, authToken: "dummy-secret" } }, "")
    end for
    BT_dwEmit(n, "other", invalid, "")
    print "Q:" + BT_dwDrain(n, "s1").split(Chr(10)).join("|")
    print "E:" + FormatJson({ again: BT_dwDrain(n, "s1") })
end sub
`
let tmp, out
beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-dhash-'))
  const file = path.join(tmp, 'm.brs')
  fs.writeFileSync(
    file,
    `function BT_config() as object\n    return { token: "${'a'.repeat(32)}", hub: { host: "127.0.0.1", port: 1 }, caps: {}, publish: {} }\nend function\n${RUNTIME}\n${MAIN}`,
  )
  fs.writeFileSync(path.join(tmp, 'manifest'), 'title=t\nmajor_version=1\nminor_version=0\nbuild_version=0\n')
  const child = spawn(process.execPath, [brsCli, '-r', '.', 'm.brs'], { cwd: tmp, stdio: ['ignore', 'pipe', 'pipe'] })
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
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))
const line = (t) => {
  const l = out.split(/\r?\n/).find((x) => x.startsWith(t))
  return l === undefined ? undefined : l.slice(t.length)
}

describe('dispatch hashing', () => {
  it('computes no hash and emits no hash fields without a subscriber', () => {
    expect(JSON.parse(line('A:'))).toEqual({ hash: '' })
    const e = JSON.parse(line('A2:').trim()).data
    expect(e).toMatchObject({ source: 'wrap:act', type: 't1' })
    expect(e).not.toHaveProperty('hashBefore')
    expect(e).not.toHaveProperty('hashAfter')
  })
  it('hashes while subscribed and the event carries both hashes; queue and flag are outside the hash', () => {
    expect(JSON.parse(line('B:'))).toEqual({ nonEmpty: true, same: true })
    const e = JSON.parse(line('B2:').trim()).data
    expect(e.hashBefore).toBeTruthy()
    expect(e.hashAfter).toBe(e.hashBefore) // nothing changed between the two calls, and the field set is the same
    expect(JSON.parse(line('B3:'))).toEqual({ same: true })
  })
})

describe('event queue as a structured field', () => {
  it('drains the NDJSON lines in the persisted format, with overflow reported on the first line', () => {
    const lines = line('Q:').split('|')
    expect(lines.length).toBe(64 + 1) // 64 kept lines plus the trailing empty piece
    expect(lines[64]).toBe('')
    // exact bytes of the first kept line and the last one (golden: unchanged from the JSON-string queue format)
    const first = lines[0].replace(/"authToken":"<redacted:[^>]*>"/i, '"authToken":"R"')
    expect(first).toBe(
      '{"data":{"dropped":7,"payload":{"authToken":"R","i":8},"source":"wrap:f","type":"k8"},"kind":"state.action","session":"s1","v":1}',
    )
    expect(JSON.parse(lines[63]).data).toEqual({ source: 'wrap:other' })
    expect(JSON.parse(line('E:'))).toEqual({ again: '' })
  })
})
