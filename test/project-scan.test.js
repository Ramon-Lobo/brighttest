import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRequire } from 'module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const {
  findNodeSpecs,
  findBareDeviceOnly,
  findNetSpecs,
  findMediaSpecs,
  invalidateSpecScan,
} = require('../lib/config.js')

let tmp
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-scan-'))
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(tmp, { recursive: true, force: true })
})

const cfgAt = (root) => ({ rootDir: root })
const put = (rel, text) => {
  const f = path.join(tmp, rel)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, text)
  return f
}
const runAll = (cfg) => [
  findNodeSpecs(cfg),
  findBareDeviceOnly(cfg),
  findNetSpecs(cfg),
  findNetSpecs(cfg, { runnable: true }),
  findMediaSpecs(cfg),
]

describe('project scan', () => {
  it('walks the tree once for every finder', () => {
    put('source/tests/a/A.spec.bs', '@suite("a")\n@SGNode\nBTNet_reset()\n')
    put('source/tests/a/deep/B.spec.bs', '@suite("b")\n@deviceOnly\nBTMedia_load(v)\n')
    put('source/other/readme.txt', 'x')
    const cfg = cfgAt(tmp)
    const spy = vi.spyOn(fs, 'readdirSync')
    const first = runAll(cfg)
    const callsAfterFirst = spy.mock.calls.length
    expect(callsAfterFirst).toBeGreaterThan(0)
    const second = runAll(cfg)
    expect(spy.mock.calls.length).toBe(callsAfterFirst)
    expect(second).toEqual(first)
    // each directory was listed at most once across all finders
    const listed = spy.mock.calls.map((c) => String(c[0]))
    expect(new Set(listed).size).toBe(listed.length)
    // Paths come back with the platform separator; compare with forward slashes so Windows passes too.
    const slash = (s) => s.replace(/\\/g, '/')
    expect(first[0].map(slash)).toEqual(['source/tests/a/A.spec.bs'])
    expect(first[1].map(slash)).toEqual(['source/tests/a/deep/B.spec.bs:2'])
    expect(first[2].map((x) => slash(x.path))).toEqual(['source/tests/a/A.spec.bs'])
    expect(first[4].map((x) => slash(x.path))).toEqual(['source/tests/a/deep/B.spec.bs'])
  })

  it('a new config object gets a fresh scan, and invalidation rescans the same object', () => {
    const cfg = cfgAt(tmp)
    expect(findMediaSpecs(cfg)).toEqual([])
    put('source/A.spec.bs', 'BTMedia_x()\n')
    expect(findMediaSpecs(cfg)).toEqual([])
    expect(findMediaSpecs(cfgAt(tmp)).length).toBe(1)
    invalidateSpecScan(cfg)
    expect(findMediaSpecs(cfg).length).toBe(1)
  })

  it('ignores specs under build output and dependency directories', () => {
    const body = '@suite("s")\n@SGNode\n@deviceOnly\nBTNet_a()\nBTMedia_b()\n'
    for (const d of ['build', 'dist', 'roku_modules', 'out', 'node_modules', '.brighttest', '.git'])
      put(`${d}/x/Z.spec.bs`, body)
    put('source/Real.spec.bs', '@suite("real")\n')
    const cfg = cfgAt(tmp)
    expect(runAll(cfg)).toEqual([[], [], [], [], []])
  })
})
