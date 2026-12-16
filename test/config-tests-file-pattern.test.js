import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { writeBsConfig } = require('../lib/config.js')
const { toIncludeFilters } = require('../lib/tests-file-pattern.js')
const { buildGraph } = require('../lib/features/graph.js')

let tmp
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-tfp-')))
  fs.writeFileSync(path.join(tmp, 'manifest'), 'title=x\n')
  for (const d of ['source/tests', 'source/other']) fs.mkdirSync(path.join(tmp, d), { recursive: true })
  for (const f of ['source/tests/Example.spec.bs', 'source/tests/Other.spec.bs', 'source/other/Third.spec.bs'])
    fs.writeFileSync(path.join(tmp, f), '@suite("a")\n')
})
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

const cfgAt = (pattern) => ({
  rootDir: tmp,
  sourceGlobs: ['manifest', 'source/**/*'],
  testsFilePattern: pattern,
  stagingDir: path.join(tmp, '.brighttest'),
})
const readBs = (cfg, lane) => JSON.parse(fs.readFileSync(writeBsConfig(cfg, lane).bsconfigPath, 'utf8'))
const bsconfig = (pattern, lane) => readBs(cfgAt(pattern), lane)
const negations = (bc) => bc.files.filter((f) => typeof f === 'string' && f.startsWith('!')).sort()

describe('testsFilePattern selects specs', () => {
  it('the default pattern changes nothing', () => {
    const bc = bsconfig('**/*.spec.bs', 'headless')
    expect(bc.rooibos.includeFilters).toBeUndefined()
    expect(negations(bc)).toEqual([])
  })

  it.each(['headless', 'headless-scene', 'headless-coverage', 'device'])(
    'a file pattern narrows the run on the %s lane',
    (lane) => {
      const bc = bsconfig('source/tests/Example.spec.bs', lane)
      expect(bc.rooibos.includeFilters).toEqual([
        `${tmp}/source/tests/Example.spec.bs`,
        '!**/BaseTestSuite.spec.bs',
        '!**/roku_modules/**/*',
      ])
      expect(negations(bc)).toEqual(['!source/other/Third.spec.bs', '!source/tests/Other.spec.bs'])
    },
  )

  it('a glob is resolved against rootDir', () => {
    const bc = bsconfig('source/tests/*.spec.bs', 'headless')
    expect(bc.rooibos.includeFilters[0]).toBe(`${tmp}/source/tests/*.spec.bs`)
    expect(negations(bc)).toEqual(['!source/other/Third.spec.bs'])
  })

  it('a list joins the positive entries and applies the ! entries', () => {
    const bc = bsconfig(['source/tests/*.spec.bs', 'source/other/*.spec.bs', '!source/tests/Other.spec.bs'], 'headless')
    expect(bc.rooibos.includeFilters).toEqual([
      `${tmp}/{source/tests/*.spec.bs,source/other/*.spec.bs}`,
      `!${tmp}/source/tests/Other.spec.bs`,
      '!**/BaseTestSuite.spec.bs',
      '!**/roku_modules/**/*',
    ])
    expect(negations(bc)).toEqual(['!source/tests/Other.spec.bs'])
  })

  it('a list of only ! entries narrows the default spec glob', () => {
    const bc = bsconfig(['!source/other/**'], 'headless')
    expect(bc.rooibos.includeFilters[0]).toBe(`${tmp}/**/*.spec.bs`)
    expect(negations(bc)).toEqual(['!source/other/Third.spec.bs'])
  })

  it('a pattern that matches nothing fails and names the pattern and the root', () => {
    expect(() => writeBsConfig(cfgAt('source/tests/Missing.spec.bs'), 'headless')).toThrow(
      new RegExp(`"source/tests/Missing.spec.bs".*${tmp.replace(/[/.]/g, '\\$&')}`),
    )
    expect(fs.existsSync(path.join(tmp, '.brighttest'))).toBe(false)
  })

  it('a pattern outside the spec glob matches nothing when only other files exist', () => {
    expect(() => writeBsConfig(cfgAt('source/**/*.nothing'), 'device')).toThrow(/matches no .bs\/.brs file/)
  })

  it('rejects a value that is not a string or a list of strings', () => {
    expect(() => toIncludeFilters({ rootDir: tmp, testsFilePattern: 7 })).toThrow(/glob string or a non-empty list/)
    expect(() => toIncludeFilters({ rootDir: tmp, testsFilePattern: [] })).toThrow(/non-empty list/)
  })

  it('escapes glob characters in the root path', () => {
    const f = toIncludeFilters({ rootDir: '/p/a[1]/(x)', testsFilePattern: 'source/a.spec.bs' })
    expect(f[0]).toBe('/p/a\\[1\\]/\\(x\\)/source/a.spec.bs')
  })
})

describe('the feature tree still reads testsFilePattern', () => {
  it('derives the same leading directory from the config that also narrows the run', async () => {
    const d = path.join(tmp, 'qa', 'unit')
    fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'Foo.spec.bs'), '@suite("f")\n')
    fs.writeFileSync(path.join(tmp, 'source', 'util.brs'), 'function util()\nend function\n')
    const cfg = { ...cfgAt('qa/unit/**/*.spec.bs'), sourceGlobs: ['manifest', 'source/**/*', 'qa/**/*'] }
    expect(readBs(cfg, 'headless').rooibos.includeFilters[0]).toBe(`${tmp}/qa/unit/**/*.spec.bs`)
    const g = await buildGraph(tmp, { config: cfg })
    expect(g.nodes.some((n) => n.id === 'file:qa/unit/Foo.spec.bs' && n.spec === true)).toBe(true)
    const plain = await buildGraph(tmp, {})
    expect(plain.nodes.some((n) => n.id === 'file:qa/unit/Foo.spec.bs')).toBe(false)
  })
})
