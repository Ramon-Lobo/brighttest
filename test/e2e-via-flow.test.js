import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { prepareVia, runVia, outsideRoot } = require('../lib/e2e/via-flow.js')

let dir
const put = (name, text) => {
  const f = path.join(dir, name)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, text)
  return f
}
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-via-')))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

const plain = 'appId: dev\nsteps:\n  - press: Down\n  - press: Select\n'
const prep = (file, cfg = null) => prepareVia(file, { cfg, cwd: dir })

describe('prepareVia', () => {
  it('loads a flow and reports its step count and app id', () => {
    put('open.e2e.yaml', plain)
    const p = prep('open.e2e.yaml')
    expect(p.ok).toBe(true)
    expect(p.steps).toBe(2)
    expect(p.appId).toBe('dev')
    expect(p.file).toBe(path.join(dir, 'open.e2e.yaml'))
  })

  it('refuses a missing file', () => {
    const p = prep('nope.e2e.yaml')
    expect(p.ok).toBe(false)
    expect(p.errors[0]).toMatch(/no such file: nope\.e2e\.yaml/)
  })

  it('refuses a file that is not a flow, with the flow error text', () => {
    put('bad.e2e.yaml', 'steps:\n  - bogus: 1\n')
    const p = prep('bad.e2e.yaml')
    expect(p.ok).toBe(false)
    expect(p.errors[0]).toMatch(/^--via bad\.e2e\.yaml: /)
  })

  it('refuses a net step', () => {
    put('net.e2e.yaml', 'steps:\n  - clearHttp: {}\n')
    const p = prep('net.e2e.yaml')
    expect(p.ok).toBe(false)
    expect(p.errors.join('\n')).toMatch(/net steps need the instrument hub/)
  })

  it('refuses a state step', () => {
    put('state.e2e.yaml', 'steps:\n  - snapshot: { name: a }\n')
    const p = prep('state.e2e.yaml')
    expect(p.ok).toBe(false)
    expect(p.errors.join('\n')).toMatch(/state steps need the instrument hub/)
  })

  it('refuses a subflow with a net step, however deep', () => {
    put('top.e2e.yaml', 'steps:\n  - runFlow: { file: mid.e2e.yaml }\n')
    put('mid.e2e.yaml', 'steps:\n  - runFlow: { file: deep.e2e.yaml }\n')
    put('deep.e2e.yaml', 'steps:\n  - clearHttp: {}\n')
    const p = prep('top.e2e.yaml')
    expect(p.ok).toBe(false)
    expect(p.errors.join('\n')).toMatch(/subflow deep\.e2e\.yaml: net steps need the instrument hub/)
  })

  it('refuses a subflow that cannot be read', () => {
    put('top.e2e.yaml', 'steps:\n  - runFlow: { file: gone.e2e.yaml }\n')
    const p = prep('top.e2e.yaml')
    expect(p.ok).toBe(false)
    expect(p.errors.join('\n')).toMatch(/runFlow: cannot read gone\.e2e\.yaml/)
  })

  it('accepts a subflow without net or state steps', () => {
    put('top.e2e.yaml', 'steps:\n  - runFlow: { file: sub.e2e.yaml }\n')
    put('sub.e2e.yaml', plain)
    expect(prep('top.e2e.yaml').ok).toBe(true)
  })

  it('refuses a subflow with a state step', () => {
    put('top.e2e.yaml', 'steps:\n  - runFlow: { file: sub.e2e.yaml }\n')
    put('sub.e2e.yaml', 'steps:\n  - snapshot: { name: a }\n')
    const p = prep('top.e2e.yaml')
    expect(p.ok).toBe(false)
    expect(p.errors.join('\n')).toMatch(/subflow sub\.e2e\.yaml: state steps need the instrument hub/)
  })

  it('refuses log steps (log capture is off), at the top and in a subflow', () => {
    put('log.e2e.yaml', 'steps:\n  - assertLog: "hello"\n')
    expect(prep('log.e2e.yaml').errors.join('\n')).toMatch(/log steps \(assertLog, expectNoLog\) need log capture/)
    put('nolog.e2e.yaml', 'steps:\n  - expectNoLog: "bad"\n')
    put('top.e2e.yaml', 'steps:\n  - runFlow: { file: nolog.e2e.yaml }\n')
    expect(prep('top.e2e.yaml').errors.join('\n')).toMatch(/subflow nolog\.e2e\.yaml: log steps/)
  })

  it('reports a cycle offline (A -> B -> A)', () => {
    put('a.e2e.yaml', 'steps:\n  - runFlow: { file: b.e2e.yaml }\n')
    put('b.e2e.yaml', 'steps:\n  - runFlow: { file: a.e2e.yaml }\n')
    const p = prep('a.e2e.yaml')
    expect(p.ok).toBe(false)
    expect(p.errors.join('\n')).toMatch(/nesting too deep \(cycle via a\.e2e\.yaml\?\)/)
  })

  it('reports a bad subflow once when it is named twice with the same env, and again for another env', () => {
    put('top.e2e.yaml', 'steps:\n  - runFlow: { file: s.e2e.yaml }\n  - runFlow: { file: s.e2e.yaml }\n')
    put('s.e2e.yaml', 'steps:\n  - clearHttp: {}\n')
    expect(prep('top.e2e.yaml').errors.filter((e) => /subflow s\.e2e\.yaml/.test(e))).toHaveLength(1)
    put(
      'env.e2e.yaml',
      'steps:\n  - runFlow: { file: s.e2e.yaml, env: { a: 1 } }\n  - runFlow: { file: s.e2e.yaml, env: { a: 2 } }\n',
    )
    expect(prep('env.e2e.yaml').errors.filter((e) => /subflow s\.e2e\.yaml/.test(e))).toHaveLength(2)
  })

  it('refuses a flow outside the project', () => {
    const inner = path.join(dir, 'proj')
    fs.mkdirSync(inner)
    put('out.e2e.yaml', plain)
    const p = prepareVia(path.join('..', 'out.e2e.yaml'), { cfg: null, cwd: inner })
    expect(p.ok).toBe(false)
    expect(p.errors[0]).toMatch(/the flow must be inside the project/)
    put('proj/in.e2e.yaml', plain)
    const q = prepareVia('in.e2e.yaml', { cfg: null, cwd: inner })
    expect(q.ok).toBe(true)
    expect(q.rel).toBe('in.e2e.yaml')
  })

  it('outsideRoot knows parents and other drives (Windows paths)', () => {
    const w = path.win32
    expect(outsideRoot('C:\\proj', 'C:\\proj\\flows\\a.yaml', w)).toBe(false)
    expect(outsideRoot('C:\\proj', 'C:\\other\\a.yaml', w)).toBe(true)
    expect(outsideRoot('C:\\proj', 'D:\\proj\\a.yaml', w)).toBe(true) // relative() is absolute across drives
    expect(outsideRoot('/p/proj', '/p/proj/..cache/a.yaml')).toBe(false) // a name that starts with two dots
    expect(outsideRoot('/p/proj', '/p/a.yaml')).toBe(true)
  })

  it('refuses maps that do not resolve, with the e2e run findings text', () => {
    put('maps.e2e.yaml', 'config: { screens: [missing-one] }\nsteps:\n  - press: Down\n')
    const p = prep('maps.e2e.yaml')
    expect(p.ok).toBe(false)
    expect(p.errors[0]).toMatch(/screen maps: .*missing-one/)
  })

  it('refuses a focus step naming a screen outside its maps', () => {
    put('focus.e2e.yaml', 'config: { screens: [] }\nsteps:\n  - focus: { id: x, screen: other }\n')
    const p = prep('focus.e2e.yaml')
    expect(p.ok).toBe(false)
    expect(p.errors[0]).toMatch(/names screen "other"/)
  })
})

function fakeDevice({ info = { firmware: '12.5.0' }, failKey = null } = {}) {
  const dev = { keys: [], infoCalls: 0, shots: 0, hasPassword: true }
  dev.screenshot = async () => (dev.shots++, { buffer: Buffer.from('x'), ext: 'png' })
  dev.deviceInfo = async () => (dev.infoCalls++, info)
  dev.keypress = async (k) => {
    if (k === failKey) throw new Error('boom')
    dev.keys.push(k)
  }
  dev.keypressSeq = async (k, n = 1) => {
    for (let i = 0; i < n; i++) await dev.keypress(k)
  }
  dev.ecpGet = async () => ({
    status: 200,
    text: '<sgnodes><status>OK</status><All_Nodes><Scene name="s" bounds="{0, 0, 1920, 1080}" visible="true"/></All_Nodes></sgnodes>',
  })
  dev.activeApp = async () => ({ id: 'dev' })
  return dev
}
const plainColors = { bold: (s) => s, green: (s) => s, red: (s) => s, yellow: (s) => s, grey: (s) => s, dim: (s) => s }
const go = async (file, devOpts, extra = {}) => {
  const p = prep(file)
  expect(p.ok).toBe(true)
  const out = []
  const dev = fakeDevice(devOpts)
  const r = await runVia(p, { device: dev, write: (t) => out.push(t), c: plainColors, ...extra })
  return { r, dev, text: out.join('') }
}

describe('runVia', () => {
  it('runs the flow steps in order and prints a via header', async () => {
    put('open.e2e.yaml', plain)
    const { r, dev, text } = await go('open.e2e.yaml')
    expect(r.ok).toBe(true)
    expect(dev.keys).toEqual(['Down', 'Select'])
    expect(text).toMatch(/^open {2}open\.e2e\.yaml/m)
    expect(dev.shots).toBe(0) // screenshots are off
  })

  it('reports a failing step with its number and kind, and stops there', async () => {
    put('open.e2e.yaml', 'steps:\n  - press: Down\n  - press: Select\n  - press: Right\n')
    const { r, dev } = await go('open.e2e.yaml', { failKey: 'Select' })
    expect(r.ok).toBe(false)
    expect(r.failure.step).toBe('2 (press)')
    expect(r.failure.message).toBe('boom')
    expect(dev.keys).toEqual(['Down'])
  })

  it('reports an unmet requires as skipped before any key', async () => {
    put('req.e2e.yaml', 'requires: { firmware: ">=99.0" }\nsteps:\n  - press: Down\n')
    const { r, dev } = await go('req.e2e.yaml')
    expect(r.ok).toBe(false)
    expect(r.skipped).toMatch(/requires firmware >=99\.0/)
    expect(dev.keys).toEqual([])
  })

  it('skips (does not proceed) when a subflow requires is unmet at run time', async () => {
    put('top.e2e.yaml', 'steps:\n  - press: Down\n  - runFlow: { file: sub.e2e.yaml }\n  - press: Right\n')
    put('sub.e2e.yaml', 'requires: { firmware: ">=99.0" }\nsteps:\n  - press: Select\n')
    const { r, dev } = await go('top.e2e.yaml')
    expect(r.ok).toBe(false)
    expect(r.skipped).toMatch(/requires firmware >=99\.0/)
    expect(dev.keys).toEqual(['Down'])
  })

  it('stops before the next device call when the signal fires', async () => {
    put('open.e2e.yaml', 'steps:\n  - press: Down\n  - press: Select\n  - press: Right\n')
    const ctl = new AbortController()
    const p = prep('open.e2e.yaml')
    const dev = fakeDevice()
    const press = dev.keypress
    dev.keypress = async (k) => {
      await press(k)
      ctl.abort()
    }
    const r = await runVia(p, { device: dev, signal: ctl.signal, write: () => {}, c: plainColors })
    expect(r.ok).toBe(false)
    expect(r.aborted).toBe(true)
    expect(dev.keys).toEqual(['Down'])
  })

  it('writes no files: no screenshot directory appears', async () => {
    put('open.e2e.yaml', plain)
    const before = fs.readdirSync(dir).sort()
    await go('open.e2e.yaml')
    expect(fs.readdirSync(dir).sort()).toEqual(before)
  })
})
