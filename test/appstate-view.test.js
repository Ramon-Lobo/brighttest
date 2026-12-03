import { describe, it, expect } from 'vitest'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const appstate = require('../lib/e2e/appstate.js')
const { appStateGet } = require('../lib/mcp/state-tools.js')
const { appState } = require('../lib/mcp/device-tools.js')
const studio = require('../lib/studio/server.js')

const nodes = (inner) =>
  `<sgnodes><status>OK</status><All_Nodes><Default name="" /><Scene name="root">${inner}</Scene></All_Nodes></sgnodes>`
const esc = (o) => (typeof o === 'string' ? o : JSON.stringify(o)).replace(/"/g, '&quot;')
const agentNode = (layers, extra = {}) =>
  `<Label name="__bt_agent" text="${esc({ v: 1, seq: 7, snapshot: { layers }, truncated: [], ...extra })}" />`
const legacyNode = (state) => `<Label name="__bt_state" text="${esc(state)}" />`
// A fake ECP reader: the node-id fast path and the full tree both answer with the same document.
const fakeDevice = (inner) => ({ ecpGet: async () => ({ text: nodes(inner) }) })

const LAYERS = {
  global: { user: { tier: 'gold', token: 'abc123' }, profile: { pin: '4455', name: 'Sam' } },
  scene: { screen: 'home', list: ['a', 'b'] },
}
const err = async (p) => {
  try {
    await p
  } catch (e) {
    return e
  }
  return null
}

describe('readStateView', () => {
  it('reads the agent node first', async () => {
    const v = await appstate.readStateView(fakeDevice(agentNode(LAYERS) + legacyNode({ x: 1 })), {})
    expect(v.source).toBe('agent')
    expect(v.value.scene).toEqual(LAYERS.scene)
    expect(v.seq).toBe(7)
    expect(v.truncated).toEqual([])
    expect(v.bytes).toBe(Buffer.byteLength(JSON.stringify(v.value)))
  })
  it('falls back to the legacy node', async () => {
    const v = await appstate.readStateView(fakeDevice(legacyNode({ current: 'Home' })), {})
    expect(v).toMatchObject({ source: 'legacy', value: { current: 'Home' }, seq: null })
  })
  it('is STATE_NOT_PUBLISHED when neither node exists', async () => {
    const e = await err(appstate.readStateView(fakeDevice('<Label name="x" />'), {}))
    expect(e.code).toBe('STATE_NOT_PUBLISHED')
  })
  it('is STATE_UNREADABLE for an unreadable agent node and for an unreadable legacy node', async () => {
    const a = await err(appstate.readStateView(fakeDevice('<Label name="__bt_agent" text="not json" />'), {}))
    expect(a.code).toBe('STATE_UNREADABLE')
    const l = await err(appstate.readStateView(fakeDevice('<Label name="__bt_state" text="not json" />'), {}))
    expect(l.code).toBe('STATE_UNREADABLE')
    expect(l.message).not.toContain('not json')
  })
  it('narrows by layer (case-insensitive) and path', async () => {
    const d = fakeDevice(agentNode(LAYERS))
    const a = await appstate.readStateView(d, { layer: 'Scene' })
    expect(a).toMatchObject({ layer: 'Scene', value: LAYERS.scene })
    const b = await appstate.readStateView(d, { layer: 'global', path: 'profile.name' })
    expect(b).toMatchObject({ layer: 'global', path: 'profile.name', value: 'Sam' })
  })
  it('is STATE_LAYER_NOT_FOUND with the layer list', async () => {
    const e = await err(appstate.readStateView(fakeDevice(agentNode(LAYERS)), { layer: 'nope' }))
    expect(e.code).toBe('STATE_LAYER_NOT_FOUND')
    expect(e.data.layers).toEqual(['global', 'scene'])
  })
  it('is STATE_PATH_NOT_FOUND with the keys where the walk stopped', async () => {
    const e = await err(appstate.readStateView(fakeDevice(agentNode(LAYERS)), { layer: 'scene', path: 'nope' }))
    expect(e.code).toBe('STATE_PATH_NOT_FOUND')
    expect(e.data.keys).toEqual(['screen', 'list'])
  })
  it('is APP_STATE_TOO_LARGE with bytes and cap, for the view and for the published document', async () => {
    const d = fakeDevice(agentNode(LAYERS))
    const e = await err(appstate.readStateView(d, { layer: 'global', maxBytes: 20 }))
    expect(e.code).toBe('APP_STATE_TOO_LARGE')
    expect(e.data.cap).toBe(20)
    expect(e.data.bytes).toBeGreaterThan(20)
    const f = await err(appstate.readStateView(d, { maxBytes: 40 }))
    expect(f.code).toBe('APP_STATE_TOO_LARGE')
    expect(f.data).toMatchObject({ cap: 40 })
    expect(f.data.bytes).toBeGreaterThan(40)
  })
  it('counts the bytes of the masked value', async () => {
    const big = { global: { token: 'x'.repeat(500), n: 1 } }
    const v = await appstate.readStateView(fakeDevice(agentNode(big)), { layer: 'global', maxBytes: 1000 })
    expect(v.value.token).toBe('<redacted:token>')
    expect(v.bytes).toBe(Buffer.byteLength(JSON.stringify(v.value)))
    expect(v.bytes).toBeLessThan(100)
  })
  it('masks before narrowing: a path into a masked key returns the mask', async () => {
    const d = fakeDevice(agentNode(LAYERS))
    const a = await appstate.readStateView(d, { layer: 'global', path: 'user.token' })
    expect(a.value).toBe('<redacted:token>')
    const b = await appstate.readStateView(d, { path: 'global.profile.pin', masks: ['global.profile.pin'] })
    expect(b.value).toBe('<redacted:pin>')
    const c = await appstate.readStateView(d, {
      layer: 'global',
      path: 'profile.pin',
      masks: ['layers.global.profile.pin'],
    })
    expect(c.value).toBe('<redacted:pin>')
  })
  it('masks the legacy state too', async () => {
    const v = await appstate.readStateView(fakeDevice(legacyNode({ auth: { a: 1 }, ok: 2 })), {})
    expect(v.value).toEqual({ auth: '<redacted:auth>', ok: 2 })
  })
})

describe('masking parity between MCP and Studio', () => {
  const masks = ['global.profile.pin']
  const ctx = (device) => ({
    limits: { maxStateBytes: 128 * 1024 },
    loadCfg: () => ({ instrument: { state: { redact: { paths: masks } } } }),
    withDevice: (call, fn) => fn({ device }),
  })
  it('shows the same masked tree on app_state_get, app_state and the Studio mask', async () => {
    const device = fakeDevice(agentNode(LAYERS))
    const get = await appStateGet(ctx(device), {}, undefined)
    const all = await appState(ctx(device), {}, undefined)
    const sg = require('../lib/e2e/sgnodes')
    const tree = await sg.fetchTreeFor(device, { id: appstate.AGENT_NODE_ID })
    const ag = appstate.extractAgentState(tree.roots)
    const layers = Object.fromEntries(Object.entries(ag.layers).map(([k, v]) => [k, { state: v, truncated: [] }]))
    const studioMasked = studio._test.maskAgent({ layers }, masks)
    const studioView = Object.fromEntries(Object.entries(studioMasked.layers).map(([k, v]) => [k, v.state]))
    expect(get.value).toEqual(studioView)
    expect(all.state).toEqual(studioView)
    expect(get.value.global.user.token).toBe('<redacted:token>')
    expect(get.value.global.profile.pin).toBe('<redacted:pin>')
    expect(get.value.global.profile.name).toBe('Sam')
  })
  it('app_state_get narrows into a masked key and gets the mask', async () => {
    const r = await appStateGet(ctx(fakeDevice(agentNode(LAYERS))), { layer: 'global', path: 'profile.pin' }, undefined)
    expect(r.value).toBe('<redacted:pin>')
  })
  it('both readers share the error path', async () => {
    const device = fakeDevice('<Label name="x" />')
    expect((await err(appStateGet(ctx(device), {}, undefined))).code).toBe('STATE_NOT_PUBLISHED')
    expect((await err(appState(ctx(device), {}, undefined))).code).toBe('STATE_NOT_PUBLISHED')
  })
})
