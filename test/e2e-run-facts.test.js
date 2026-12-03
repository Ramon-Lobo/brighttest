import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import e2e from '../lib/e2e/run.js'
import { RouteFacts } from '../lib/e2e/route-facts.js'
import { loadConfig } from '../lib/config.js'

// run() keeps one route-facts store for the whole run, split per device and app: flows on the same device and
// app share facts, a second device or a second app never sees them. Fake device, no lease, no sleep.
const require = createRequire(import.meta.url)
const sg = require('../lib/e2e/sgnodes.js')
const nav = require('../lib/e2e/navigate.js')

// A column of three buttons: a, b, c. Down and Up move one step.
function makeColumn() {
  const state = { focus: 'a' }
  const ids = ['a', 'b', 'c']
  return {
    state,
    deviceInfo: async () => ({ model: 'Stub', firmware: '1', developerEnabled: true }),
    async keypress(key) {
      const i = ids.indexOf(state.focus)
      if (key === 'Down' && i < 2) state.focus = ids[i + 1]
      if (key === 'Up' && i > 0) state.focus = ids[i - 1]
      return 200
    },
    async ecpGet() {
      const box = (id, y) =>
        `<Button name="${id}" bounds="{100, ${y}, 200, 60}"${state.focus === id ? ' focused="true"' : ''} />`
      return {
        status: 200,
        text: `<sgnodes><All_Nodes node-count="4"><Default name="" /><Scene name="root" bounds="{0, 0, 1920, 1080}">${box('a', 100)}${box('b', 300)}${box('c', 500)}</Scene></All_Nodes><status>OK</status></sgnodes>`,
      }
    },
  }
}

let dir, cfg, files
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-e2e-facts-'))
  cfg = loadConfig(dir, null)
  const write = (name, head) => {
    const file = path.join(dir, name)
    fs.writeFileSync(file, `${head}steps:\n  - focus: { id: c }\n  - focus: { id: a }\n`)
    return file
  }
  // Units go round-robin: f1 -> h1, f2 -> h2, f3 -> h1, f4 -> h2.
  files = [
    write('f1.e2e.yaml', ''),
    write('f2.e2e.yaml', ''),
    write('f3.e2e.yaml', ''),
    write('f4.e2e.yaml', 'appId: other\n'),
  ]
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  // The step reads trees with the default settle (250 ms between reads); make it instant.
  const settle = sg.waitForSettle
  vi.spyOn(sg, 'waitForSettle').mockImplementation((device, o) =>
    settle(device, { ...o, intervalMs: 0, timeoutMs: 200 }),
  )
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

const acquireForLane = async () => ({ lease: { release() {} } })
const unitName = (i) => `${path.basename(files[i])}`
const unitKey = (i) => `${path.relative(dir, files[i])}\n${unitName(i)}`
const unitsOf = (part) => [...new Set(part.snapshot().flatMap((f) => f.units))].sort()
const runAll = (deps) =>
  e2e.run(cfg, { e2eAction: 'run', flows: files, host: 'h1,h2', screenshotsMode: 'off', logs: false }, deps)

describe('run-wide focus facts', () => {
  it('splits facts per device and app, keyed by unit', async () => {
    const routeFacts = new RouteFacts()
    const code = await runAll({ createDevice: makeColumn, acquireForLane, routeFacts })
    expect(code).toBe(0)
    expect(unitsOf(routeFacts.partition('h1', 'dev'))).toEqual([unitKey(0), unitKey(2)].sort())
    expect(unitsOf(routeFacts.partition('h2', 'dev'))).toEqual([unitKey(1)])
    expect(unitsOf(routeFacts.partition('h2', 'other'))).toEqual([unitKey(3)])
    expect(routeFacts.partition('h1', 'other').size).toBe(0)
  })

  it('creates the store itself when the caller passes none', async () => {
    const focus = vi.spyOn(nav, 'focusTo')
    const code = await runAll({ createDevice: makeColumn, acquireForLane })
    expect(code).toBe(0)
    const parts = focus.mock.calls.map((c) => c[2].facts && c[2].facts.partition)
    expect(parts.every(Boolean)).toBe(true)
    expect(new Set(parts).size).toBe(3) // h1/dev, h2/dev, h2/other
  })
})
