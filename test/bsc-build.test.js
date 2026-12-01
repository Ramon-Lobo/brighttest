import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
const { runBsc, MAX_BUFFER } = createRequire(import.meta.url)('../lib/bsc-build')

describe('runBsc', () => {
  it('returns the full output and ok on success', () => {
    const r = runBsc('c.js', 'b.json', { spawn: () => ({ status: 0, stdout: 'fine', stderr: '' }) })
    expect(r).toMatchObject({ ok: true, stdout: 'fine' })
  })
  it('keeps compiler diagnostics on a non-zero exit', () => {
    const r = runBsc('c.js', 'b.json', { spawn: () => ({ status: 1, stdout: 'x', stderr: 'error BS1001: bad' }) })
    expect(r.ok).toBe(false)
    expect(r.stderr).toContain('error BS1001: bad')
  })
  it('surfaces the spawn error text (output over the buffer limit)', () => {
    let opts
    const r = runBsc('c.js', 'b.json', {
      spawn: (_n, _a, o) => {
        opts = o
        return { status: null, stdout: 'part', stderr: '', error: new Error('spawnSync ENOBUFS') }
      },
    })
    expect(r.ok).toBe(false)
    expect(r.stderr).toContain('build error: spawnSync ENOBUFS')
    expect(opts.maxBuffer).toBe(MAX_BUFFER)
    expect(MAX_BUFFER).toBeGreaterThan(1024 * 1024)
  })
  it('names the signal when the compiler was killed', () => {
    const r = runBsc('c.js', 'b.json', { spawn: () => ({ status: null, signal: 'SIGKILL', stdout: '', stderr: '' }) })
    expect(r.ok).toBe(false)
    expect(r.stderr).toContain('killed by SIGKILL')
  })
})
