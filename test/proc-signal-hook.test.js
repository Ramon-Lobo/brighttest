import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const procPath = path.resolve(import.meta.dirname, '../lib/proc.js')

// Runs a script in a fresh node process so the signal handlers it installs never touch the test worker. The script
// keeps one extra listener on SIGTERM, so lib/proc.js does not re-raise the signal over it and the process lives on.
function runScript(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brighttest-sighook-'))
  const file = path.join(dir, 'case.js')
  fs.writeFileSync(file, `const proc = require(${JSON.stringify(procPath)})\n${body}\n`)
  try {
    return spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 20000 })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

describe('lib/proc onSignal', () => {
  it('exports onSignal', () => expect(typeof require(procPath).onSignal).toBe('function'))

  it('runs a registered hook with the signal name when the process is signalled', () => {
    const r = runScript(`
      process.on('SIGTERM', () => {})
      proc.spawnTracked(process.execPath, ['-e', '0'])
      proc.onSignal((sig) => console.log('hook:' + sig))
      process.emit('SIGTERM')
      console.log('alive')
    `)
    expect(r.stdout).toBe('hook:SIGTERM\nalive\n')
  })

  it('does not run a hook after it was removed', () => {
    const r = runScript(`
      process.on('SIGTERM', () => {})
      proc.spawnTracked(process.execPath, ['-e', '0'])
      const remove = proc.onSignal(() => console.log('hook'))
      remove()
      process.emit('SIGTERM')
      console.log('alive')
    `)
    expect(r.stdout).toBe('alive\n')
  })

  it('still reaps the engine children when a hook throws', () => {
    const r = runScript(`
      process.on('SIGTERM', () => {})
      const { child } = proc.spawnTracked(process.execPath, ['-e', 'setTimeout(()=>{},30000)'])
      proc.onSignal(() => { throw new Error('boom') })
      process.emit('SIGTERM')
      child.on('close', () => console.log('reaped'))
    `)
    expect(r.stdout).toBe('reaped\n')
  })
})

describe('coverage-headless run() signal hook', () => {
  const lane = path.resolve(import.meta.dirname, '../lib/coverage-headless.js')
  const configPath = path.resolve(import.meta.dirname, '../lib/config.js')
  const bscBuildPath = path.resolve(import.meta.dirname, '../lib/bsc-build.js')

  // The build step raises SIGTERM inside run(); one foreign listener keeps the process alive.
  const script = (coverage) => `
    process.on('SIGTERM', () => {})
    proc.spawnTracked(process.execPath, ['-e', '0'])
    let active = 0
    const orig = proc.onSignal
    proc.onSignal = (fn) => {
      active++
      const remove = orig(fn)
      return () => {
        active--
        return remove()
      }
    }
    const config = require(${JSON.stringify(configPath)})
    config.writeBsConfig = () => ({ bsconfigPath: 'x', pkgPath: 'y' })
    require(${JSON.stringify(bscBuildPath)}).runBsc = () => {
      process.emit('SIGTERM')
      return { ok: false, stdout: '', stderr: '' }
    }
    const { run } = require(${JSON.stringify(lane)})
    run({ rootDir: process.cwd() }, { coverage: ${coverage}, _net: true }).then(() => {
      console.log('active:' + active)
    })
  `

  it('registers a hook for the run, prints the tally on SIGTERM and removes the hook after', () => {
    const r = runScript(script(true))
    expect(r.stderr).toMatch(/INTERRUPTED by SIGTERM: 0 passed, 0 failed so far/)
    expect(r.stderr).toMatch(/no LCOV was written/)
    expect(r.stdout).toMatch(/active:0/)
  })

  it('leaves out the LCOV clause on the scene lane', () => {
    const r = runScript(script(false))
    expect(r.stderr).toMatch(/INTERRUPTED by SIGTERM: 0 passed, 0 failed so far; the run did not finish\n/)
    expect(r.stderr).not.toMatch(/LCOV was written/)
    expect(r.stdout).toMatch(/active:0/)
  })
})
