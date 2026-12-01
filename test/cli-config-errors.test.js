import { describe, it, expect, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const CLI = path.join(__dirname, '..', 'bin', 'cli.js')
const dirs = []
function project(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-cfgerr-'))
  dirs.push(d)
  for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(d, n), c)
  return d
}
function cli(cwd, args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', timeout: 30000 })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
})

const bad = project({ 'brighttest.json': '{ not json' })
const good = project({ 'brighttest.json': '{}', 'x.flow': 'x' })

// Each entry runs a command whose config load comes before any device resolution.
const COMMANDS = [
  ['instrument build', ['instrument', 'build']],
  ['e2e lint', ['e2e', 'lint', 'x.flow']],
  ['e2e run', ['e2e', 'x.flow']],
  ['device status', ['device', 'status']],
  ['doctor --engines', ['doctor', '--engines']],
]

describe('bad config gives a typed one-line message, not a stack', () => {
  for (const [name, args] of COMMANDS) {
    it(`${name}: invalid brighttest.json`, () => {
      const r = cli(bad, args)
      expect(r.code).toBe(2)
      expect(r.out).toMatch(/^\[brighttest\] .*brighttest\.json is not valid JSON/m)
      expect(r.out).not.toMatch(/ {4}at /)
    })
  }
  for (const [name, args] of COMMANDS.slice(0, 1)) {
    it(`${name}: missing --config path`, () => {
      const r = cli(good, [...args, '--config', 'nope.json'])
      expect(r.code).toBe(2)
      expect(r.out).toContain('config file not found: nope.json')
      expect(r.out).not.toMatch(/ {4}at /)
    })
  }
})
