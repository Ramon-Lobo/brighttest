import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { parseArgs, median, renderTable, writeOutputs, DEFAULTS } = require('../scripts/bench.js')

const fixture = {
  meta: { version: '1.2.3', node: 'v22.0.0', platform: 'linux-x64', cpus: 4 },
  metrics: [
    { section: 'lane', name: 'app default lane', value: 1200, unit: 'ms', note: 'median of 3' },
    { section: 'proxy', name: 'heap after soak', value: 40.5, unit: 'MB' },
  ],
  skipped: [{ section: 'device', reason: 'needs a device' }],
}

describe('bench script', () => {
  it('renders one table row per metric and per skipped section', () => {
    const md = renderTable(fixture)
    expect(md).toContain('| lane | app default lane | 1200 | ms | median of 3 |')
    expect(md).toContain('| proxy | heap after soak | 40.5 | MB |  |')
    expect(md).toContain('| device | skipped | - | - | needs a device |')
    expect(md.split('\n').filter((l) => l.startsWith('|')).length).toBe(2 + 2 + 1)
  })

  it('writes json that round-trips and a markdown file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-bench-test-'))
    try {
      const p = writeOutputs(path.join(dir, 'nested'), fixture)
      expect(JSON.parse(fs.readFileSync(p.jsonPath, 'utf8'))).toEqual(fixture)
      expect(fs.readFileSync(p.mdPath, 'utf8')).toBe(renderTable(fixture))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('computes medians and parses flags', () => {
    expect(median([3, 1, 2])).toBe(2)
    expect(median([4, 1, 2, 3])).toBe(2.5)
    expect(median([])).toBeNull()
    expect(parseArgs([])).toMatchObject({ runs: DEFAULTS.runs, only: DEFAULTS.only })
    expect(parseArgs(['--only', 'proxy,e2e', '--runs', '2'])).toMatchObject({ only: ['proxy', 'e2e'], runs: 2 })
    expect(() => parseArgs(['--only', 'nope'])).toThrow(/unknown section/)
    expect(() => parseArgs(['--runs', '0'])).toThrow(/positive integer/)
    expect(() => parseArgs(['--bogus'])).toThrow(/unknown flag/)
  })
})
