import { describe, it, expect } from 'vitest'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const registry = require('../lib/lease/registry.js')
const ROOT = path.resolve(__dirname, '..')

// One child process per case: the registry reacts to real signals.
function child(mode) {
  const script = `
const fs = require('fs')
const reg = require(${JSON.stringify(path.join(ROOT, 'lib/lease/registry.js'))})
const ev = (s) => fs.writeSync(2, s + '\\n')
const lease = { record: { holder: { childPids: [] } }, release: (why) => { ev('released:' + why); if (lease._onRelease) lease._onRelease() } }
reg.registerHeld(lease)
const undefer = reg.deferSigint(lease)
process.on('exit', (c) => ev('exit ' + c))
const kill = (sig, ms) => setTimeout(() => process.kill(process.pid, sig), ms)
const mode = ${JSON.stringify(mode)}
if (mode === 'owner') {
  process.on('SIGINT', () => ev('owner handled'))
  kill('SIGINT', 20)
  setTimeout(() => { undefer(); lease.release('finally') }, 200)
} else if (mode === 'noowner') {
  kill('SIGINT', 20)
  setTimeout(() => ev('survived'), 200)
} else if (mode === 'double') {
  let n = 0
  process.on('SIGINT', () => { if (++n === 2) { lease.release('second'); process.exit(130) } })
  kill('SIGINT', 20); kill('SIGINT', 80)
  setTimeout(() => ev('survived'), 400)
} else if (mode === 'term') {
  process.on('SIGINT', () => {})
  kill('SIGTERM', 20)
  setTimeout(() => ev('survived'), 200)
} else if (mode === 'early') {
  process.on('SIGINT', () => ev('owner handled'))
  undefer(); lease.release('early')
  ev('deferred ' + reg.deferred.size)
  kill('SIGINT', 20)
  setTimeout(() => {}, 100)
}
`
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 15000 })
  return { status: r.status, signal: r.signal, events: r.stderr.split('\n').filter(Boolean) }
}
const releases = (r) => r.events.filter((e) => e.startsWith('released'))

// The child-process cases send real signals; on Windows process.kill(pid, 'SIGINT') ends the child without running handlers.
const realSignals = it.skipIf(process.platform === 'win32')

describe('lease registry and SIGINT deferral', () => {
  realSignals('with an owner handler, one Ctrl-C leaves the release to the owner (once, in its finally)', () => {
    const r = child('owner')
    expect(r.events).toContain('owner handled')
    expect(releases(r)).toEqual(['released:finally'])
  })

  realSignals('with no owner handler the lease is released on the signal, and the process still dies by it', () => {
    const r = child('noowner')
    expect(releases(r)).toEqual(['released:signal'])
    expect(r.events).not.toContain('survived')
    expect(r.signal).toBe('SIGINT')
  })

  realSignals('a second Ctrl-C handled by the owner releases once', () => {
    const r = child('double')
    expect(releases(r)).toEqual(['released:second'])
    expect(r.status).toBe(130)
  })

  realSignals('SIGTERM releases a deferred lease', () => {
    const r = child('term')
    expect(releases(r)).toEqual(['released:signal'])
  })

  realSignals('a released lease is no longer deferred, and a later Ctrl-C does not release it again', () => {
    const r = child('early')
    expect(r.events).toContain('deferred 0')
    expect(releases(r)).toEqual(['released:early'])
  })

  it('releasing a deferred lease removes it from the deferred set', () => {
    const lease = {
      record: { holder: { childPids: [] } },
      release() {
        if (lease._onRelease) lease._onRelease()
      },
    }
    registry.registerHeld(lease)
    registry.deferSigint(lease)
    expect(registry.deferred.has(lease)).toBe(true)
    lease.release()
    expect(registry.deferred.has(lease)).toBe(false)
    expect(registry.held.has(lease)).toBe(false)
  })
})
