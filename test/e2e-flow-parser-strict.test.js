import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { parseFlow } = require('../lib/e2e/flow.js')

describe('flow parser strictness', () => {
  it('errors on a mis-indented step instead of dropping the rest', () => {
    const src =
      'steps:\n  - launch\n  - press: Select\n   - assertVisible: {id: mustExist}\n  - assertText: {id: t, equals: hi}\n'
    expect(() => parseFlow(src)).toThrow(/line 4: unexpected indentation/)
  })
  it('errors on a duplicate top-level key, naming both lines', () => {
    const src = 'steps:\n  - launch\nsteps:\n  - back\n'
    expect(() => parseFlow(src)).toThrow(/line 3: duplicate key "steps" \(first set on line 1\)/)
  })
  it('errors on a top-level block indented by one space', () => {
    const src = 'appId: dev\n config:\n  x: 1\nsteps:\n  - launch\n'
    expect(() => parseFlow(src)).toThrow(/line 2: unexpected/)
  })
  it('errors when a nested map returns to an unexpected indent', () => {
    const src = 'config:\n    a: 1\n  b: 2\nsteps:\n  - launch\n'
    expect(() => parseFlow(src)).toThrow(/line 3: unexpected indentation/)
  })
  it('errors on a duplicate key in a nested map', () => {
    const src = 'config:\n  a: 1\n  a: 2\nsteps:\n  - launch\n'
    expect(() => parseFlow(src)).toThrow(/line 3: duplicate key "a" \(first set on line 2\)/)
  })
  it('still parses valid flows', () => {
    const f = parseFlow('appId: dev\nconfig:\n  a: 1\nsteps:\n  - launch\n  - press: Select\n')
    expect(f.steps.map((s) => s.op)).toEqual(['launch', 'press'])
  })
  it('still parses every example flow file', () => {
    const found = []
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.name === 'node_modules') continue
        const p = path.join(d, e.name)
        if (e.isDirectory()) walk(p)
        else if (/\.e2e\.ya?ml$/.test(e.name)) found.push(p)
      }
    }
    for (const d of ['examples', 'test/fixtures']) if (fs.existsSync(d)) walk(d)
    for (const f of found) {
      try {
        parseFlow(fs.readFileSync(f, 'utf8'))
      } catch (e) {
        if (!/negative|bad|invalid/i.test(f)) throw new Error(f + ': ' + e.message)
      }
    }
  })
})
