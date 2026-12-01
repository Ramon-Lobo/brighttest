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

describe('resolveEngineHeapMb default', () => {
  it('4 GB machine -> 3072', () => expect(resolveEngineHeapMb({}, mem(4096))).toBe(3072))
  it('64 GB machine -> 8192', () => expect(resolveEngineHeapMb({}, mem(65536))).toBe(8192))
  it('constrained 2 GB on a 64 GB host -> 1536', () => expect(resolveEngineHeapMb({}, mem(65536, 2048))).toBe(1536))
  it('a constrained value above total memory is ignored', () =>
    expect(resolveEngineHeapMb({}, mem(4096, 65536))).toBe(3072))
  it('512 MB machine -> floor 512', () => expect(resolveEngineHeapMb({}, mem(512))).toBe(512))
})

describe('resolveEngineHeapMb key and options', () => {
  it('the key wins over the default', () => expect(resolveEngineHeapMb({ engineHeapMb: 4096 }, mem(65536))).toBe(4096))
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
