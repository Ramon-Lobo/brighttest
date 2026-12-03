import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import e2e from '../lib/e2e/run.js'
import { loadConfig } from '../lib/config.js'

// run() hands the flow's resolved screen maps to the focus step: a map-backed step takes the map edge, a map the
// device contradicts fails the unit with the drift message, a run without maps is unchanged. Fake device, no lease.
const require = createRequire(import.meta.url)
const sg = require('../lib/e2e/sgnodes.js')
const nav = require('../lib/e2e/navigate.js')

// Two screens. "menu" (a, b, c) opens "detail" (x, y) when c is pressed Down; moves overrides model a device that
// does something other than the map says.
function makeDevice(moves = {}) {
  const screens = {
    menu: { ids: ['a', 'b', 'c'], to: { 'c|Down': { screen: 'detail', focus: 'x' } } },
    detail: { ids: ['x', 'y'], to: {} },
  }
  const state = { screen: 'menu', focus: 'a', presses: [] }
  return {
    state,
    deviceInfo: async () => ({ model: 'Stub', firmware: '1', developerEnabled: true }),
    async keypress(key) {
      state.presses.push(key)
      const s = screens[state.screen]
      const rule = { ...s.to, ...(state.screen === 'menu' ? moves : {}) }[`${state.focus}|${key}`]
      if (rule && typeof rule === 'object') Object.assign(state, rule)
      else if (rule) state.focus = rule
      else {
        const i = s.ids.indexOf(state.focus)
        if (key === 'Down' && i < s.ids.length - 1) state.focus = s.ids[i + 1]
        if (key === 'Up' && i > 0) state.focus = s.ids[i - 1]
      }
      return 200
    },
    async ecpGet() {
      const s = screens[state.screen]
      const kids = s.ids
        .map(
          (id, i) =>
            `<Button name="${id}" bounds="{100, ${100 + i * 100}, 200, 60}"${state.focus === id ? ' focused="true"' : ''} />`,
        )
        .join('')
      return {
        status: 200,
        text: `<sgnodes><All_Nodes node-count="4"><Default name="" /><Scene name="root" bounds="{0, 0, 1920, 1080}">${kids}</Scene></All_Nodes><status>OK</status></sgnodes>`,
      }
    },
  }
}

const settingsMenu = {
  schema: 'brighttest-screen/v1',
  name: 'settings-menu',
  match: { present: ['a', 'b', 'c'], absent: ['x'] },
  edges: [
    { from: 'a', key: 'Down', to: 'b' },
    { from: 'b', key: 'Down', to: 'c' },
  ],
}

let dir, cfg, out
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-e2e-maps-'))
  fs.mkdirSync(path.join(dir, 'screens'))
  fs.writeFileSync(path.join(dir, 'brighttest.json'), JSON.stringify({ e2e: { screens: 'screens' } }))
  fs.writeFileSync(path.join(dir, 'screens', 'settings-menu.screen.json'), JSON.stringify(settingsMenu))
  out = []
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true))
  vi.spyOn(process.stderr, 'write').mockImplementation((s) => (out.push(String(s)), true))
  const settle = sg.waitForSettle
  vi.spyOn(sg, 'waitForSettle').mockImplementation((device, o) =>
    settle(device, { ...o, intervalMs: 0, timeoutMs: 200 }),
  )
  cfg = loadConfig(dir, null)
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

const flowFile = (name, body) => {
  const file = path.join(dir, name)
  fs.writeFileSync(file, body)
  return file
}
const runFlow = (file, device) =>
  e2e.run(
    cfg,
    { e2eAction: 'run', flows: [file], host: 'h1', screenshotsMode: 'off', logs: false },
    { createDevice: () => device, acquireForLane: async () => ({ lease: { release() {} } }) },
  )

describe('focus step with screen maps', () => {
  it('passes the resolved maps to the navigator and follows the map edges', async () => {
    const focus = vi.spyOn(nav, 'focusTo')
    const device = makeDevice()
    const code = await runFlow(flowFile('map.e2e.yaml', 'steps:\n  - focus: { id: c }\n'), device)
    expect(code).toBe(0)
    expect(focus.mock.calls[0][2].screens.map((m) => m.name)).toEqual(['settings-menu'])
    expect(device.state.presses).toEqual(['Down', 'Down'])
    expect(out.join('')).toContain('on screen "settings-menu"')
    expect(out.join('')).toContain('map 2')
  })

  it('fails the unit with the drift message when the device contradicts the map', async () => {
    const device = makeDevice({ 'a|Down': 'c' })
    const code = await runFlow(flowFile('drift.e2e.yaml', 'steps:\n  - focus: { id: c }\n'), device)
    expect(code).not.toBe(0)
    const text = out.join('')
    expect(text).toContain('screen map drift in screens/settings-menu.screen.json /edges/0 (screen "settings-menu")')
    expect(text).toContain('#a + Down should focus #b, but focus moved to #c (press 1 of the route to {id: "c"}).')
  })

  it('a flow with maps turned off ignores them', async () => {
    const focus = vi.spyOn(nav, 'focusTo')
    const device = makeDevice({ 'a|Down': 'c' })
    const code = await runFlow(
      flowFile('off.e2e.yaml', 'config:\n  screens: []\nsteps:\n  - focus: { id: c }\n'),
      device,
    )
    expect(code).toBe(0)
    expect(focus.mock.calls[0][2].screens).toEqual([])
    expect(device.state.presses).toEqual(['Down'])
  })

  it('a project without a map library runs as before', async () => {
    fs.rmSync(path.join(dir, 'brighttest.json'))
    cfg = loadConfig(dir, null)
    const device = makeDevice()
    const code = await runFlow(flowFile('none.e2e.yaml', 'steps:\n  - focus: { id: c }\n'), device)
    expect(code).toBe(0)
    expect(device.state.presses).toEqual(['Down', 'Down'])
    expect(out.join('')).not.toContain('map ')
  })
})
