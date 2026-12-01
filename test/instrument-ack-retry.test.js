import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

// The agent Task keeps the ack batch until the hub answers 200 and puts it back once on any other answer except 409.
// The Task itself needs a device; here the real completion lines and the real BT_wQueueAcks run headless over scripted
// responses, and the surrounding wiring is pinned against the source.
const brsCli = path.resolve(__dirname, '../node_modules/@ramonlobo/brs-node/bin/brs.cli.js')
const RT = path.resolve(__dirname, '../lib/instrument/runtime')
const TASK = fs.readFileSync(path.join(RT, 'components/bt/BT_AgentTask.brs'), 'utf8')
const WRITE = fs.readFileSync(path.join(RT, 'source/bt/BT_write.brs'), 'utf8')
const queueFn = WRITE.match(/function BT_wQueueAcks[\s\S]*?end function/)[0]
const lines = TASK.split('\n')
const from = lines.findIndex((l) => /code = msg\.GetResponseCode\(\)/.test(l))
const to = lines.findIndex((l, i) => i > from && /retried = requeue/.test(l))
const completion = lines.slice(from, to + 1).join('\n')

// Each step is one POST outcome: the batch posted (`sent = queue`), newer acks arriving meanwhile, then the response code.
const prog = `${queueFn}
function fakeCode() as integer
    return m.code
end function
function runStep(st as object, code as integer, fresh as object) as object
    st.sent = st.queue
    st.queue = []
    for each l in fresh
        st.queue.push(l)
    end for
    sent = st.sent
    queue = st.queue
    retried = st.retried
    session = "s"
    msg = { GetResponseCode: fakeCode, code: code }
${completion}
    st.queue = queue
    st.retried = retried
    return st
end function
sub main()
    out = []
    for each sc in [
        { name: "ok", codes: [200], first: ["a1", "a2"] },
        { name: "fail-then-ok", codes: [500, 200], first: ["a1", "a2"] },
        { name: "fail-twice", codes: [-1, 503, 200], first: ["a1", "a2"] },
        { name: "conflict", codes: [409], first: ["a1", "a2"] }
    ]
        st = { sent: [], queue: sc.first, retried: false }
        trace = []
        for each c in sc.codes
            st = runStep(st, c, [])
            trace.push({ code: c, queue: st.queue, retried: st.retried })
        end for
        out.push({ name: sc.name, trace: trace })
    end for
    print "R:" + FormatJson(out)
end sub
`
let tmp, res
beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-ack-'))
  fs.writeFileSync(path.join(tmp, 'a.brs'), prog)
  const child = spawn(process.execPath, [brsCli, '-r', '.', 'a.brs'], { cwd: tmp, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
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
  const line = out.split(/\r?\n/).find((x) => x.startsWith('R:'))
  if (!line) throw new Error('no result line: ' + out)
  res = Object.fromEntries(JSON.parse(line.slice(2)).map((r) => [r.name, r.trace]))
}, 90000)
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

describe('ack batch retry', () => {
  it('a 200 clears the batch: nothing is queued again, so nothing is sent twice', () => {
    expect(res.ok).toEqual([{ code: 200, queue: [], retried: false }])
  })
  it('a non-200 answer puts the batch back once, then a 200 clears it', () => {
    expect(res['fail-then-ok']).toEqual([
      { code: 500, queue: ['a1', 'a2'], retried: true },
      { code: 200, queue: [], retried: false },
    ])
  })
  it('a batch that fails again after its one retry is dropped, and a transport failure counts as a failure', () => {
    expect(res['fail-twice']).toEqual([
      { code: -1, queue: ['a1', 'a2'], retried: true },
      { code: 503, queue: [], retried: false },
      { code: 200, queue: [], retried: false },
    ])
  })
  it('a 409 is not re-queued (the session is re-established instead)', () => {
    expect(res.conflict).toEqual([{ code: 409, queue: [], retried: false }])
    expect(TASK).toMatch(
      /if code = 409 then\s+session = ""\s+m\.top\.session = ""\s+retryAt = clock\.TotalMilliseconds\(\)/,
    )
  })
  it('the Task remembers the batch it posted and starts with nothing retried', () => {
    expect(TASK).toMatch(/retried = false\n\s+active = 0\n\s+while true/)
    expect(TASK).toMatch(/BT_wCadence\(cfg, m\.top\.subscribed, session <> "", m\.top\.docBytes, now - active\)/)
    expect(TASK).toMatch(/if session <> "" then active = now\n/)
    expect(TASK).toMatch(/post = BT_wPostEvents\(cfg, session, queue, port\)\n\s+sent = queue\n\s+queue = \[\]/)
  })
})
