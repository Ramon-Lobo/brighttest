import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { runStateOnce, requireAgentNode } = require('../lib/e2e/state-once.js')
const { createStateOps } = require('../lib/instrument/state-ops.js')

// A hub stand-in: real state-ops, a scripted agent. No network, no device.
function fakeHub({ live = true, ack = true, goneAfterPush = false } = {}) {
  let seq = 0
  const h = {
    hellos: live ? 1 : 0,
    live,
    holds: 0,
    released: 0,
    pushed: [],
    stateOps: createStateOps({ session: 's1' }),
    agentLive: () => h.live,
    hold() {
      h.holds++
      return () => h.released++
    },
    push(cmd, { ack: want } = {}) {
      const full = { v: 1, id: `c-${++seq}`, ...cmd, seq, session: 's1' }
      h.stateOps.track(full, { ack: want, now: Date.now() })
      h.pushed.push(full)
      if (goneAfterPush) h.live = false
      if (ack)
        setTimeout(() => {
          for (const phase of ['received', 'applied'])
            h.stateOps.onAck({ id: full.id, seq: full.seq, phase, session: 's1' })
        }, 2)
      return full
    },
  }
  return h
}
const step = { op: 'setState', line: 0, layer: 'global', path: 'user.tier', value: 'premium' }
const base = (hub, extra = {}) => ({
  hub,
  cfg: {},
  device: {},
  step,
  connectMs: 200,
  stepMs: 300,
  label: 'cli',
  ...extra,
})

describe('runStateOnce', () => {
  it('runs the step, holds the hub for it and releases the hold', async () => {
    const hub = fakeHub()
    const r = await runStateOnce(base(hub))
    expect(r.detail).toContain('global.user.tier')
    expect(hub.pushed).toHaveLength(1)
    expect(hub.holds).toBeGreaterThan(0)
    expect(hub.released).toBe(hub.holds)
  })
  it('times out waiting for the agent: UNREACHABLE, or GONE when it was seen before; the hold is released', async () => {
    const hub = fakeHub({ live: false })
    await expect(runStateOnce(base(hub, { connectMs: 120 }))).rejects.toMatchObject({ code: 'STATE_AGENT_UNREACHABLE' })
    await expect(runStateOnce(base(hub, { connectMs: 120, agentSeen: true }))).rejects.toMatchObject({
      code: 'STATE_AGENT_GONE',
    })
    expect(hub.released).toBe(hub.holds)
    expect(hub.pushed).toHaveLength(0)
  })
  it('names the hub in the message, and drops the window sentences when the hub does not stay open', async () => {
    const hub = fakeHub({ live: false })
    const e = await runStateOnce(base(hub, { connectMs: 60, hubLabel: 'hub of this command', staysOpen: false })).catch(
      (x) => x,
    )
    expect(e.message).toContain('hub of this command')
    expect(e.message).not.toContain('stays open')
  })
  it('fires onLive when the agent is live', async () => {
    let n = 0
    await runStateOnce(base(fakeHub(), { onLive: () => n++ }))
    expect(n).toBe(1)
  })
  it('maps an ack timeout to AGENT_GONE when the agent stopped polling, else keeps ACK_TIMEOUT', async () => {
    const gone = fakeHub({ ack: false, goneAfterPush: true })
    await expect(runStateOnce(base(gone, { stepMs: 80 }))).rejects.toMatchObject({ code: 'STATE_AGENT_GONE' })
    const slow = fakeHub({ ack: false })
    await expect(runStateOnce(base(slow, { stepMs: 80 }))).rejects.toMatchObject({ code: 'STATE_ACK_TIMEOUT' })
    expect(gone.released).toBe(gone.holds)
    expect(slow.released).toBe(slow.holds)
  })
  // The agent's reply to a snapshot: acked inside push (before the runner waits) or on a microtask (after it starts).
  // No timers, so the ordering cannot depend on the platform's timer resolution.
  const replyWith = (hub, layers, when) => {
    const sp = hub.push.bind(hub)
    hub.push = (cmd, o) => {
      const f = sp(cmd, o)
      const ack = () =>
        hub.stateOps.onAck({ id: f.id, seq: f.seq, phase: 'applied', session: 's1', result: { layers } })
      if (when === 'sync') ack()
      else queueMicrotask(ack)
      return f
    }
  }
  for (const when of ['sync', 'microtask']) {
    it(`ends the flow on every path: a snapshot taken for the call is dropped (ack ${when})`, async () => {
      const hub = fakeHub({ ack: false })
      replyWith(hub, { global: { a: 1 } }, when)
      let seen
      const r = await runStateOnce(
        base(hub, {
          step: { op: 'snapshot', line: 0, name: 'n1' },
          after: (st) => (seen = hub.stateOps.getSnapshot(`${st.scope}:n1`)),
        }),
      )
      expect(seen).toEqual({ global: { a: 1 } })
      expect(r.extra).toEqual({ global: { a: 1 } })
      // endFlow ran in finally: the snapshot is gone
      const keys = [...(hub.stateOps.listSnapshots ? hub.stateOps.listSnapshots() : [])]
      expect(JSON.stringify(keys)).not.toContain('n1')
    })
  }
  it('ends the flow on an error path too: a snapshot taken before a failed step is dropped', async () => {
    const hub = fakeHub({ ack: false })
    const dropped = []
    const orig = hub.stateOps.deleteSnapshot
    hub.stateOps.deleteSnapshot = (k) => {
      dropped.push(k)
      return orig.call(hub.stateOps, k)
    }
    const snap = { op: 'snapshot', line: 0, name: 'n2' }
    replyWith(hub, { global: {} }, 'microtask')
    const ok = await runStateOnce(base(hub, { step: snap }))
    expect(ok.detail).toContain('n2')
    expect(dropped.some((k) => k.endsWith(':n2'))).toBe(true)
    const failing = fakeHub({ ack: false })
    let ended = 0
    const sd = failing.stateOps.deleteSnapshot
    failing.stateOps.deleteSnapshot = (k) => {
      ended++
      return sd.call(failing.stateOps, k)
    }
    failing.stateOps.saveSnapshot('x:seed', { a: 1 }, 1)
    const stateSteps = require('../lib/e2e/state-steps.js')
    const origBegin = stateSteps.beginFlow
    stateSteps.beginFlow = (o) => {
      const r = origBegin(o)
      if (r.state) r.state.snapshots.add('x:seed')
      return r
    }
    try {
      await expect(runStateOnce(base(failing, { stepMs: 60 }))).rejects.toMatchObject({ code: 'STATE_ACK_TIMEOUT' })
    } finally {
      stateSteps.beginFlow = origBegin
    }
    expect(ended).toBe(1)
  })
  it('aborts when the signal fires while waiting for the agent', async () => {
    const hub = fakeHub({ live: false })
    const ac = new AbortController()
    setTimeout(() => ac.abort(new Error('stop it')), 30)
    await expect(runStateOnce(base(hub, { signal: ac.signal, connectMs: 5000 }))).rejects.toThrow('stop it')
    expect(hub.released).toBe(hub.holds)
  })
  it('refuses with STATE_NO_HUB when there is no hub', async () => {
    await expect(runStateOnce(base(null))).rejects.toMatchObject({ code: 'STATE_NO_HUB' })
  })
})

describe('requireAgentNode', () => {
  it('passes the maxBytes cap and throws STATE_NOT_INSTRUMENTED when the node is absent', async () => {
    const appstate = require('../lib/e2e/appstate.js')
    const orig = appstate.readAgentState
    let got
    appstate.readAgentState = async (d, o, x) => {
      got = x
      return { present: false }
    }
    try {
      await expect(requireAgentNode({}, { maxStateBytes: 77 })).rejects.toMatchObject({
        code: 'STATE_NOT_INSTRUMENTED',
      })
      expect(got).toEqual({ maxBytes: 77 })
      appstate.readAgentState = async () => ({ present: true })
      await expect(requireAgentNode({}, {})).resolves.toBeUndefined()
    } finally {
      appstate.readAgentState = orig
    }
  })
})
