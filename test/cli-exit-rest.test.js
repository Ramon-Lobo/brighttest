import { describe, it, expect, vi, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import path from 'node:path'
const require = createRequire(import.meta.url)
const { run } = require('../bin/cli.js')
const { spawn } = require('node:child_process')
const CLI = path.join(__dirname, '..', 'bin', 'cli.js')

afterEach(() => vi.restoreAllMocks())

describe('run(argv) for device, instrument, e2e and studio', () => {
  it.each([
    [['instrument', 'build', '--bogus'], 2],
    [['instrument', 'build', '--out'], 2],
    [['e2e', 'run', '--host'], 2],
    [['studio', '--simulater'], 2],
    [['studio', '--port'], 2],
    [['device', 'nope'], 2],
  ])('%j -> %i', async (argv, expected) => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called')
    })
    expect(await run(argv)).toBe(expected)
    expect(exit).not.toHaveBeenCalled()
  })
})

describe('piped output of a no-device command', () => {
  it('writes the whole device usage to a pipe before exiting 2', async () => {
    const child = spawn(process.execPath, [CLI, 'device'], { stdio: ['ignore', 'pipe', 'pipe'] })
    const guard = setTimeout(() => child.kill('SIGKILL'), 60000)
    let out = ''
    child.stdout.on('data', (d) => {
      out += d
    })
    const exitCode = await new Promise((resolve) => child.on('close', resolve))
    clearTimeout(guard)
    child.kill()
    expect(exitCode).toBe(2)
    expect(out).toContain('brighttest device — share one Roku safely')
    expect(out.trimEnd().endsWith('2 usage.')).toBe(true)
  })
})
