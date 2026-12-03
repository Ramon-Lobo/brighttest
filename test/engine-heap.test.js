import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { resolveEngineHeapMb, EngineHeapConfigError } = require('../lib/config.js')

const MB = 1048576
const mem = (mb, constrainedMb = 0) => ({
  totalmem: () => mb * MB,
  constrainedMemory: () => constrainedMb * MB,
  warn: () => {},
})

describe('resolveEngineHeapMb default budget with coverage (per isolate)', () => {
  // [label, total MB, cgroup limit MB (0 = none), expected MB]
  it.each([
    ['512 MB machine: the 512 minimum', 512, 0, 512],
    ['1 GB machine: 3/4 of memory, below the floor', 1024, 0, 768],
    ['4 GB machine: 3/4 of memory, never above what it has', 4096, 0, 3072],
    ['just under the point where 3/4 of memory reaches the floor', 5461, 0, 4095],
    ['the point where 3/4 of memory reaches the floor', 5462, 0, 4096],
    ['7.9 GB machine: the floor, not 3/4 of memory per isolate', 8090, 0, 4096],
    ['8 GB machine', 8192, 0, 4096],
    ['12 GB machine: half of 3/4 of memory', 12288, 0, 4608],
    ['16 GB machine', 16384, 0, 6144],
    ['20 GB machine', 20480, 0, 7680],
    ['24 GB machine: the 8192 ceiling', 24576, 0, 8192],
    ['64 GB machine: the ceiling', 65536, 0, 8192],
    ['2 GB cgroup limit on a 64 GB host', 65536, 2048, 1536],
    ['8 GB cgroup limit on a 64 GB host', 65536, 8192, 4096],
    ['16 GB cgroup limit on a 64 GB host', 65536, 16384, 6144],
    ['a cgroup limit above total memory is ignored', 4096, 65536, 3072],
    ['a cgroup limit equal to total memory changes nothing', 16384, 16384, 6144],
  ])('%s', (_label, total, limit, expected) => {
    expect(resolveEngineHeapMb({}, { ...mem(total, limit), coverage: true })).toBe(expected)
  })

  it('the two isolates together never ask for more than the machine on a machine that has the floor', () => {
    for (const total of [8192, 12288, 16384, 32768]) {
      expect(2 * resolveEngineHeapMb({}, { ...mem(total), coverage: true })).toBeLessThanOrEqual(total)
    }
  })

  it('a throwing constrainedMemory falls back to total memory', () => {
    const deps = {
      totalmem: () => 16384 * MB,
      constrainedMemory: () => {
        throw new Error('nope')
      },
      coverage: true,
    }
    expect(resolveEngineHeapMb({}, deps)).toBe(6144)
  })
})

describe('resolveEngineHeapMb default without coverage keeps the single cap', () => {
  // [label, total MB, cgroup limit MB, expected MB]: min(8192, 3/4 of memory), floor 512
  it.each([
    ['512 MB machine', 512, 0, 512],
    ['4 GB machine', 4096, 0, 3072],
    ['7.9 GB machine: 3/4 of memory, not the 4096 floor', 8090, 0, 6067],
    ['8 GB machine', 8192, 0, 6144],
    ['16 GB machine', 16384, 0, 8192],
    ['64 GB machine', 65536, 0, 8192],
    ['2 GB cgroup limit on a 64 GB host', 65536, 2048, 1536],
  ])('%s', (_label, total, limit, expected) => {
    expect(resolveEngineHeapMb({}, mem(total, limit))).toBe(expected)
    expect(resolveEngineHeapMb({}, { ...mem(total, limit), coverage: false })).toBe(expected)
  })
})

describe('resolveEngineHeapMb key and options', () => {
  it('the key wins over the default', () => expect(resolveEngineHeapMb({ engineHeapMb: 4096 }, mem(65536))).toBe(4096))
  it('an explicit value below the floor is not raised, and one above the default is not capped', () => {
    expect(resolveEngineHeapMb({ engineHeapMb: 2048 }, mem(16384))).toBe(2048)
    expect(resolveEngineHeapMb({ engineHeapMb: 6000 }, mem(8192))).toBe(6000)
  })
  it('opts.maxHeapMb wins over the key', () =>
    expect(resolveEngineHeapMb({ engineHeapMb: 4096 }, { ...mem(65536), maxHeapMb: 1024 })).toBe(1024))
  it.each([100, 255, 1.5, '4096', true, 0 + NaN])('bad key %s -> typed error', (v) => {
    expect(() => resolveEngineHeapMb({ engineHeapMb: v }, mem(65536))).toThrow(EngineHeapConfigError)
  })
  it('a value above memory is allowed with one warning', () => {
    const warn = vi.fn()
    expect(resolveEngineHeapMb({ engineHeapMb: 9000 }, { ...mem(4096), warn })).toBe(9000)
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('headless lanes', () => {
  let tmp, errs, spy
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brighttest-heap-'))
    errs = ''
    spy = vi.spyOn(console, 'error').mockImplementation((s) => {
      errs += s + '\n'
    })
  })
  afterEach(() => {
    spy.mockRestore()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('the scene/coverage lane exits 2 on a bad key', async () => {
    const { run } = require('../lib/coverage-headless.js')
    const code = await run(
      { engineHeapMb: 10, rootDir: tmp, stagingDir: path.join(tmp, 's') },
      { _net: {}, _instrument: {} },
    )
    expect(code).toBe(2)
    expect(errs).toMatch(/engineHeapMb must be an integer/)
  })

  function setup(extra) {
    fs.mkdirSync(path.join(tmp, 'source'), { recursive: true })
    fs.writeFileSync(path.join(tmp, 'manifest'), 'title=x\n')
    fs.writeFileSync(path.join(tmp, 'source', 'main.brs'), 'sub Main()\nend sub\n')
    return {
      rootDir: tmp,
      stagingDir: path.join(tmp, '.bt'),
      sourceGlobs: ['manifest', 'source/**/*'],
      testsFilePattern: '**/*.spec.bs',
      ...extra,
    }
  }

  // Runs the fast headless path with the bsc build and the engine child stubbed; returns { code, argv }.
  async function fastPath(cfg) {
    const proc = require('../lib/proc.js')
    const bscBuild = require('../lib/bsc-build.js')
    const seen = []
    const origSpawn = proc.spawnTracked
    const origBsc = bscBuild.runBsc
    proc.spawnTracked = (cmd, args) => {
      seen.push(args)
      return { child: {}, done: Promise.resolve({ stdout: '', stderr: '', status: 0, signal: null }) }
    }
    bscBuild.runBsc = (b, bsconfigPath) => {
      const sb = JSON.parse(fs.readFileSync(bsconfigPath, 'utf8')).stagingDir
      fs.mkdirSync(path.join(sb, 'source'), { recursive: true })
      fs.writeFileSync(path.join(sb, 'source', 'main.brs'), 'sub Main()\nend sub\n')
      return { ok: true, stdout: '', stderr: '' }
    }
    delete require.cache[require.resolve('../lib/headless.js')]
    const headless = require('../lib/headless.js')
    const log = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      const code = await headless.runSuite(cfg, { noSgnode: true }, undefined)
      return { code, argv: seen[0] }
    } finally {
      log.mockRestore()
      proc.spawnTracked = origSpawn
      bscBuild.runBsc = origBsc
      delete require.cache[require.resolve('../lib/headless.js')]
    }
  }

  it('fast path argv has no heap flag without the key', async () => {
    const { argv } = await fastPath(setup({}))
    expect(argv).toBeTruthy()
    expect(argv.some((a) => String(a).startsWith('--max-old-space-size'))).toBe(false)
  })

  it('fast path argv has the heap flag with the key', async () => {
    const { argv } = await fastPath(setup({ engineHeapMb: 4096 }))
    expect(argv[0]).toBe('--max-old-space-size=4096')
  })

  it('fast path exits 2 on a bad key', async () => {
    const { code, argv } = await fastPath(setup({ engineHeapMb: 7 }))
    expect(code).toBe(2)
    expect(argv).toBeUndefined()
  })
})
