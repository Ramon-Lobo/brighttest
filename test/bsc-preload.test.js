import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
const require = createRequire(import.meta.url)
const { install } = require('../lib/bsc-preload')
const { PRELOAD } = require('../lib/bsc-build')
const ANSI = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g')
const bsc = require('../lib/tools').resolveBin('brighterscript', 'bsc')
const dist = path.dirname(bsc)

// a fresh copy of the two modules per test: install() patches prototypes
function freshModules() {
  for (const k of Object.keys(require.cache)) if (k.startsWith(dist + path.sep)) delete require.cache[k]
  return { programModule: require(path.join(dist, 'Program.js')), scopeModule: require(path.join(dist, 'Scope.js')) }
}

describe('bsc-preload', () => {
  it('leaves an unrecognised compiler alone', () => {
    expect(install({}, {})).toBe(false)
    expect(install({ Program: { prototype: { getFirstScopeForFile() {} } } }, { Scope: { prototype: {} } })).toBe(false)
  })

  it('returns the same scope as the stock lookup and refreshes when scopes or files change', () => {
    const { programModule, scopeModule } = freshModules()
    const { Program } = programModule
    const stock = Program.prototype.getFirstScopeForFile
    expect(install(programModule, scopeModule)).toBe(true)
    expect(Program.prototype.getFirstScopeForFile).not.toBe(stock)
    const program = new Program({ rootDir: os.tmpdir() })
    const a = program.setFile('source/a.brs', 'sub a()\nend sub')
    const stockScope = (f) => stock.call(program, f)
    expect(program.getFirstScopeForFile(a)).toBe(stockScope(a))
    expect(program.getFirstScopeForFile(a).name).toBe('source')
    // a new XML scope that includes the file does not outrank "source" (order is unchanged) ...
    program.setFile(
      'components/c.xml',
      '<component name="C" extends="Group"><script uri="pkg:/source/a.brs"/></component>',
    )
    expect(program.getFirstScopeForFile(a)).toBe(stockScope(a))
    // ... and a file removed from the program has no scope
    program.removeFile('source/a.brs')
    expect(program.getFirstScopeForFile(a)).toBe(stockScope(a))
    program.dispose()
  })

  it('does not cache a miss', () => {
    const { programModule, scopeModule } = freshModules()
    install(programModule, scopeModule)
    const program = new programModule.Program({ rootDir: os.tmpdir() })
    const f = { pkgPath: 'source/none.brs' }
    expect(program.getFirstScopeForFile(f)).toBeUndefined()
    expect(program.getFirstScopeForFile(f)).toBeUndefined()
    program.dispose()
  })
})

describe('bsc build with the preload', () => {
  function project(root, body) {
    fs.mkdirSync(path.join(root, 'source'), { recursive: true })
    fs.writeFileSync(path.join(root, 'manifest'), 'title=T\nmajor_version=1\nminor_version=0\nbuild_version=1\n')
    fs.writeFileSync(path.join(root, 'source', 'main.bs'), body)
    fs.writeFileSync(
      path.join(root, 'bsconfig.json'),
      JSON.stringify({
        rootDir: root,
        files: ['manifest', 'source/**/*'],
        stagingDir: path.join(root, 'out'),
        createPackage: false,
      }),
    )
  }
  const build = (root, preload) =>
    spawnSync(
      process.execPath,
      [...(preload ? ['--require', PRELOAD] : []), bsc, '--project', path.join(root, 'bsconfig.json')],
      {
        encoding: 'utf8',
        cwd: root,
      },
    )
  const tree = (dir) =>
    fs
      .readdirSync(dir, { recursive: true })
      .filter((f) => fs.statSync(path.join(dir, f)).isFile())
      .sort()
      .map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')])
  const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bt-bscpre-'))

  it('stages the same files with and without it', () => {
    const body =
      'function add(a as integer, b as integer) as integer\n  return a + b\nend function\nsub main()\n  print add(1, 2)\nend sub\n'
    const a = scratch()
    const b = scratch()
    try {
      project(a, body)
      project(b, body)
      expect(build(a, false).status).toBe(0)
      expect(build(b, true).status).toBe(0)
      expect(tree(path.join(b, 'out'))).toEqual(tree(path.join(a, 'out')))
    } finally {
      fs.rmSync(a, { recursive: true, force: true })
      fs.rmSync(b, { recursive: true, force: true })
    }
  })

  it('still fails a build with a validation error, a syntax error and an unknown name, with the same messages', () => {
    for (const body of [
      'sub f(a as integer)\nend sub\nsub main()\n  f("s", 2)\nend sub\n', // validation error (argument count)
      'sub main(\n  print 1\nend sub\n', // syntax error
      'sub main()\n  missing()\nend sub\n', // unknown function
    ]) {
      const a = scratch()
      const b = scratch()
      try {
        project(a, body)
        project(b, body)
        const stock = build(a, false)
        const memo = build(b, true)
        expect(stock.status).not.toBe(0)
        expect(memo.status).toBe(stock.status)
        // the diagnostics themselves: file (below the temp root), position, code and message, plus the code-frame lines
        const strip = (r) =>
          (r.stdout + r.stderr)
            .replace(ANSI, '')
            .split('\n')
            .filter((l) => !/config file|plugins for cwd|finished|^\[/.test(l))
            .map((l) => l.replace(/^(?:\.\.\/)*.*?(source\/main\.bs)/, '$1'))
            .join('\n')
        expect(strip(memo)).toBe(strip(stock))
        expect(strip(memo)).toMatch(/error BS\d+/)
      } finally {
        fs.rmSync(a, { recursive: true, force: true })
        fs.rmSync(b, { recursive: true, force: true })
      }
    }
  })
})
