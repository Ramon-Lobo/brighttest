import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const cli = path.join(__dirname, '..', 'bin', 'cli.js')
const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-studio-flags-'))
const bt = (args) => {
  const r = spawnSync(process.execPath, [cli, ...args], {
    cwd: proj,
    encoding: 'utf8',
    timeout: 20000,
    env: { PATH: process.env.PATH, HOME: proj, BRIGHTTEST_LEASE_DIR: path.join(proj, 'leases') },
  })
  return { code: r.status, err: r.stderr, out: r.stdout }
}

describe('--studio flag refusals (exit 2 before any work)', () => {
  it.each([
    [['state', 'get', '--studio', '--wait', '5s'], /--wait does not apply with --studio/],
    [['state', 'get', '--studio', '--as', 'x'], /--as does not apply with --studio/],
    [['state', 'get', '--studio-url', 'http://127.0.0.1:8700', '--purpose', 'x'], /--purpose does not apply/],
    [['state', 'set', '--studio'], /never goes through Studio/],
    [['state', 'snapshot', '--studio'], /never goes through Studio/],
    [['net', 'list', '--studio', '--wait', '5s'], /--wait does not apply with --studio/],
    [['net', 'list', '--studio', '--as', 'x'], /--as does not apply/],
    [['net', 'list', '--studio', '--purpose', 'x'], /--purpose does not apply/],
    [['net', 'list', 'cap.ndjson', '--studio'], /exclusive/],
    [['net', 'capture', '--studio'], /--studio is only for net list/],
    [['net', 'show', 'cap.ndjson', '1', '--studio'], /--studio is only for net list/],
    [['net', 'token', '--studio', '--ensure'], /--studio is only for net list/],
    [['net', 'convert', '--studio-url', 'http://127.0.0.1:8700'], /--studio is only for net list/],
    [['net', 'list', '--host', '192.0.2.1'], /--host does not apply to net list/],
  ])('%j', (args, re) => {
    const r = bt(args)
    expect(r.code).toBe(2)
    expect(r.err).toMatch(re)
  })
  it('a non loopback --studio-url is exit 2', () => {
    for (const args of [
      ['state', 'get', '--studio-url', 'http://192.0.2.5:8700'],
      ['net', 'list', '--studio-url', 'https://127.0.0.1:8700'],
    ]) {
      const r = bt([...args, '--host', '192.0.2.10'])
      expect(r.code).toBe(2)
      expect(r.err).toMatch(/reads only a Studio on this machine/)
    }
  })
  it('--json usage errors are on stdout', () => {
    const r = bt(['state', 'get', '--studio', '--wait', '1s', '--json'])
    expect(r.code).toBe(2)
    expect(JSON.parse(r.out).error.code).toBe('USAGE')
  })
  it('help documents the flags and exit 69', () => {
    expect(bt(['state', '--help']).out).toMatch(/--studio-url[\s\S]*69/)
    expect(bt(['net', '--help']).out).toMatch(/net list --studio[\s\S]*69/)
  })
})
