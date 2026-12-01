import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { parseFlags, exitAfterFlush } = require('../lib/cli-parse')

const spec = {
  host: { flags: ['--host'], type: 'string' },
  timeout: { flags: ['--timeout'], type: 'int' },
  tag: { flags: ['--tag', '-t'], type: 'string', repeatable: true },
  lcov: { flags: ['--lcov'], type: 'string', optionalValue: true },
  force: { flags: ['--force', '-f'], type: 'boolean' },
}

describe('parseFlags', () => {
  it('accepts the space form and the equals form', () => {
    expect(parseFlags(spec, ['--host', 'a', '--timeout=5']).values).toEqual({ host: 'a', timeout: 5 })
  })

  it('collects repeatable flags and aliases', () => {
    expect(parseFlags(spec, ['-t', 'a', '--tag=b', '-f']).values).toEqual({ tag: ['a', 'b'], force: true })
  })

  it('returns positionals, and everything after -- is positional', () => {
    const r = parseFlags(spec, ['one', '--force', '--', '--host', 'x'])
    expect(r.positionals).toEqual(['one', '--host', 'x'])
    expect(r.values).toEqual({ force: true })
  })

  it('rejects an unknown flag with a did-you-mean hint', () => {
    const r = parseFlags(spec, ['--hots', 'a'])
    expect(r.errors[0]).toBe('unknown option "--hots" (did you mean "--host"?)')
  })

  it('rejects an unknown flag with no close candidate without a hint', () => {
    expect(parseFlags(spec, ['--zzzzzzzz']).errors).toEqual(['unknown option "--zzzzzzzz"'])
  })

  it('reports a value flag with no value', () => {
    expect(parseFlags(spec, ['--host']).errors).toEqual(['--host needs a value'])
    expect(parseFlags(spec, ['--host', '--force']).errors).toEqual(['--host needs a value'])
  })

  it('reports a non-whole-number int', () => {
    expect(parseFlags(spec, ['--timeout', 'x']).errors).toEqual(['--timeout needs a whole number, got "x"'])
  })

  it('rejects a value on a boolean flag', () => {
    expect(parseFlags(spec, ['--force=yes']).errors).toEqual(['--force is a flag and takes no value'])
  })

  it('takes an optional value only when the next token is not a flag', () => {
    expect(parseFlags(spec, ['--lcov', 'out.info']).values.lcov).toBe('out.info')
    expect(parseFlags(spec, ['--lcov', '--force']).values).toEqual({ lcov: true, force: true })
    expect(parseFlags(spec, ['--lcov']).values.lcov).toBe(true)
  })
})

describe('exitAfterFlush', () => {
  const stream = () => {
    const s = { calls: 0 }
    s.write = (_c, cb) => {
      s.calls++
      setImmediate(cb)
    }
    return s
  }

  it('exits with the code only after both streams drained', async () => {
    const proc = {
      stdout: stream(),
      stderr: stream(),
      exit: (c) => {
        proc.exited = c
      },
    }
    exitAfterFlush(3, proc)
    expect(proc.exited).toBeUndefined()
    await new Promise((r) => setTimeout(r, 50))
    expect(proc.exited).toBe(3)
    expect(proc.stdout.calls).toBe(1)
    expect(proc.stderr.calls).toBe(1)
  })

  it('exits once even when a stream never drains (bounded wait)', async () => {
    const stuck = { write: () => {} }
    let exits = 0
    const proc = {
      stdout: stuck,
      stderr: stream(),
      exit: () => {
        exits++
      },
    }
    exitAfterFlush(0, proc)
    expect(exits).toBe(0)
    await new Promise((r) => setTimeout(r, require('../lib/cli-parse').FLUSH_TIMEOUT_MS + 300))
    expect(exits).toBe(1)
  })
})
