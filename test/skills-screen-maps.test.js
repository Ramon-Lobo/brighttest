import { describe, test, expect } from 'vitest'
import { createRequire } from 'module'
import fs from 'node:fs'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { collectFacts, renderFacts } = require('../lib/skills')
const screenMaps = require('../lib/e2e/screen-maps')

const repo = path.join(__dirname, '..')
const read = (...p) => fs.readFileSync(path.join(repo, ...p), 'utf8')
const facts = JSON.parse(read('skills', 'facts.json'))
const FORMAT = read('skills', 'writing-focus-route-maps', 'references', 'screen-map-format.md')

describe('screen map facts in skills/facts.json', () => {
  test('facts.screenMaps is the committed output of screenMaps.facts()', () => {
    expect(facts.screenMaps).toEqual(JSON.parse(JSON.stringify(screenMaps.facts())))
    expect(renderFacts(collectFacts(repo))).toBe(read('skills', 'facts.json'))
  })

  test('format reference states every key, cap, rule, warning and code from facts.screenMaps', () => {
    const f = facts.screenMaps
    expect(f).toBeTruthy()
    expect(FORMAT).toContain(f.schema)
    expect(FORMAT).toContain(f.fileSuffix)
    expect(FORMAT).toContain(f.driftCode)
    for (const group of Object.values(f.keys)) for (const k of group) expect(FORMAT).toContain('`' + k + '`')
    for (const k of [...f.arrowKeys, ...f.authors]) expect(FORMAT).toContain(k)
    for (const r of f.rules) expect(FORMAT).toContain('| ' + r + ' |')
    for (const w of f.warnings) expect(FORMAT).toContain(w)
    for (const n of Object.values(f.caps)) expect(FORMAT).toContain(String(n))
    expect(FORMAT).toContain('1 MB')
  })
})

describe('test-author agent skills', () => {
  test('preloads exactly the pinned skills, in order', () => {
    const m = read('skills', '_agents', 'test-author.md').match(/^skills: \[(.*)\]$/m)
    expect(m).toBeTruthy()
    expect(m[1].split(',').map((s) => s.trim())).toEqual([
      'writing-rooibos-tests',
      'writing-e2e-flows',
      'writing-focus-route-maps',
      'mocking-network-and-store',
      'testing-app-state',
    ])
  })
})
