import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const device = require('../lib/device.js')
const { abortTail, abortHeadline, saveConsole } = require('../lib/device-abort.js')
const { loadConfig } = require('../lib/config.js')

// A crash console as the device prints it: the runtime-error line, the backtrace, then every local variable.
function crashConsole(locals) {
  const lines = ['> SUITE: A later suite >>>>', 'some earlier output']
  lines.push('Interface not a member of BrightScript Component (runtime error &hf3) in pkg:/components/Crasher.brs(78)')
  lines.push('Backtrace: ')
  lines.push('#0  Function ontrigger() As Void')
  lines.push('   file/line: pkg:/components/Crasher.brs(78)')
  lines.push('Local Variables:')
  for (let i = 0; i < locals; i++) lines.push(`local${String(i).padStart(2, '0')}          Integer val:${i} (&h${i})`)
  lines.push('Threads:', 'ID    Location                                Source Code')
  lines.push(' 0    pkg:/source/rooibos/TestRunner.brs(224)                event = wait(0, port)')
  lines.push('Brightscript Debugger> ')
  return lines.join('\n')
}

describe('abortTail', () => {
  it('keeps the runtime error and the whole backtrace when 30 locals push them out of the last 25 lines', () => {
    const out = crashConsole(30)
    expect(out.split('\n').slice(-25).join('\n')).not.toContain('Function ontrigger()')
    const tail = abortTail(out)
    expect(tail).toContain('Function ontrigger()')
    expect(tail).toContain('pkg:/components/Crasher.brs(78)')
    expect(tail).toContain('(runtime error &hf3)')
    expect(tail).toContain('Backtrace:')
    expect(tail).toContain('Brightscript Debugger>')
    expect(tail).not.toContain('local05')
  })

  // The device can print other console lines between `Backtrace:` and the first frame.
  const interleaved = (between, afterFrame = []) =>
    [
      '> SUITE: A later suite >>>>',
      'Interface not a member of BrightScript Component (runtime error &hf3) in pkg:/components/Crasher.brs(78)',
      'Backtrace:',
      ...between,
      '#0  Function ontrigger() As Void',
      ...afterFrame,
      '   file/line: pkg:/components/Crasher.brs(78)',
      '#1  Function runit() As Void',
      '   file/line: pkg:/components/Crasher.brs(90)',
      'Local Variables:',
      ...Array.from({ length: 30 }, (_, i) => `local${i}          Integer val:${i} (&h${i})`),
      'Threads:',
      'Brightscript Debugger> ',
    ].join('\n')
  const foreign = [
    '',
    'Runtime Error: &hf3 - Interface not a member of BrightScript Component',
    '[09:43:29.449][LOG  ] [dap][tadapter] Beginning app exit',
  ]

  it('prints every frame when other console lines sit between Backtrace: and frame #0', () => {
    const tail = abortTail(interleaved(foreign)).split('\n')
    expect(tail).toContain('#0  Function ontrigger() As Void')
    expect(tail).toContain('   file/line: pkg:/components/Crasher.brs(78)')
    expect(tail).toContain('#1  Function runit() As Void')
    expect(tail).toContain('   file/line: pkg:/components/Crasher.brs(90)')
    // in order, none duplicated or lost
    for (const l of foreign.filter(Boolean)) expect(tail.filter((x) => x === l)).toHaveLength(1)
    expect(tail.indexOf('Backtrace:')).toBeLessThan(
      tail.indexOf('[09:43:29.449][LOG  ] [dap][tadapter] Beginning app exit'),
    )
    expect(tail.indexOf('[09:43:29.449][LOG  ] [dap][tadapter] Beginning app exit')).toBeLessThan(
      tail.indexOf('#0  Function ontrigger() As Void'),
    )
    expect(tail).not.toContain('local05')
  })

  it('prints the file/line line of a frame when a foreign line sits between them', () => {
    const tail = abortTail(interleaved([], ['[09:43:29.449][LOG  ] [dap] x'])).split('\n')
    expect(tail).toContain('   file/line: pkg:/components/Crasher.brs(78)')
    expect(tail).toContain('#1  Function runit() As Void')
  })

  it('stops a backtrace with no frame within 20 foreign lines', () => {
    const noise = Array.from({ length: 25 }, (_, i) => `noise ${i}`)
    const tail = abortTail(interleaved(noise))
    expect(tail).not.toContain('Function ontrigger()')
  })

  it('keeps the plain 25-line tail when there is no backtrace', () => {
    const out = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n')
    const tail = abortTail(out).split('\n')
    expect(tail).toHaveLength(25)
    expect(tail[0]).toBe('line 15')
  })
})

describe('abortHeadline', () => {
  it('says the suite was running, and names the error location', () => {
    expect(abortHeadline(crashConsole(3), 'A later suite')).toBe(
      'run aborted by runtime error while A later suite was running (error at pkg:/components/Crasher.brs(78))',
    )
  })
  it('says the suite is unknown when no header was seen', () => {
    expect(abortHeadline('Brightscript Debugger> ', null)).toMatch(/while an unknown suite .* was running$/)
  })
})

describe('saveConsole', () => {
  let dir
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-abort-'))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))
  it('writes the whole text under <stagingDir>/device and redacts the password', () => {
    const out = crashConsole(30) + '\nleaked s3cret value'
    const file = saveConsole({ stagingDir: path.join(dir, '.brighttest') }, out, { password: 's3cret' })
    expect(path.dirname(file)).toBe(path.join(dir, '.brighttest', 'device'))
    const saved = fs.readFileSync(file, 'utf8')
    expect(saved).toContain('local29')
    expect(saved).toContain('Function ontrigger()')
    expect(saved).not.toContain('s3cret')
    expect(saved).toContain('leaked [redacted] value')
  })
  it('reports on stderr and returns null when the folder cannot be created', () => {
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    fs.writeFileSync(path.join(dir, 'blocker'), 'x')
    expect(saveConsole({ stagingDir: path.join(dir, 'blocker') }, 'x')).toBeNull()
    expect(spy.mock.calls.join('')).toMatch(/could not save the console/)
    spy.mockRestore()
  })
})

describe('device lane abort', () => {
  let dir
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-abort-lane-'))
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  it('prints the backtrace, saves the full console and prints its path', async () => {
    const cfg = loadConfig(dir, null)
    const out = crashConsole(30)
    const spawn = () => {
      const c = new EventEmitter()
      c.stdout = new EventEmitter()
      c.stderr = new EventEmitter()
      c.kill = () => {}
      setTimeout(() => {
        c.stdout.emit('data', Buffer.from(out))
        c.emit('close', 0)
      }, 5)
      return c
    }
    const deps = {
      engineFor: () => ({ kind: 'rooibos', version: '5.16.4', stamp: null }),
      acquireForLane: async () => ({ lease: { addChild: () => {}, release: () => {} } }),
      homeBeforeDeploy: async () => null,
      spawn,
    }
    expect(await device.run(cfg, { host: '127.0.0.1', password: 'pw' }, deps)).toBe(1)
    const errs = process.stderr.write.mock.calls.join('')
    expect(errs).toMatch(/run aborted by runtime error while A later suite was running/)
    expect(errs).toContain('Function ontrigger()')
    const m = /full console saved to (\S+)/.exec(errs)
    expect(m).not.toBeNull()
    expect(fs.readFileSync(m[1], 'utf8')).toContain('local29')
  })
})
