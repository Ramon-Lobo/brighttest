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
