import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripAnsi, parseEngineOutput, parseLcov } from '../lib/rooibos-output.js'
import * as reporter from '../lib/reporter.js'
import { parseLcov as reExported } from '../lib/coverage-report.js'

// Expected values below were recorded from the parsers before they were merged into one pass.
const OUT = [
  '\x1b[1m>>>>>> It: adds <<<<<<\x1b[0m',
  '<<<< END It: adds (PASS) <<<<',
  '>>>>>> It: raises >>>>>>',
  '<<<< END It: raises (CRASH) <<<<',
  '>>>>>> It: hangs >>>>>>',
  '[START TEST REPORT]',
  '|-Suite',
  '| |--adds : ....PASS (3ms)',
  '| |--raises : ....CRASH',
  '| |  Message: boom (runtime error &hec)',
  '| |--hangs : ....PASS',
  '| |--later : ....PASS',
  ' Total: 3',
  ' Passed: 1',
  ' Crashed: 1',
  ' Failed: 0',
  ' Ignored: 0',
  ' RESULT: Fail',
  "------ Finished 'pkg' execution [EXIT_BRIGHTSCRIPT_CRASH] ------",
].join('\r\n')

const CRASH_WHY =
  'the run crashed (EXIT_BRIGHTSCRIPT_CRASH) before this case finished; the engine stopped, so later cases never ran'

describe('parseEngineOutput', () => {
  const p = parseEngineOutput(OUT)

  it('strips escape codes from every line', () => {
    expect(p.lines.some((l) => l.includes('\x1b'))).toBe(false)
    expect(p.lines[0]).toBe('>>>>>> It: adds <<<<<<')
  })

  it('fills summary, tree, cases and crash as the separate parsers did', () => {
    expect(p.summary).toEqual({ total: 3, passed: 1, crashed: 1, failed: 0, ignored: 0 })
    expect(p.tree).toEqual([
      { name: 'adds', status: 'PASS' },
      { name: 'raises', status: 'CRASH' },
      { name: 'hangs', status: 'PASS' },
      { name: 'later', status: 'PASS' },
    ])
    expect(p.cases.map((c) => c.name)).toEqual(['hangs', 'later'])
    expect(p.cases[0].reason).toMatch(/^started but never finished/)
    expect(p.crash).toEqual({ reason: 'EXIT_BRIGHTSCRIPT_CRASH', cases: [{ name: 'hangs', reason: CRASH_WHY }] })
    expect(p.treeFailed).toEqual(['raises'])
    expect(p.messages).toEqual({ raises: 'boom' })
  })

  it('names the file, line and message the engine printed before the Finished line', () => {
    const out = [
      '>>>>>> It: is innocent >>>>>>',
      "pkg:/components/Crasher.brs(6,41-46): 'Dot' Operator attempted with invalid BrightScript Component or interface reference.",
      "------ Finished 'pkg.zip' execution [EXIT_BRIGHTSCRIPT_CRASH] ------",
    ].join('\n')
    const [c] = parseEngineOutput(out).crash.cases
    expect(c.name).toBe('is innocent')
    expect(c.reason).toContain("the engine reported pkg:/components/Crasher.brs(6,41-46): 'Dot' Operator attempted")
    expect(c.reason).toContain('an earlier case left running')
  })

  it('returns an already parsed object unchanged', () => {
    expect(parseEngineOutput(p)).toBe(p)
  })

  it('handles empty input', () => {
    const e = parseEngineOutput('')
    expect(e.summary).toBeNull()
    expect(e.crash).toBeNull()
    expect(e.tree).toEqual([])
  })
})

describe('reporter functions accept a string or the parsed object', () => {
  const p = parseEngineOutput(OUT)
  for (const name of ['parseSummary', 'treeFailures', 'treeCases', 'droppedCases', 'engineCrash', 'failureMessages']) {
    it(name, () => {
      expect(reporter[name](p)).toEqual(reporter[name](OUT))
    })
  }
  it('laneFailures', () => {
    expect(reporter.laneFailures(p, 1)).toEqual(reporter.laneFailures(OUT, 1))
    expect(reporter.laneFailures(OUT, 1).failed).toBe(3)
  })
})

describe('single ANSI matcher', () => {
  it('stripAnsi removes SGR codes', () => {
    expect(stripAnsi('\x1b[31mred\x1b[0m')).toBe('red')
  })

  it('reporter and coverage-report carry no escape-matching regex of their own', () => {
    const lib = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib')
    for (const f of ['reporter.js', 'coverage-report.js']) {
      expect(fs.readFileSync(path.join(lib, f), 'utf8')).not.toContain('replace(/\\x1b')
    }
  })
})

describe('parseLcov', () => {
  it('extracts per-file totals and uncovered lines', () => {
    const text = 'TN:\nSF:a.brs\nDA:1,1\nDA:2,0\nDA:3,0\nend_of_record\nSF:b.brs\nDA:1,4\nend_of_record\n'
    expect(parseLcov(text)).toEqual([
      { file: 'a.brs', total: 3, covered: 1, uncovered: [2, 3] },
      { file: 'b.brs', total: 1, covered: 1, uncovered: [] },
    ])
    expect(reExported(text)).toEqual(parseLcov(text))
  })
})
