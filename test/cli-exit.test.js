import { describe, it, expect, vi, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import path from 'node:path'
const require = createRequire(import.meta.url)
const { run } = require('../bin/cli.js')
const { spawn } = require('node:child_process')
const CLI = path.join(__dirname, '..', 'bin', 'cli.js')

afterEach(() => vi.restoreAllMocks())

// run(argv) returns the exit code and never exits the process: no spawn, no device, no network.
async function code(argv) {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
    throw new Error('process.exit called')
  })
  const c = await run(argv)
  expect(exit).not.toHaveBeenCalled()
  return c
}

describe('run(argv) returns the exit code', () => {
  it.each([
    [['--version'], 0],
    [['--help'], 0],
    [['--bogus'], 2],
    [['init', '--help'], 0],
    [['init', '--bogus'], 2],
    [['skills', '--help'], 0],
    [['skills', '--bogus'], 2],
    [['net'], 2],
    [['net', '--help'], 0],
    [['net', 'token'], 2],
    [['doctor', '--help'], 0],
    [['doctor', '--bogus'], 2],
    [['setup', '--help'], 0],
    [['setup', '--bogus'], 2],
    [['devices', '--help'], 0],
    [['mcp', 'extra'], 2],
    [['instrument'], 2],
    [['instrument', 'verify'], 2],
    [['e2e', '--help'], 0],
    [['e2e', 'stamp'], 2],
    [['e2e', 'lint'], 2],
    [['studio', '--help'], 0],
    [['studio', '--simulator=x'], 2],
    [['device'], 2],
    [['device', '--help'], 0],
  ])('%j -> %i', async (argv, expected) => {
    expect(await code(argv)).toBe(expected)
  })
})

describe('piped output', () => {
  it('prints the complete help when stdout is a pipe', async () => {
    const child = spawn(process.execPath, [CLI, '--help'], { stdio: ['ignore', 'pipe', 'pipe'] })
    const guard = setTimeout(() => child.kill('SIGKILL'), 60000)
    let out = ''
    child.stdout.on('data', (d) => {
      out += d
    })
    const exitCode = await new Promise((resolve) => child.on('close', resolve))
    clearTimeout(guard)
    child.kill()
    expect(exitCode).toBe(0)
    expect(out).toContain('brighttest — unified BrightScript test runner')
    expect(out.trimEnd().endsWith('"testsFilePattern": "**/*.spec.bs", "stagingDir": ".brighttest" }')).toBe(true)
  })
})
