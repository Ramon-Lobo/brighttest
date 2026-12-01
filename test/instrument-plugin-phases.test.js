import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { ProgramBuilder } = require('brighterscript')
const pluginPath = path.resolve(__dirname, '../lib/instrument/plugin.js')
const createPlugin = require(pluginPath)
const fixture = path.resolve(__dirname, 'fixtures/instrument-plugin/app')

// The validate pass runs as four phases over one plan object. These pins hold the observable result of the whole pass
// (diagnostics, stats, lists and the staged text) so a change to a phase cannot drift unnoticed.
let tmp
let out
beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-phases-'))
  const staging = path.join(tmp, 'staging')
  const pb = new ProgramBuilder()
  await pb.run({
    cwd: fixture,
    rootDir: fixture,
    stagingDir: staging,
    createPackage: false,
    copyToStaging: true,
    files: ['manifest', 'source/**/*', 'components/**/*'],
    plugins: [pluginPath],
    logLevel: 'error',
    autoImportComponentScript: false,
    diagnosticFilters: [1107, 1140, 1009],
  })
  out = {
    staging,
    errors: pb.program.getDiagnostics().filter((d) => d.severity === 1),
    result: createPlugin.lastInstance.getResult(),
  }
})
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

describe('plugin validate phases', () => {
  it('a fixture build has no errors and a schema 1 result', () => {
    expect(out.errors.map((e) => e.message)).toEqual([])
    expect(out.result.schema).toBe(1)
    expect(out.result.invalid).toEqual([])
    expect(out.result.manifestWritten).toBe(true)
  })

  it('plans the runtime import and one BT_op declaration per injectable component', () => {
    const { stats, opInjected } = out.result
    expect(stats.runtimeImports).toBeGreaterThan(0)
    expect(stats.opInjected).toBe(opInjected.length)
    expect(new Set(opInjected).size).toBe(opInjected.length)
  })

  it('applies the planned rewrites: counted sites match the staged text', () => {
    const net = fs.readFileSync(path.join(out.staging, 'source/net.brs'), 'utf8')
    expect(out.result.stats.setUrl).toBe(2)
    expect((net.match(/BT_url\(/g) || []).length).toBeGreaterThanOrEqual(2)
    expect(out.result.stats.getUrl).toBe(4)
  })

  it('every skip carries a known kind, a file and a reason', () => {
    for (const s of out.result.skipped) {
      expect(createPlugin.SKIP_KINDS).toContain(s.kind)
      expect(typeof s.file).toBe('string')
      expect(s.reason).toBeTruthy()
    }
  })
})
