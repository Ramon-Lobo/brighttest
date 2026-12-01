import { describe, it, expect, vi, afterEach, afterAll } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const require = createRequire(import.meta.url)
const { run } = require('../bin/cli.js')
const { spawn } = require('node:child_process')
const CLI = path.join(__dirname, '..', 'bin', 'cli.js')
const PARSE = path.join(__dirname, '..', 'lib', 'cli-parse.js')

afterEach(() => vi.restoreAllMocks())

const dirs = []
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
})
function badConfigProject() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-oneshot-'))
  dirs.push(d)
  fs.writeFileSync(path.join(d, 'brighttest.json'), '{ not json')
  return d
}

// Spawn with a bounded timeout, collect all piped output, always kill the child.
function collect(args, opts, slowStartMs = 0) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts })
    const guard = setTimeout(() => child.kill('SIGKILL'), 60000)
    let out = ''
    let bytes = 0
    let err = ''
    child.stderr.on('data', (d) => {
      err += d
    })
    child.stdout.pause()
    setTimeout(() => {
      child.stdout.on('data', (d) => {
        bytes += d.length
        out = String(d).slice(-40)
      })
      child.stdout.resume()
    }, slowStartMs)
    child.on('close', (code) => {
      clearTimeout(guard)
      child.kill()
      resolve({ code, bytes, tail: out, err })
    })
  })
}

describe('one-shot commands end through the shared flush helper', () => {
  it.each([[['e2e', 'lint', 'x.flow']], [['instrument', 'build']], [['device', 'status']], [['doctor', '--engines']]])(
    '%j with a bad config returns 2 without calling process.exit',
    async (argv) => {
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(badConfigProject())
      vi.spyOn(console, 'log').mockImplementation(() => {})
      const errs = vi.spyOn(console, 'error').mockImplementation(() => {})
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('process.exit called')
      })
      expect(await run(argv)).toBe(2)
      expect(exit).not.toHaveBeenCalled()
      expect(errs.mock.calls.flat().join('\n')).toMatch(/^\[brighttest\] .*not valid JSON/m)
      cwd.mockRestore()
    },
  )

  it('a bad config in a spawned CLI prints one line and exits 2', async () => {
    const r = await collect([CLI, 'e2e', 'lint', 'x.flow'], { cwd: badConfigProject() })
    expect(r.code).toBe(2)
    expect(r.err).toMatch(/^\[brighttest\] .*not valid JSON/m)
    expect(r.err).not.toMatch(/ {4}at /)
  })

  it('exitAfterFlush delivers a large stdout to a slow pipe reader in full', async () => {
    const total = 8 * 1024 * 1024
    const script =
      `const { exitAfterFlush } = require(${JSON.stringify(PARSE)});` +
      `process.stdout.write('x'.repeat(${total - 4}) + 'END\\n'); exitAfterFlush(3);`
    const r = await collect(['-e', script], {}, 300)
    expect(r.code).toBe(3)
    expect(r.bytes).toBe(total)
    expect(r.tail).toContain('END')
  })
})
