import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRequire } from 'module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { writeBsConfig } = require('../lib/config.js')

let tmp
let warn
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-tfp-'))
  fs.writeFileSync(path.join(tmp, 'manifest'), 'title=x\n')
  fs.mkdirSync(path.join(tmp, 'source', 'tests'), { recursive: true })
  fs.writeFileSync(path.join(tmp, 'source', 'tests', 'Example.spec.bs'), '@suite("a")\n')
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(tmp, { recursive: true, force: true })
})

const cfgAt = (pattern) => ({
  rootDir: tmp,
  sourceGlobs: ['manifest', 'source/**/*'],
  testsFilePattern: pattern,
  stagingDir: path.join(tmp, '.brighttest'),
})
const warned = () => warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('testsFilePattern'))

describe('testsFilePattern on the headless lanes', () => {
  it.each(['headless', 'headless-scene', 'headless-coverage'])('warns on a non-default value (%s)', (lane) => {
    writeBsConfig(cfgAt('source/tests/Example.spec.bs'), lane)
    const m = warned()
    expect(m).toHaveLength(1)
    expect(m[0]).toContain('"source/tests/Example.spec.bs"')
    expect(m[0]).toContain('sourceGlobs')
    expect(m[0]).toContain('includeFilters')
  })

  it('warns on a non-default list value', () => {
    writeBsConfig(cfgAt(['**/*.spec.bs', '!source/x/**']), 'headless')
    expect(warned()).toHaveLength(1)
  })

  it('stays quiet on the default value', () => {
    writeBsConfig(cfgAt('**/*.spec.bs'), 'headless')
    expect(warned()).toHaveLength(0)
  })

  it('stays quiet on the device lane', () => {
    writeBsConfig(cfgAt('source/tests/Example.spec.bs'), 'device')
    expect(warned()).toHaveLength(0)
  })
})
