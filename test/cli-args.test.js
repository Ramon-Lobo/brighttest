import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const require = createRequire(import.meta.url)
const { validateMainArgs } = require('../lib/cli-args')
const { loadConfig, ConfigError } = require('../lib/config')
const { spawnSync } = require('node:child_process')
const CLI = path.join(__dirname, '..', 'bin', 'cli.js')

const run = (args, cwd) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', timeout: 30000 })

describe('validateMainArgs', () => {
  it('accepts every known flag form', () => {
    const ok = [
      [],
      ['--coverage'],
      ['--device'],
      ['--device', 'any'],
      ['--device=any'],
      ['-d'],
      ['--host', '1.2.3.4'],
      ['--host=1.2.3.4'],
      ['--password', 'x'],
      ['--pass', 'x'],
      ['--junit', 'o.xml'],
      ['--config', 'c.json'],
      ['-c', 'c.json'],
      ['--lcov'],
      ['--lcov', 'l.info'],
      ['--lcov=l.info'],
      ['--no-sgnode'],
      ['--skip-sgnode'],
      ['--cross-check'],
      ['--timeout', '30'],
      ['--timeout=30'],
      ['--idle-timeout', '5'],
      ['--wait', '1m'],
      ['--as', 'a#1'],
      ['--purpose', 'x'],
      ['--no-lease'],
      ['--net-record'],
      ['--net-record', 'x.har', '--no-sgnode'],
      ['--net-record=x.har'],
      ['--net-unmatched', 'fail'],
      ['--instrument'],
      ['--help'],
      ['-v'],
    ]
    for (const a of ok) expect(validateMainArgs(a), a.join(' ')).toEqual([])
  })
  it('rejects a mistyped flag with the closest known flag', () => {
    const e = validateMainArgs(['--covrage'])
    expect(e).toHaveLength(1)
    expect(e[0]).toContain('--coverage')
  })
  it('rejects a mistyped subcommand with a hint', () => {
    const e = validateMainArgs(['instrumnt', 'build'])
    expect(e[0]).toMatch(/unknown subcommand "instrumnt".*instrument/)
  })
  it('rejects a value flag with no value', () => {
    expect(validateMainArgs(['--junit'])[0]).toMatch(/--junit needs a value/)
    expect(validateMainArgs(['--junit', '--coverage'])[0]).toMatch(/--junit needs a value/)
    expect(validateMainArgs(['--config'])[0]).toMatch(/needs a value/)
  })
  it('rejects a non-numeric --timeout', () => {
    expect(validateMainArgs(['--timeout', 'abc'])[0]).toMatch(/--timeout/)
    expect(validateMainArgs(['--timeout=abc'])[0]).toMatch(/--timeout/)
    expect(validateMainArgs(['--timeout', '30'])).toEqual([])
  })
})

describe('CLI exit codes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-cliargs-'))
  it('--covrage exits 2 with a hint', () => {
    const r = run(['--covrage'], dir)
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('--coverage')
  })
  it('a mistyped subcommand exits 2', () => {
    expect(run(['doctr'], dir).status).toBe(2)
  })
  it('--timeout abc exits 2', () => {
    expect(run(['--timeout', 'abc'], dir).status).toBe(2)
  })
  it('--config nope.json exits 2 and names the file', () => {
    const r = run(['--config', 'nope.json'], dir)
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('nope.json')
  })
  it('invalid JSON in --config exits 2 and names the file', () => {
    fs.writeFileSync(path.join(dir, 'bad.json'), '{ nope')
    const r = run(['--config', 'bad.json'], dir)
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('bad.json')
  })
})

describe('loadConfig typed error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-cfgerr-'))
  it('throws ConfigError for a missing explicit path', () => {
    expect(() => loadConfig(dir, path.join(dir, 'nope.json'))).toThrow(ConfigError)
  })
  it('throws ConfigError for invalid JSON', () => {
    const f = path.join(dir, 'b.json')
    fs.writeFileSync(f, '{')
    try {
      loadConfig(dir, f)
      throw new Error('no throw')
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError)
      expect(e.message).toContain(f)
    }
  })
  it('a missing default config keeps defaults', () => {
    expect(loadConfig(dir, null).testsFilePattern).toBe('**/*.spec.bs')
  })
})
