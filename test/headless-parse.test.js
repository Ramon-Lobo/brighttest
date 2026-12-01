import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { parseDriverOutput } = require('../lib/headless.js')

const FULL = [
  'PASS Suite a works',
  '\x1b[32mFAIL\x1b[0m Suite b breaks -- expected 1 got 2',
  'SKIP Suite c node',
  '__RESULT__ done passed=1 failed=1 skipped=1',
].join('\n')

describe('parseDriverOutput', () => {
  it('parses a full run with ordered entries and the result tally', () => {
    const r = parseDriverOutput(FULL)
    expect(r.sawResult).toBe(true)
    expect([r.passed, r.failed, r.skipped]).toEqual([1, 1, 1])
    expect(r.cases).toEqual([
      { name: 'Suite a works', ok: true },
      { name: 'Suite b breaks', ok: false, msg: 'expected 1 got 2' },
    ])
    expect(r.entries.map((e) => e.kind)).toEqual(['pass', 'fail', 'skip'])
  })
  it('returns an empty incomplete structure for empty output', () => {
    for (const v of ['', undefined, null]) {
      expect(parseDriverOutput(v)).toEqual({
        entries: [],
        cases: [],
        passed: 0,
        failed: 0,
        skipped: 0,
        sawResult: false,
      })
    }
  })
  it('keeps what it saw when the output is cut off mid-run', () => {
    const r = parseDriverOutput('PASS Suite a works\nPASS Suite a also\nFAIL Suite b br')
    expect(r.sawResult).toBe(false)
    expect(r.cases.map((c) => c.name)).toEqual(['Suite a works', 'Suite a also'])
    expect(r.passed).toBe(0)
  })
  it('reads a colourised result line and CRLF endings', () => {
    const r = parseDriverOutput('PASS x\r\n__RESULT__ done passed=\x1b[33m2\x1b[0m failed=0\r\n')
    expect(r.sawResult).toBe(true)
    expect(r.passed).toBe(2)
  })
})
