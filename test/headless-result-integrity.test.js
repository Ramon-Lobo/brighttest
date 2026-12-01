import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { parseDriverOutput, writeJunit, rootedRunArgs } = require('../lib/headless.js')
const { report } = require('../lib/coverage-headless.js')

function quiet(fn) {
  const w = process.stdout.write.bind(process.stdout)
  const we = process.stderr.write.bind(process.stderr)
  const lw = console.log
  let err = ''
  process.stdout.write = () => true
  process.stderr.write = (s) => {
    err += s
    return true
  }
  console.log = () => {}
  try {
    return { value: fn(), err }
  } finally {
    process.stdout.write = w
    process.stderr.write = we
    console.log = lw
  }
}

describe('scene lane verdict', () => {
  it('fails a stream of passing cases that has no summary and no shutdown marker', () => {
    const state = {
      cases: [
        { name: 'a', suite: 's' },
        { name: 'b', suite: 's' },
      ],
      passed: 2,
      failed: 0,
    }
    const r = quiet(() =>
      report({
        out: 'some output\n',
        cfg: {},
        opts: {},
        killReason: null,
        coverage: false,
        state,
        color: false,
        exit: null,
      }),
    )
    expect(r.value).toBe(1)
    expect(r.err).toMatch(/no result/)
    expect(r.err).toMatch(/2 streamed case/)
  })

  it('passes when the shutdown marker is present', () => {
    const state = { cases: [{ name: 'a', suite: 's' }], passed: 1, failed: 0 }
    const r = quiet(() =>
      report({
        out: '[Rooibos Shutdown]\n',
        cfg: {},
        opts: {},
        killReason: null,
        coverage: false,
        state,
        color: false,
        exit: { code: 0, signal: null },
      }),
    )
    expect(r.value).toBe(0)
  })
})

describe('SceneGraph-off result line', () => {
  it('ignores a result line without the nonce (a spec printing its own)', () => {
    const out = 'PASS a\n__RESULT__ suite=rooibos passed=1 failed=0 skipped=0\n'
    expect(parseDriverOutput(out, 'abc123').sawResult).toBe(false)
    expect(parseDriverOutput(out, 'abc123').failed).toBe(0)
  })

  it('ignores a result line carrying the wrong nonce', () => {
    const out = '__RESULT__ nonce=zzz suite=rooibos passed=9 failed=0 skipped=0\n'
    expect(parseDriverOutput(out, 'abc123').sawResult).toBe(false)
  })

  it('accepts the line with the right nonce', () => {
    const out = '__RESULT__ nonce=abc123 suite=rooibos passed=3 failed=1 skipped=0\n'
    const r = parseDriverOutput(out, 'abc123')
    expect(r.sawResult).toBe(true)
    expect([r.passed, r.failed]).toEqual([3, 1])
  })

  it('stages the nonce file and the driver wires it into the result line', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-nonce-'))
    try {
      const args = rootedRunArgs(root, [], 'abc123')
      expect(args).toContain('__bt_nonce.brs')
      expect(fs.readFileSync(path.join(root, '__bt_nonce.brs'), 'utf8')).toMatch(/return "abc123"/)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
    const driver = fs.readFileSync(path.join(__dirname, '..', 'brs', 'headless_runner.brs'), 'utf8')
    expect(driver).toMatch(/"__RESULT__ nonce=" \+ RBSH_Nonce\(\)/)
  })
})

describe('SceneGraph-off JUnit on abort', () => {
  it('overwrites an old file with a failing report', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-junit-'))
    const f = path.join(dir, 'r.xml')
    try {
      fs.writeFileSync(f, '<testsuites><testsuite tests="1" failures="0"/></testsuites>')
      quiet(() => writeJunit({ junit: f }, [], 1, 'headless run timed out'))
      const xml = fs.readFileSync(f, 'utf8')
      expect(xml).toMatch(/failures="1"/)
      expect(xml).toMatch(/timed out/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('driver crash isolation (static)', () => {
  const driver = fs.readFileSync(path.join(__dirname, '..', 'brs', 'headless_runner.brs'), 'utf8')
  it('wraps the test call and the hooks in try/catch and honours suite and group flags', () => {
    expect(driver).toMatch(/try\s+RBSH_Invoke\(suite, tc\)\s+catch e/)
    expect(driver).toMatch(/function RBSH_CallIfPresent[\s\S]*try[\s\S]*catch e/)
    expect(driver).toMatch(/suite\.isIgnored = true/)
    expect(driver).toMatch(/group\.isIgnored = true/)
    expect(driver).toMatch(/anySolo/)
  })
})
