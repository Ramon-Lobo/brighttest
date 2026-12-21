import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeProject, runCli, cleanupTemp } from './helpers.js'

afterAll(cleanupTemp)

const BUNDLE_FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'rsg2-ts-bundle')

// The hybrid fixture plus a built bundle: the generic stand-in bundle (hand-written, same bridge ABI as `rk build`
// output) sits where `rk build` puts it, and the Seam spec is replaced by one that exercises the seam.
function hybridWithBundle({ ts_path = 'pkg:/source/compiled/index.js', bundle = true } = {}) {
  const dir = makeProject('rsg2-hybrid')
  fs.copyFileSync(path.join(BUNDLE_FIXTURE, 'Seam.spec.bs'), path.join(dir, 'source', 'tests', 'Seam.spec.bs'))
  if (ts_path) fs.appendFileSync(path.join(dir, 'manifest'), `ts_path=${ts_path}\n`)
  if (bundle) {
    const out = path.join(dir, 'dist-build', 'bundle', 'source', 'compiled')
    fs.mkdirSync(out, { recursive: true })
    fs.copyFileSync(path.join(BUNDLE_FIXTURE, 'index.js'), path.join(out, 'index.js'))
  }
  return dir
}

describe('--ts-host on a hybrid project', () => {
  let res
  beforeAll(() => {
    res = runCli(hybridWithBundle(), ['--ts-host'])
  }, 240000)

  it('runs the BrightScript spec against the real bundle: inputs written, outputs and Label child read back', () => {
    expect(res.output).toMatch(/✓ mounts the anchor and the bundle answers the input BrightScript wrote/)
    expect(res.output).toMatch(/✓ reacts to a new input and reports it through the output fields/)
    expect(res.output).toMatch(/5 passed, 0 failed/)
    expect(res.status).toBe(0)
  })

  it('says the host is experimental instead of saying TypeScript is not run', () => {
    expect(res.output).toMatch(/--ts-host \(experimental\) runs the built TypeScript bundle/)
    expect(res.output).not.toMatch(/are not run by the headless engine/)
  })
})

describe('without --ts-host nothing changes', () => {
  it('the same project still cannot create the anchor, so the seam spec fails', () => {
    const res = runCli(hybridWithBundle())
    expect(res.status).not.toBe(0)
    expect(res.output).toMatch(/✗ mounts the anchor and the bundle answers the input BrightScript wrote/)
    expect(res.output).not.toContain('[ts]')
    expect(res.output).toMatch(/are not run by the headless engine/)
  }, 240000)
})

describe('--ts-host refuses what it cannot do', () => {
  it('rejects --no-sgnode, --device and --shards before running anything', () => {
    const dir = hybridWithBundle()
    for (const [args, text] of [
      [['--ts-host', '--no-sgnode'], /needs the SceneGraph lane/],
      [['--ts-host', '--device'], /headless lanes only/],
      [['--ts-host', '--shards', '2'], /one engine process/],
    ]) {
      const res = runCli(dir, args)
      expect(res.status).toBe(2)
      expect(res.output).toMatch(text)
    }
  })

  it('exits 2 naming what is missing when the manifest has no ts_path or the bundle is not built', () => {
    let res = runCli(hybridWithBundle({ ts_path: null }), ['--ts-host'])
    expect(res.status).toBe(2)
    expect(res.output).toMatch(/manifest has no ts_path/)
    res = runCli(hybridWithBundle({ bundle: false }), ['--ts-host'])
    expect(res.status).toBe(2)
    expect(res.output).toMatch(/bundle for ts_path=pkg:\/source\/compiled\/index\.js was not found/)
  }, 240000)
})

describe('a bundle the host cannot run fails the run', () => {
  it('exits 1 and names BT-RSG2-UNSUPPORTED when the bundle uses a roku member the host lacks', () => {
    const dir = hybridWithBundle()
    fs.writeFileSync(
      path.join(dir, 'dist-build', 'bundle', 'source', 'compiled', 'index.js'),
      '"use strict";(()=>{roku.crypto.randomBytes(4)})()',
    )
    const res = runCli(dir, ['--ts-host'])
    expect(res.status).toBe(1)
    expect(res.output).toMatch(/ts-host error \(BT-RSG2-UNSUPPORTED\)/)
  }, 240000)

  it('a host error cannot hide behind green specs: the run exits 1', () => {
    const dir = hybridWithBundle()
    fs.rmSync(path.join(dir, 'source', 'tests', 'Seam.spec.bs'))
    fs.writeFileSync(
      path.join(dir, 'dist-build', 'bundle', 'source', 'compiled', 'index.js'),
      '"use strict";(()=>{roku.crypto.randomBytes(4)})()',
    )
    const res = runCli(dir, ['--ts-host'])
    expect(res.output).toMatch(/3 passed, 0 failed/)
    expect(res.output).toMatch(/TypeScript host reported an error/)
    expect(res.status).toBe(1)
  }, 240000)
})
