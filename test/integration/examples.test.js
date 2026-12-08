import { describe, it, expect, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { runCli, cleanupTemp } from './helpers.js'

// Runs the generic example fixture apps through the real CLI (headless lane) and smoke-tests the legacy
// app's scale generator. Each app is copied to a temp dir so no staging output lands in the repo.
const require = createRequire(import.meta.url)
const EXAMPLES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'examples')
const tmp = []
function copyApp(name) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-ex-'))
  tmp.push(d)
  fs.cpSync(path.join(EXAMPLES, name), d, { recursive: true, filter: (s) => !/[\\/](\.brighttest|coverage)$/.test(s) })
  return d
}
// Remove only this suite's own dirs. A straggler process can still be writing into the tree for a moment, which
// makes a plain rmSync fail with ENOTEMPTY, so retry; a cleanup failure is logged and never fails the suite.
afterAll(() => {
  try {
    cleanupTemp()
  } catch (e) {
    console.warn(`bt-examples cleanupTemp failed: ${e.message}`)
  }
  for (const d of tmp) {
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    } catch (e) {
      console.warn(`bt-examples cleanup failed for ${d}: ${e.message}`)
    }
  }
})

describe('greenfield-app', () => {
  it('passes headless with pure and @SGNode suites; ignored suites do not run', () => {
    const res = runCli(copyApp('greenfield-app'))
    expect(res.status).toBe(0)
    expect(res.output).toContain('36 passed, 0 failed')
    expect(res.output).toContain('8 suites') // 8: the InputProbe observer node suite has a 62-character name, which used to be dropped from the list
  })
})

describe('timer-leftovers', () => {
  // The location of what started each leftover needs both patches (engine BRS-31, rooibos ROO-LEFTOVERS-LOC); with an
  // older pair the report is the same without it and nothing warns.
  const engines = require(path.join(EXAMPLES, '..', 'lib', 'engines.js'))
  const has = (kind, id) => engines.engineFor(kind, {}).caps.includes(id)
  it('reports the .bs file and line that started each leftover (when the engines can say)', () => {
    const res = runCli(copyApp('timer-leftovers'))
    expect(res.status).toBe(0)
    expect(res.output).toContain('120 passed, 0 failed')
    // A stock engine pair cannot say what is running: no report at all, and nothing to check.
    if (!(has('brsNode', 'BRS-13') && has('rooibos', 'ROO-LEFTOVERS'))) {
      expect(res.output).not.toContain('Leftovers (')
      return
    }
    expect(res.output).toContain('Leftovers (8 suites)')
    const items = res.output.split('\n').filter((l) => /^\s+started in /.test(l))
    expect(items.length).toBeGreaterThan(0)
    if (has('brsNode', 'BRS-31') && has('rooibos', 'ROO-LEFTOVERS-LOC')) {
      expect(res.output).toMatch(
        /starts a repeating Timer and never stops it: Timer at source\/tests\/Leaky1\.spec\.bs:15\n/,
      )
      expect(res.output).toMatch(/starts a Task that never ends: LoopTask at source\/tests\/Leaky1\.spec\.bs:67\n/)
      expect(res.output).toMatch(
        /\(setup, beforeEach or outside a test\): Timer#heartbeat at components\/LeakyWidget\.brs:17\n/,
      )
      expect(res.output).not.toContain('pkg:/')
    } else {
      expect(items.some((l) => / at \S+:\d+/.test(l))).toBe(false)
      expect(res.stderr).not.toMatch(/BRS-31|ROO-LEFTOVERS-LOC/)
    }
  }, 180000)
})

describe('legacy-app', () => {
  it('passes headless', () => {
    const res = runCli(copyApp('legacy-app'))
    expect(res.status).toBe(0)
    expect(res.output).toContain('17 passed, 0 failed')
  })

  it('census matches EXPECTED-CENSUS.json', () => {
    const { census } = require(path.join(EXAMPLES, 'legacy-app', 'tools', 'scale.js'))
    const expected = JSON.parse(fs.readFileSync(path.join(EXAMPLES, 'legacy-app', 'EXPECTED-CENSUS.json'), 'utf8'))
    expect(census(path.join(EXAMPLES, 'legacy-app'))).toEqual(expected)
  })

  it('scale.js emits N component copies with unique names', () => {
    const { scale, census } = require(path.join(EXAMPLES, 'legacy-app', 'tools', 'scale.js'))
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-scale-')), 'out')
    tmp.push(path.dirname(out))
    const c = scale(3, out)
    const base = census(path.join(EXAMPLES, 'legacy-app'))
    expect(c.components).toBe(base.components * 3)
    expect(c.brsFiles).toBe(base.brsFiles + (base.brsFiles - 3) /* source-level .brs */ * 2)
    const names = []
    const walk = (d) =>
      fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
        const p = path.join(d, e.name)
        if (e.isDirectory()) walk(p)
        else if (p.endsWith('.xml')) names.push(/<component\s+name="(\w+)"/.exec(fs.readFileSync(p, 'utf8'))[1])
      })
    walk(path.join(out, 'components'))
    expect(new Set(names).size).toBe(names.length)
  }, 30000)
})
