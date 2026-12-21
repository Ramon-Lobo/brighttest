import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const rsg2 = require('../lib/rsg2')
const assess = require('../lib/assess')
const FIX = path.resolve(__dirname, 'fixtures', 'rsg2', 'hybrid-app')

let tmp
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-rsg2-'))
})
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

const app = (manifest, extra = {}) => {
  fs.mkdirSync(path.join(tmp, 'source'))
  fs.writeFileSync(path.join(tmp, 'manifest'), manifest)
  for (const [n, c] of Object.entries(extra)) fs.writeFileSync(path.join(tmp, n), c)
  return tmp
}
async function assessJson(dir) {
  let out = ''
  await assess.run([dir, '--json'], { stdout: (s) => (out += s), stderr: () => {} })
  return JSON.parse(out)
}

describe('rsg2 classify and detectDir', () => {
  test('manifest rsg_version=2.0 alone is detected, with the scope statement', () => {
    const r = rsg2.detectDir(app('title=T\nrsg_version=2.0\n'))
    expect(r.detected).toBe(true)
    expect(r.signals).toEqual(['manifest rsg_version=2.0'])
    expect(r.scope).toMatch(/BrightScript half/)
    expect(r.warnings).toEqual([])
  })
  test('roku-config.ts and @roku-sdk deps are signals on their own', () => {
    const r = rsg2.detectDir(
      app('title=T\nrsg_version=1.3\n', {
        'roku-config.ts': 'export default {}',
        'package.json': '{"dependencies":{"@roku-sdk/solid":"2.20.0"}}',
      }),
    )
    expect(r.signals).toEqual(['roku-config.ts', 'dependencies: @roku-sdk/solid'])
  })
  test('a plain BrightScript app is not detected', () => {
    expect(rsg2.detectDir(app('title=T\nrsg_version=1.3\n')).detected).toBe(false)
  })
  test('absent, old and unknown versions warn; 1.3 does not; a commented line is ignored', () => {
    const w = (m) => rsg2.classify({ version: m, configFile: null, sdk: [], hasManifest: true }).warnings
    expect(w(null)[0]).toMatch(/not set.*reported/)
    expect(w('1.2')[0]).toMatch(/1\.3 is required.*2026-10-01/)
    expect(w('3.1')[0]).toMatch(/not a value brighttest knows/)
    expect(w('1.3')).toEqual([])
    expect(rsg2.manifestVersion('# rsg_version=2.0\ntitle=T\n')).toBeNull()
  })
  test('no manifest means no version advice', () => {
    expect(rsg2.classify({ version: null, configFile: null, sdk: [], hasManifest: false }).warnings).toEqual([])
  })
})

describe('rsg2 headless note', () => {
  test('prints one line for an RSG 2.0 project, once per folder, and nothing otherwise', () => {
    const lines = []
    const dir = app('title=T\nrsg_version=2.0\n')
    rsg2.noteHeadless(dir, (l) => lines.push(l))
    rsg2.noteHeadless(dir, (l) => lines.push(l))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^\[brighttest\] note: RSG 2\.0 project .*not run by the headless engine/)
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-rsg2b-'))
    try {
      expect(rsg2.noteHeadless(plain, (l) => lines.push(l))).toBeNull()
      expect(rsg2.noteHeadless(path.join(plain, 'missing'), (l) => lines.push(l))).toBeNull()
    } finally {
      fs.rmSync(plain, { recursive: true, force: true })
    }
    expect(lines).toHaveLength(1)
  })
  test('the lane entry points call it (so a run prints it and the exit code is untouched)', () => {
    for (const f of ['headless.js', 'coverage-headless.js'])
      expect(fs.readFileSync(path.join(__dirname, '..', 'lib', f), 'utf8')).toMatch(
        /rsg2'\)\.noteHeadless\(cfg\.rootDir, console\.error, \{ tsHost: !!opts\.tsHost \}\)/,
      )
  })
})

describe('assess reports RSG 2.0', () => {
  test('the hybrid fixture is detected in JSON, human and markdown output', async () => {
    const r = await assessJson(FIX)
    expect(r.project.rsg2.detected).toBe(true)
    expect(r.project.rsg2.signals).toEqual([
      'manifest rsg_version=2.0',
      'roku-config.ts',
      'dependencies: @roku-sdk/solid',
    ])
    expect(r.project.rsg2.warnings).toEqual([])
    let out = ''
    await assess.run([FIX], { stdout: (s) => (out += s), stderr: () => {} })
    expect(out).toMatch(/rsg 2\.0:.*BrightScript half.*not run/)
    const o = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-rsg2o-'))
    try {
      await assess.run([FIX, '--out', o], { stdout: () => {}, stderr: () => {} })
      expect(fs.readFileSync(path.join(o, 'assess.md'), 'utf8')).toMatch(/## RSG 2\.0 \(TypeScript SDK\)/)
    } finally {
      fs.rmSync(o, { recursive: true, force: true })
    }
  })
  test('a BrightScript app with no rsg_version gets a warning and is not an RSG 2.0 project', async () => {
    const r = await assessJson(app('title=T\n'))
    expect(r.project.rsg2.detected).toBe(false)
    expect(r.project.rsg2.warnings[0]).toMatch(/not set/)
  })
})
