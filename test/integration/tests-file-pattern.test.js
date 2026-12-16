import { describe, it, expect, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { makeEmptyDir, runCli, cleanupTemp } from './helpers.js'

afterAll(cleanupTemp)

// The `init` fixture with a second spec copied from the first: with testsFilePattern naming one file, only that file's
// two tests run; the default pattern runs both files; a pattern that matches nothing is an error.
function project() {
  const dir = makeEmptyDir()
  expect(runCli(dir, ['init']).status).toBe(0)
  const tests = path.join(dir, 'source', 'tests')
  const other = fs
    .readFileSync(path.join(tests, 'Example.spec.bs'), 'utf8')
    .replace('ExampleTests', 'OtherTests')
    .replace('@suite("example")', '@suite("other")')
  fs.writeFileSync(path.join(tests, 'Other.spec.bs'), other)
  return dir
}
const setPattern = (dir, pattern) => {
  const f = path.join(dir, 'brighttest.json')
  const cfg = JSON.parse(fs.readFileSync(f, 'utf8'))
  cfg.testsFilePattern = pattern
  fs.writeFileSync(f, JSON.stringify(cfg))
}

describe('testsFilePattern on the headless lane', () => {
  it('runs only the named spec file', () => {
    const dir = project()
    setPattern(dir, 'source/tests/Example.spec.bs')
    const res = runCli(dir)
    expect(res.output).toContain('2 passed, 0 failed')
    expect(res.status).toBe(0)
  }, 240000)

  it('runs both files under the default pattern', () => {
    const dir = project()
    const res = runCli(dir)
    expect(res.output).toContain('4 passed, 0 failed')
    expect(res.status).toBe(0)
  }, 240000)

  it('fails when the pattern matches no file', () => {
    const dir = project()
    setPattern(dir, 'source/tests/Nope.spec.bs')
    const res = runCli(dir)
    expect(res.status).not.toBe(0)
    expect(res.output).toContain('"source/tests/Nope.spec.bs"')
    expect(res.output).toContain('matches no .bs/.brs file under')
    expect(res.output).not.toMatch(/\d+ passed/)
  }, 240000)
})
