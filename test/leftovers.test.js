import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { parseEngineOutput } from '../lib/rooibos-output.js'
import { buildRooibosJunit, printLeftovers, leftoverSummary } from '../lib/reporter.js'

const require = createRequire(import.meta.url)

// What the patched Rooibos prints after a suite (framework/src/source/rooibos/Leftovers.bs).
const OUT = [
  'Running Suite 1 of 2: Alpha',
  'LEFTOVERS timers=2 animations=1 tasks=0 stopped=false suite=Alpha suite = a=b',
  'LEFTOVER timer Timer#heartbeat started in: group > first test',
  'LEFTOVER timer Timer started in: group > first test',
  'LEFTOVER animation Animation started in: (setup, beforeEach or outside a test)',
  'some other line',
  'LEFTOVERS timers=0 animations=0 tasks=1 stopped=true suite=Beta',
  'LEFTOVER task LoopTask started in: group > second test',
  '[Rooibos Result]: PASS',
].join('\n')

describe('parseEngineOutput: leftovers', () => {
  it('keeps items when Task-thread lines land between the summary and its LEFTOVER lines', () => {
    const { leftovers } = parseEngineOutput(
      [
        'LEFTOVERS timers=2 animations=0 tasks=0 stopped=false suite=Alpha',
        'LEFTOVER timer Timer#a started in: g > one',
        '[task] unrelated output',
        'LEFTOVER timer Timer#b started in: g > two',
        'x1',
        'x2',
        'x3',
        'x4',
        'x5',
        'x6',
        'LEFTOVER timer Timer#c started in: g > three',
      ].join('\n'),
    )
    expect(leftovers[0].items.map((i) => i.id)).toEqual(['a', 'b']) // a long gap still ends the report
  })

  it('reads one entry per suite, with its items and a suite name that holds spaces and =', () => {
    const { leftovers } = parseEngineOutput(OUT)
    expect(leftovers).toEqual([
      {
        suite: 'Alpha suite = a=b',
        timers: 2,
        animations: 1,
        tasks: 0,
        stopped: false,
        items: [
          { kind: 'timer', type: 'Timer', id: 'heartbeat', label: 'group > first test' },
          { kind: 'timer', type: 'Timer', id: '', label: 'group > first test' },
          { kind: 'animation', type: 'Animation', id: '', label: '(setup, beforeEach or outside a test)' },
        ],
      },
      {
        suite: 'Beta',
        timers: 0,
        animations: 0,
        tasks: 1,
        stopped: true,
        items: [{ kind: 'task', type: 'LoopTask', id: '', label: 'group > second test' }],
      },
    ])
  })

  it('reads the optional ` at <file>:<line>` suffix, with or without it, and keeps it out of the label', () => {
    const { leftovers } = parseEngineOutput(
      [
        'LEFTOVERS timers=3 animations=0 tasks=0 stopped=false suite=S',
        'LEFTOVER timer Timer#hb started in: group > a test at pkg:/source/tests/S.spec.brs:12',
        'LEFTOVER timer Timer started in: (setup, beforeEach or outside a test) at pkg:/components/W.brs:7',
        'LEFTOVER timer Timer started in: group > no location',
      ].join('\n'),
    )
    expect(leftovers[0].items).toEqual([
      {
        kind: 'timer',
        type: 'Timer',
        id: 'hb',
        label: 'group > a test',
        file: 'pkg:/source/tests/S.spec.brs',
        line: 12,
      },
      {
        kind: 'timer',
        type: 'Timer',
        id: '',
        label: '(setup, beforeEach or outside a test)',
        file: 'pkg:/components/W.brs',
        line: 7,
      },
      { kind: 'timer', type: 'Timer', id: '', label: 'group > no location' },
    ])
  })

  it('is empty on output from an engine that does not report leftovers', () => {
    expect(parseEngineOutput('Total: 1\n Passed: 1\n[Rooibos Result]: PASS').leftovers).toEqual([])
  })

  it('does not attach a LEFTOVER line far after the summary to an earlier suite', () => {
    const { leftovers } = parseEngineOutput(
      'LEFTOVERS timers=1 animations=0 tasks=0 stopped=false suite=A\n1\n2\n3\n4\n5\n6\nLEFTOVER timer Timer started in: x',
    )
    expect(leftovers[0].items).toEqual([])
  })
})

describe('printLeftovers', () => {
  let written
  beforeEach(() => {
    written = []
    vi.spyOn(process.stdout, 'write').mockImplementation((s) => {
      written.push(String(s))
      return true
    })
  })
  afterEach(() => vi.restoreAllMocks())

  it('prints a section grouped by the test that started each item, and the way out', () => {
    printLeftovers(OUT, false)
    const text = written.join('')
    expect(text).toContain('Leftovers (2 suites)')
    expect(text).toContain('2 Timers, 1 Animation still running after Alpha suite = a=b')
    expect(text).toContain('started in group > first test: Timer#heartbeat, Timer')
    expect(text).toContain('1 Task left running and stopped after Beta')
    expect(text).toContain('--leftovers stop')
  })

  describe('with locations', () => {
    const LOC = [
      'LEFTOVERS timers=3 animations=1 tasks=0 stopped=false suite=Alpha',
      'LEFTOVER timer Timer#hb started in: group > first test at pkg:/source/tests/A.spec.brs:30',
      'LEFTOVER timer Timer started in: group > second test at pkg:/source/tests/A.spec.brs:41',
      'LEFTOVER timer Timer started in: group > second test at pkg:/source/tests/A.spec.brs:41',
      'LEFTOVER animation Animation started in: group > second test at pkg:/source/tests/A.spec.brs:50',
    ].join('\n')

    it('shows the staged location as printed when nothing maps it', () => {
      printLeftovers(LOC, false)
      const text = written.join('')
      expect(text).toContain('started in group > first test: Timer#hb at pkg:/source/tests/A.spec.brs:30')
    })

    it('shows the mapped .bs location and collapses identical entries of one test', () => {
      const locate = (file, line) => ({ file: file.replace('pkg:/', '').replace(/\.brs$/, '.bs'), line: line - 10 })
      printLeftovers(LOC, false, locate)
      const text = written.join('')
      expect(text).toContain('started in group > first test: Timer#hb at source/tests/A.spec.bs:20')
      expect(text).toContain(
        'started in group > second test: Timer at source/tests/A.spec.bs:31 x2, Animation at source/tests/A.spec.bs:40',
      )
    })

    it('prints the old shape for items without a location', () => {
      printLeftovers(OUT, false, () => ({ file: 'never', line: 1 }))
      expect(written.join('')).toContain('started in group > first test: Timer#heartbeat, Timer\n')
    })
  })

  describe('with the label the node was created under', () => {
    const CREATED = [
      'LEFTOVERS timers=2 animations=1 tasks=0 stopped=false suite=Builder',
      'LEFTOVER timer Timer started in: unrelated > sets a field created in: build > builds a widget at pkg:/components/Widget.brs:8',
      'LEFTOVER timer Timer started in: build > builds a widget created in: build > builds a widget',
      'LEFTOVER animation Animation#tipFraction started in: build > builds a widget created in: animator > starts it at pkg:/source/rooibos/TestRunner.brs:224',
    ].join('\n')

    it('parses the created label, with and without a location', () => {
      const { leftovers } = parseEngineOutput(CREATED)
      expect(leftovers[0].items.map((i) => [i.createdLabel, i.file, i.line])).toEqual([
        ['build > builds a widget', 'pkg:/components/Widget.brs', 8],
        ['build > builds a widget', undefined, undefined],
        ['animator > starts it', 'pkg:/source/rooibos/TestRunner.brs', 224],
      ])
      expect(leftovers[0].items[0].label).toBe('unrelated > sets a field')
    })

    it('says where it was created and which test was running when it started, only when they differ', () => {
      printLeftovers(CREATED, false)
      const text = written.join('')
      expect(text).toContain(
        'created in build > builds a widget, started while unrelated > sets a field was running: Timer at pkg:/components/Widget.brs:8',
      )
      expect(text).toContain('started in build > builds a widget: Timer\n')
      expect(text).toContain(
        'created in animator > starts it, started while build > builds a widget was running: Animation#tipFraction\n',
      )
    })

    it('never prints a location inside the Rooibos runner', () => {
      printLeftovers(CREATED, false)
      expect(written.join('')).not.toContain('rooibos')
      expect(written.join('')).not.toContain('TestRunner')
    })

    it('leaves the output as before when the engine sends no created label', () => {
      printLeftovers(OUT, false)
      expect(written.join('')).not.toContain('created in')
      expect(written.join('')).toContain('started in group > first test: Timer#heartbeat, Timer')
    })

    it('puts the created label in the JUnit system-out when it differs, and drops a runner location', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-leftovers-created-'))
      try {
        const file = path.join(dir, 'r.xml')
        buildRooibosJunit({
          junit: file,
          cases: [{ suite: 'S', name: 't', ok: true }],
          out: CREATED + '\nTotal: 1\n Passed: 1\n',
          failed: 0,
          crash: null,
          sawResult: true,
          lane: 'headless',
        })
        const xml = fs.readFileSync(file, 'utf8')
        expect(xml).toContain(
          'started in: unrelated &gt; sets a field created in: build &gt; builds a widget at pkg:/components/Widget.brs:8',
        )
        expect(xml).not.toContain('TestRunner')
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  it('prints nothing when there are no leftovers', () => {
    printLeftovers('Total: 1', false)
    expect(written.join('')).toBe('')
  })

  it('does not suggest stopping when every suite already stopped them', () => {
    printLeftovers(
      'LEFTOVERS timers=1 animations=0 tasks=0 stopped=true suite=A\nLEFTOVER timer Timer started in: t',
      false,
    )
    expect(written.join('')).not.toContain('--leftovers stop')
  })

  it('summarises singular and plural', () => {
    expect(leftoverSummary({ suite: 'S', timers: 1, animations: 0, tasks: 3, stopped: false })).toBe(
      '1 Timer, 3 Tasks still running after S',
    )
  })
})

describe('JUnit carries the leftovers', () => {
  let dir
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-leftovers-'))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  const junit = (out) => {
    const file = path.join(dir, 'r.xml')
    buildRooibosJunit({
      junit: file,
      cases: [{ suite: 'S', name: 't', ok: true }],
      out,
      failed: 0,
      crash: null,
      sawResult: true,
      lane: 'headless',
    })
    return fs.readFileSync(file, 'utf8')
  }

  it('adds a property with the total and a system-out block, and leaves the verdict alone', () => {
    const xml = junit(OUT + '\nTotal: 1\n Passed: 1\n')
    expect(xml).toContain('<property name="brighttest.leftovers" value="4"/>')
    expect(xml).toContain('<system-out>')
    expect(xml).toContain('timer Timer started in: group &gt; first test')
    expect(xml).toContain('failures="0"')
  })

  it('adds the mapped location of each item to the system-out block, when there is one', () => {
    const file = path.join(dir, 'loc.xml')
    buildRooibosJunit({
      junit: file,
      cases: [{ suite: 'S', name: 't', ok: true }],
      out:
        'LEFTOVERS timers=1 animations=0 tasks=1 stopped=false suite=S\n' +
        'LEFTOVER timer Timer started in: g > t at pkg:/source/tests/S.spec.brs:12\n' +
        'LEFTOVER task LoopTask started in: g > u\nTotal: 1\n Passed: 1\n',
      failed: 0,
      crash: null,
      sawResult: true,
      lane: 'headless',
      locate: (f, l) => ({ file: 'source/tests/S.spec.bs', line: l + 3 }),
    })
    const xml = fs.readFileSync(file, 'utf8')
    expect(xml).toContain('timer Timer started in: g &gt; t at source/tests/S.spec.bs:15')
    expect(xml).toContain('task LoopTask started in: g &gt; u</system-out>')
  })

  it('is unchanged without leftovers', () => {
    const xml = junit('Total: 1\n Passed: 1\n')
    expect(xml).not.toContain('brighttest.leftovers')
    expect(xml).not.toContain('<system-out>')
  })
})

describe('leftovers in the generated rooibos config', () => {
  const engines = require('../lib/engines.js')
  const { writeBsConfig } = require('../lib/config.js')
  let tmp, warn
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-leftovers-cfg-'))
    fs.writeFileSync(path.join(tmp, 'manifest'), 'title=x\n')
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(tmp, { recursive: true, force: true })
  })
  const withCaps = (caps) =>
    vi.spyOn(engines, 'engineFor').mockReturnValue({ kind: 'rooibos', version: '5.17.0-bt.9', caps, stamp: null })
  const build = (leftovers, lane = 'headless-scene') => {
    const cfg = {
      rootDir: tmp,
      sourceGlobs: ['manifest'],
      testsFilePattern: '**/*.spec.bs',
      stagingDir: path.join(tmp, '.brighttest'),
      ...(leftovers === undefined ? {} : { leftovers }),
    }
    return JSON.parse(fs.readFileSync(writeBsConfig(cfg, lane).bsconfigPath, 'utf8')).rooibos
  }

  it('writes the mode for an engine that has ROO-LEFTOVERS', () => {
    withCaps(['ROO-LEFTOVERS'])
    for (const mode of ['off', 'warn', 'stop']) expect(build(mode).leftovers).toBe(mode)
    expect(warn).not.toHaveBeenCalled()
  })

  it('writes nothing when unset (the patched runner defaults to warn itself)', () => {
    withCaps(['ROO-LEFTOVERS'])
    expect('leftovers' in build(undefined)).toBe(false)
  })

  it('warns and omits it for an engine without the patch', () => {
    withCaps([])
    expect('leftovers' in build('stop')).toBe(false)
    expect(warn.mock.calls.some((c) => /ROO-LEFTOVERS/.test(c[0]))).toBe(true)
  })

  it('warns and omits it for an invalid value', () => {
    withCaps(['ROO-LEFTOVERS'])
    expect('leftovers' in build('always')).toBe(false)
    expect(warn.mock.calls.some((c) => /must be "off", "warn" or "stop"/.test(c[0]))).toBe(true)
  })

  it('is not sent to the device lane', () => {
    withCaps(['ROO-LEFTOVERS'])
    expect('leftovers' in build('stop', 'device')).toBe(false)
  })
})

describe('source maps for leftover locations', () => {
  const engines = require('../lib/engines.js')
  const { writeBsConfig } = require('../lib/config.js')
  let tmp
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-leftovers-map-'))
    fs.writeFileSync(path.join(tmp, 'manifest'), 'title=x\n')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(tmp, { recursive: true, force: true })
  })
  const caps = (brs, roo) =>
    vi.spyOn(engines, 'engineFor').mockImplementation((kind) => ({
      kind,
      version: '1.0.0-bt.9',
      caps: kind === 'brsNode' ? brs : roo,
      stamp: null,
    }))
  const bsconfig = (leftovers, lane = 'headless-scene') =>
    JSON.parse(
      fs.readFileSync(
        writeBsConfig(
          {
            rootDir: tmp,
            sourceGlobs: ['manifest'],
            testsFilePattern: '**/*.spec.bs',
            stagingDir: path.join(tmp, '.brighttest'),
            ...(leftovers === undefined ? {} : { leftovers }),
          },
          lane,
        ).bsconfigPath,
        'utf8',
      ),
    )

  it('are written when both engines can say where a leftover started', () => {
    caps(['BRS-13', 'BRS-31'], ['ROO-LEFTOVERS', 'ROO-LEFTOVERS-LOC'])
    expect(bsconfig().sourceMap).toBe(true)
    expect(bsconfig('stop').sourceMap).toBe(true)
  })

  it('are not written for an engine pair without the location patches, with the check off, or on the device lane', () => {
    caps(['BRS-13'], ['ROO-LEFTOVERS', 'ROO-LEFTOVERS-LOC'])
    expect('sourceMap' in bsconfig()).toBe(false)
    caps(['BRS-13', 'BRS-31'], ['ROO-LEFTOVERS'])
    expect('sourceMap' in bsconfig()).toBe(false)
    caps(['BRS-13', 'BRS-31'], ['ROO-LEFTOVERS', 'ROO-LEFTOVERS-LOC'])
    expect('sourceMap' in bsconfig('off')).toBe(false)
    expect('sourceMap' in bsconfig(undefined, 'device')).toBe(false)
  })

  it('are not written, and nothing throws, when no engine resolves', () => {
    vi.spyOn(engines, 'engineFor').mockImplementation(() => {
      throw new Error('no engine')
    })
    expect('sourceMap' in bsconfig()).toBe(false)
  })
})

describe('--leftovers flag', () => {
  const { parseArgs } = require('../bin/cli.js')
  it('parses both spellings', () => {
    expect(parseArgs(['--leftovers', 'stop']).leftovers).toBe('stop')
    expect(parseArgs(['--leftovers=off']).leftovers).toBe('off')
    expect(parseArgs([]).leftovers).toBeUndefined()
  })
  it('passes the main-lane argv validation', () => {
    const { validateMainArgs } = require('../lib/cli-args.js')
    expect(validateMainArgs(['--leftovers', 'stop'])).toEqual([])
    expect(validateMainArgs(['--leftovers=off'])).toEqual([])
  })
})
