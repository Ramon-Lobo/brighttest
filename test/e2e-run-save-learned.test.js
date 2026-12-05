import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import e2e from '../lib/e2e/run.js'
import { loadConfig } from '../lib/config.js'

// `e2e run --save-learned` turns the focus moves of a run into draft screen maps. Fake device, no lease, no sleep.
const require = createRequire(import.meta.url)
const sg = require('../lib/e2e/sgnodes.js')
const cli = require('../bin/cli.js')

// A column of three buttons: a, b, c. Down and Up move one step.
function makeColumn() {
  const state = { focus: 'a' }
  const ids = ['a', 'b', 'c']
  return {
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

let dir, cfg, flow, out
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-e2e-save-learned-'))
  cfg = loadConfig(dir, null)
  flow = path.join(dir, 'f.e2e.yaml')
  fs.writeFileSync(flow, 'steps:\n  - focus: { id: c }\n  - focus: { id: a }\n')
  out = []
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true))
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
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
const runIt = (extra = {}) =>
  e2e.run(
    cfg,
    { e2eAction: 'run', flows: [flow], host: 'h1', screenshotsMode: 'off', logs: false, ...extra },
    { createDevice: makeColumn, acquireForLane },
  )
const screensDir = () => path.join(dir, 'flows', 'screens')
const files = () => (fs.existsSync(screensDir()) ? fs.readdirSync(screensDir()).sort() : [])
const text = () => out.join('')

describe('e2e run --save-learned', () => {
  it('writes one exact draft for the screen the run walked', async () => {
    expect(await runIt({ saveLearned: true })).toBe(0)
    expect(files()).toHaveLength(1)
    const file = files()[0]
    expect(file).toBe('a.screen.json')
    const map = JSON.parse(fs.readFileSync(path.join(screensDir(), file), 'utf8'))
    expect(map.name).toBe(file.replace('.screen.json', ''))
    expect(map.complete).toBe(false)
    expect(map.match).toEqual({ present: ['a', 'b', 'c', 'root'] })
    expect(map.edges.map((e) => `${e.from}|${e.key}|${e.to}`)).toEqual(['a|Down|b', 'b|Up|a', 'b|Down|c', 'c|Up|b'])
    expect(text()).toContain('save-learned: 1 written, 0 refused')
    expect(text()).toContain(`wrote flows/screens/${file}`)
  })

  it('is deterministic: a second run in a fresh folder writes the same bytes', async () => {
    await runIt({ saveLearned: true })
    const first = fs.readFileSync(path.join(screensDir(), files()[0]), 'utf8')
    fs.rmSync(screensDir(), { recursive: true, force: true })
    await runIt({ saveLearned: true })
    expect(fs.readFileSync(path.join(screensDir(), files()[0]), 'utf8')).toBe(first)
  })

  it('refuses to overwrite an existing map and says so', async () => {
    await runIt({ saveLearned: true })
    const file = path.join(screensDir(), files()[0])
    fs.writeFileSync(file, 'reviewed by a person\n')
    out.length = 0
    expect(await runIt({ saveLearned: true })).toBe(0)
    expect(fs.readFileSync(file, 'utf8')).toBe('reviewed by a person\n')
    expect(files()).toHaveLength(1)
    expect(text()).toContain('save-learned: 0 written, 1 refused')
    expect(text()).toContain(`refused flows/screens/${path.basename(file)}: already exists, never overwritten`)
  })

  it('writes nothing without the flag', async () => {
    expect(await runIt()).toBe(0)
    expect(fs.existsSync(screensDir())).toBe(false)
    expect(text()).not.toContain('save-learned')
  })
})

describe('e2e run --save-learned failure and name safety', () => {
  it('a blocked output folder warns and leaves the exit code and the JUnit file alone', async () => {
    fs.mkdirSync(path.join(dir, 'flows'))
    fs.writeFileSync(path.join(dir, 'flows', 'screens'), 'a file, not a folder')
    const junit = path.join(dir, 'out.xml')
    expect(await runIt({ saveLearned: true, junit })).toBe(0)
    expect(fs.existsSync(junit)).toBe(true)
    expect(text()).not.toContain('save-learned: ')
  })

  it('refuses a draft whose name a map in another library folder already uses', async () => {
    fs.writeFileSync(
      path.join(dir, 'brighttest.json'),
      JSON.stringify({ e2e: { screens: ['flows/screens', 'shared'] } }),
    )
    cfg = loadConfig(dir, null)
    fs.mkdirSync(path.join(dir, 'flows', 'screens'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'shared'))
    const other = path.join(dir, 'shared', 'a.screen.json')
    const body = JSON.stringify({
      schema: 'brighttest-screen/v1',
      name: 'a',
      match: { present: ['zzz'] },
      complete: false,
      edges: [],
    })
    fs.writeFileSync(other, body)
    expect(await runIt({ saveLearned: true })).toBe(0)
    expect(files()).toEqual([])
    expect(fs.readFileSync(other, 'utf8')).toBe(body)
    expect(text()).toContain('save-learned: 0 written, 1 refused')
    expect(text()).toContain('refused flows/screens/a.screen.json: name already used by a map in the screen library')
    out.length = 0
    expect(await runIt()).toBe(0) // the next run still loads the library
  })
})

describe('e2e run --save-learned flag and help', () => {
  it('parses the flag, default off', () => {
    expect(cli.parseE2eArgs(['run', 'a.e2e.yaml', '--save-learned']).saveLearned).toBe(true)
    expect(cli.parseE2eArgs(['run', 'a.e2e.yaml']).saveLearned).toBeFalsy()
  })

  it('lists the flag in e2e help and says it writes drafts only and never overwrites', () => {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'e2e', '--help'], {
      encoding: 'utf8',
      cwd: dir,
    })
    expect(r.status).toBe(0)
    expect(r.stdout).toMatch(/--save-learned\s+\(run\) Write draft screen maps/)
    expect(r.stdout).toContain('Drafts only')
    expect(r.stdout).toContain('never overwritten')
  })
})
