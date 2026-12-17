import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const cli = path.join(__dirname, '..', 'bin', 'cli.js')
const spawnCli = (args, cwd) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 60000 })

let tmp
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-cfgerr-')))
  fs.mkdirSync(path.join(tmp, 'source'))
  fs.writeFileSync(path.join(tmp, 'manifest'), 'title=x\n')
  fs.writeFileSync(path.join(tmp, 'source', 'main.brs'), 'sub main()\nend sub\n')
  fs.writeFileSync(path.join(tmp, 'brighttest.json'), JSON.stringify({ testsFilePattern: 'nomatch/**/*.spec.bs' }))
})
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

describe('testsFilePattern errors at the CLI', () => {
  it('a pattern matching no file prints one line and exits 2 without a stack trace', () => {
    const r = spawnCli([], tmp)
    expect(r.status).toBe(2)
    const lines = r.stderr.split('\n').filter((l) => l.trim())
    const errLines = lines.filter((l) => l.includes('testsFilePattern'))
    expect(errLines).toHaveLength(1)
    expect(errLines[0]).toMatch(
      /^brighttest: testsFilePattern "nomatch\/\*\*\/\*\.spec\.bs" matches no \.bs\/\.brs file/,
    )
    expect(r.stderr).not.toMatch(/^\s+at /m)
    expect(r.stderr).not.toContain('ConfigError')
    expect(fs.existsSync(path.join(tmp, '.brighttest', 'out'))).toBe(false)
  })

  it('--help says testsFilePattern applies to every lane', () => {
    const r = spawnCli(['--help'], tmp)
    expect(r.status).toBe(0)
    expect(r.stdout.replace(/\s+/g, ' ')).toContain(
      'testsFilePattern selects which spec files run on every lane (headless, device, cross-check, e2e), as a glob relative to rootDir or an absolute path',
    )
  })
})
