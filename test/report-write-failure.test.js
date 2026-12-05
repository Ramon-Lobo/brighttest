import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// An unwritable --junit / --lcov path is a typed stderr line and exit 1 on every lane, never a throw.
const require = createRequire(import.meta.url)
const { finishDevice } = require('../lib/device.js')
const { makeReporter } = require('../lib/reporter.js')
const { writeJunit, suiteExit } = require('../lib/headless.js')

const PASS_OUT = [
  '> SUITE: S >>>>',
  '>>>>>> It: ok >>>>>>',
  '<<<< END It: ok (PASS) <<<<',
  '[START TEST REPORT]',
  'Total  = 1',
  '[Rooibos Result]: PASS',
  'TN:',
  'SF:source/a.brs',
  'DA:1,1',
  'LF:1',
  'LH:1',
  'end_of_record',
  '',
].join('\n')

let dir
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))
function blocked() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-write-fail-'))
  const file = path.join(dir, 'plain-file')
  fs.writeFileSync(file, 'not a folder')
  return path.join(file, 'out')
}
function quiet(fn) {
  const w = process.stdout.write.bind(process.stdout)
  const we = process.stderr.write.bind(process.stderr)
  const lw = console.log
  const le = console.error
  let err = ''
  process.stdout.write = () => true
  process.stderr.write = (s) => ((err += s), true)
  console.log = () => {}
  console.error = (s) => (err += s + '\n')
  try {
    return { value: fn(), err }
  } finally {
    process.stdout.write = w
    process.stderr.write = we
    console.log = lw
    console.error = le
  }
}
function device(extra) {
  const cfg = { rootDir: '/proj' }
  const rep = makeReporter(cfg, false)
  return () => {
    rep.onLine && PASS_OUT.split('\n').forEach((l) => rep.onLine(l))
    return finishDevice({ cfg, opts: extra, out: PASS_OUT, state: rep.state, color: false, coverageDir: null })
  }
}

describe('device lane unwritable report paths', () => {
  it('a passing run with an unwritable --junit exits 1 with a typed line', () => {
    const target = blocked()
    const { value, err } = quiet(device({ junit: target }))
    expect(value).toBe(1)
    expect(err).toContain(`[brighttest device] could not write --junit ${target}: `)
  })
  it('a passing run with an unwritable --lcov exits 1 with a typed line', () => {
    const target = blocked()
    const { value, err } = quiet(device({ lcov: target }))
    expect(value).toBe(1)
    expect(err).toContain(`[brighttest device] could not write --lcov ${target}: `)
  })
})

describe('device lane writable report paths (control)', () => {
  it('a passing run with writable --junit and --lcov exits 0', () => {
    blocked()
    const { value } = quiet(device({ junit: path.join(dir, 'j', 'r.xml'), lcov: path.join(dir, 'l', 'lcov.info') }))
    expect(value).toBe(0)
  })
  it('an unwritable --lcov does not trigger the no-coverage message', () => {
    const target = blocked()
    const { err } = quiet(device({ lcov: target }))
    expect(err).not.toContain('requested but no coverage')
  })
})

describe('headless lane exit code', () => {
  it('suiteExit is 1 for a failed test or an unwritten junit file, else 0', () => {
    expect(suiteExit(0, true)).toBe(0)
    expect(suiteExit(1, true)).toBe(1)
    expect(suiteExit(0, false)).toBe(1)
  })
})

describe('headless lane unwritable --junit', () => {
  it('writeJunit returns false and prints a typed line instead of throwing', () => {
    const target = blocked()
    const { value, err } = quiet(() => writeJunit({ junit: target }, [], 0))
    expect(value).toBe(false)
    expect(err).toContain(`[brighttest headless] could not write --junit ${target}: `)
  })
  it('writeJunit returns true on success and when --junit is unset', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-write-ok-'))
    expect(quiet(() => writeJunit({ junit: path.join(dir, 'a', 'r.xml') }, [], 0)).value).toBe(true)
    expect(quiet(() => writeJunit({}, [], 0)).value).toBe(true)
  })
})
