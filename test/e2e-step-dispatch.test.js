import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import e2eRun, { execStep, makeCtx, focusScreenFindings } from '../lib/e2e/run.js'
import { loadConfig } from '../lib/config.js'
import { RouteFacts } from '../lib/e2e/route-facts.js'
import { createRequire } from 'module'
import { parseFlow } from '../lib/e2e/flow.js'

// run.js reaches navigate.js through require(); take the same cached module so the spy sees its calls.
const nav = createRequire(import.meta.url)('../lib/e2e/navigate.js')

describe('step dispatch tables', () => {
  it('execStep rejects an unknown op and inherited property names', async () => {
    await expect(execStep({ op: 'nope' }, {})).rejects.toThrow('unsupported step op: nope')
    await expect(execStep({ op: 'constructor' }, {})).rejects.toThrow('unsupported step op: constructor')
  })

  it('execStep runs a handler picked by op', async () => {
    const r = await execStep({ op: 'requires', requires: {} }, { deviceInfo: {} })
    expect(r).toEqual({ detail: 'requirements met' })
    expect(await execStep({ op: 'screenshot', name: 'home.png' }, {})).toEqual({ detail: 'home.png' })
  })

  it('parseFlow rejects keys that only exist on Object.prototype', () => {
    expect(() => parseFlow('steps:\n  - constructor: x\n')).toThrow(/unknown step "constructor"/)
  })
})

describe('run-wide focus facts on the step context', () => {
  afterEach(() => vi.restoreAllMocks())
  const flow = { config: {}, steps: [] }
  const focusStep = { op: 'focus', selector: { id: 'save' } }
  const spy = () => vi.spyOn(nav, 'focusTo').mockResolvedValue({ presses: 0, route: [], screen: null })

  it('makeCtx carries the partition and the unit id; without them focus gets no facts', async () => {
    const part = new RouteFacts().partition('192.0.2.1', 'dev')
    const focus = spy()
    await execStep(focusStep, makeCtx({ device: {}, cfg: {}, opts: {}, flow, routeFacts: part, unitId: 'one.yaml' }))
    expect(focus.mock.calls[0][2].facts).toEqual({ partition: part, unitId: 'one.yaml' })
    await execStep(focusStep, makeCtx({ device: {}, cfg: {}, opts: {}, flow }))
    expect(focus.mock.calls[1][2].facts).toBeUndefined()
  })

  it('a subflow shares the parent partition by reference', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-facts-'))
    try {
      fs.writeFileSync(path.join(dir, 'sub.yaml'), 'steps:\n  - focus: { id: save }\n')
      const part = new RouteFacts().partition('192.0.2.1', 'dev')
      const focus = spy()
      const ctx = makeCtx({
        device: {},
        cfg: {},
        opts: {},
        flow: { ...flow, file: path.join(dir, 'parent.yaml') },
        routeFacts: part,
        unitId: 'parent.yaml',
      })
      await execStep({ op: 'runFlow', file: 'sub.yaml' }, ctx)
      const seen = focus.mock.calls[0][2].facts
      expect(seen.partition).toBe(part)
      expect(seen.unitId).toBe('parent.yaml')
      // what the subflow records is visible to the parent afterwards
      seen.partition.record(seen.unitId, 'screen', '#a', 'Down', '#b')
      expect(ctx.routeFacts.lookup('parent.yaml', 'screen', '#a', 'Down')).toMatchObject({ to: '#b', rank: 'observed' })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('focus step: screen key and run detail', () => {
  afterEach(() => vi.restoreAllMocks())
  const flow = { config: {}, steps: [] }
  const ctxOf = (extra = {}) => makeCtx({ device: {}, cfg: {}, opts: {}, flow, ...extra })

  it('passes the step screen to the navigator', async () => {
    const focus = vi.spyOn(nav, 'focusTo').mockResolvedValue({ presses: 0, route: [], screen: null })
    await execStep({ op: 'focus', selector: { id: 'b4' }, screen: 'tabs-b' }, ctxOf())
    expect(focus.mock.calls[0][2].screen).toBe('tabs-b')
    await execStep({ op: 'focus', selector: { id: 'b4' } }, ctxOf())
    expect(focus.mock.calls[1][2].screen).toBeUndefined()
  })

  it('a crossing step prints the screens it walked and the press sources', async () => {
    const route = Array.from({ length: 6 }, () => ({ source: 'map' }))
    vi.spyOn(nav, 'focusTo').mockResolvedValue({
      presses: 6,
      route,
      screen: { key: 'S:1', label: 'tabs-a' },
      across: ['tabs-a', 'tabs-b'],
    })
    const r = await execStep({ op: 'focus', selector: { id: 'b4' } }, ctxOf())
    expect(r.detail).toBe('{id: "b4"} (6 presses across screens "tabs-a" -> "tabs-b": map 6)')
  })

  it('a step that stayed on one screen prints what it printed before', async () => {
    vi.spyOn(nav, 'focusTo').mockResolvedValue({
      presses: 2,
      route: [{ source: 'geometry' }, { source: 'map' }],
      screen: { key: 'S:1', label: 'tabs-a' },
    })
    const r = await execStep({ op: 'focus', selector: { id: 'a3' } }, ctxOf())
    expect(r.detail).toBe('{id: "a3"} (2 presses on screen "tabs-a": map 1, geometry 1)')
  })
})

describe('focus step: screen names are checked before any device call', () => {
  afterEach(() => vi.restoreAllMocks())
  const maps = [{ name: 'tabs-a' }, { name: 'tabs-b' }]
  const steps = (...screens) =>
    parseFlow(
      `appId: dev\nsteps:\n${screens.map((s) => `  - focus: { id: x${s ? `, screen: ${s}` : ''} }`).join('\n')}\n`,
    )

  it("lists a step that names a screen outside the flow's maps, with its line number", () => {
    const f = steps('tabs-b', '', 'nope')
    expect(focusScreenFindings(f, maps, 'flows/a.e2e.yaml')).toEqual([
      {
        file: 'flows/a.e2e.yaml',
        pointer: '',
        message: 'focus step at line 5 names screen "nope", which is not among this flow\'s screen maps',
      },
    ])
    expect(focusScreenFindings(steps('tabs-a', 'tabs-b'), maps, 'x')).toEqual([])
    expect(focusScreenFindings(steps('tabs-a'), [], 'x')).toHaveLength(1)
  })

  it('a unit with such a step fails with exit 1 and presses nothing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-focus-screen-'))
    try {
      fs.mkdirSync(path.join(dir, 'screens'))
      const map = (name) => ({
        schema: 'brighttest-screen/v1',
        name,
        match: { present: [`${name}-a`] },
        edges: [],
      })
      fs.writeFileSync(path.join(dir, 'screens', 'tabs-a.screen.json'), JSON.stringify(map('tabs-a')))
      const file = path.join(dir, 'a.e2e.yaml')
      fs.writeFileSync(file, 'appId: dev\nsteps:\n  - launch\n  - focus: { id: x, screen: nope }\n')
      const calls = []
      const touch = (n) => async () => {
        calls.push(n)
        return n === 'deviceInfo' ? { model: 'Stub', firmware: '1', developerEnabled: true } : 200
      }
      const device = {
        deviceInfo: touch('deviceInfo'),
        keypress: touch('keypress'),
        launch: touch('launch'),
        ecpGet: touch('ecpGet'),
      }
      const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
      const cfg = { ...loadConfig(dir, null), e2e: { screens: ['screens'] } }
      const code = await e2eRun.run(
        cfg,
        { e2eAction: 'run', flows: [file], host: 'h1', screenshotsMode: 'off', logs: false, cwd: dir },
        {
          createDevice: () => device,
          acquireForLane: async () => ({ lease: { release() {} } }),
          startLanHub: (o) => createRequire(import.meta.url)('../lib/instrument/hub.js').startLanHub({ ...o, port: 0 }),
        },
      )
      expect(code).toBe(1)
      const text = [...err.mock.calls, ...outSpy.mock.calls].map((c) => String(c[0])).join('')
      expect(text).toMatch(/focus step at line 4 names screen "nope", which is not among this flow's screen maps/)
      expect(calls).not.toContain('launch')
      expect(calls).not.toContain('keypress')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a subflow with such a step fails when it loads, before its first step', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-focus-screen-'))
    try {
      fs.writeFileSync(path.join(dir, 'sub.yaml'), 'steps:\n  - focus: { id: x, screen: nope }\n')
      const focus = vi.spyOn(nav, 'focusTo').mockResolvedValue({ presses: 0, route: [], screen: null })
      const ctx = makeCtx({
        device: {},
        cfg: {},
        opts: {},
        flow: { config: {}, steps: [], file: path.join(dir, 'parent.yaml') },
        screens: [{ name: 'tabs-a' }],
      })
      await expect(execStep({ op: 'runFlow', file: 'sub.yaml' }, ctx)).rejects.toThrow(
        /runFlow sub\.yaml: focus step at line 2 names screen "nope", which is not among this flow's screen maps/,
      )
      expect(focus).not.toHaveBeenCalled()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
