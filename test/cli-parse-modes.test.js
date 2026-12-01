import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { parseFlags } = require('../lib/cli-parse')
const cli = require('../bin/cli.js')

const spec = {
  host: { flags: ['--host'], type: 'string' },
  keep: { flags: ['--keepalive'], type: 'string', optionalValue: /^\d+$/ },
  json: { flags: ['--json'], type: 'boolean' },
}

describe('parseFlags unknown-option modes', () => {
  it('collect: unknown flags and a missing value go to unknown, not errors', () => {
    const r = parseFlags(spec, ['--bogus', '--host'], { onUnknown: 'collect' })
    expect(r.unknown).toEqual(['--bogus', '--host (needs a value)'])
    expect(r.errors).toEqual([])
  })
  it('warn: the value of an unknown space-form flag is skipped unless skipValue says it is a positional', () => {
    const opts = { onUnknown: 'warn', skipValue: (n) => !n.endsWith('.yaml') }
    expect(parseFlags(spec, ['--foo', 'bar', 'a.yaml'], opts)).toMatchObject({
      unknown: ['--foo'],
      positionals: ['a.yaml'],
    })
    expect(parseFlags(spec, ['--foo', 'a.yaml'], opts)).toMatchObject({ unknown: ['--foo'], positionals: ['a.yaml'] })
    expect(parseFlags(spec, ['--foo=bar', 'x'], opts)).toMatchObject({ unknown: ['--foo=bar'], positionals: ['x'] })
  })
  it('error mode is the default and still rejects', () => {
    expect(parseFlags(spec, ['--bogus']).errors).toHaveLength(1)
  })
  it('an optionalValue regex only takes a matching next token', () => {
    expect(parseFlags(spec, ['--keepalive', '90']).values.keep).toBe('90')
    expect(parseFlags(spec, ['--keepalive', 'x']).values.keep).toBe(true)
    expect(parseFlags(spec, ['--keepalive', 'x']).positionals).toEqual(['x'])
    expect(parseFlags(spec, ['--keepalive=7']).values.keep).toBe('7')
  })
})

describe('converted command parsers keep both value forms', () => {
  it('device and instrument accept --wait 5m and --wait=5m', () => {
    expect(cli.parseDeviceArgs(['with', '--wait', '5m', '--', 'x']).wait).toBe('5m')
    expect(cli.parseDeviceArgs(['with', '--wait=5m', '--', 'x']).wait).toBe('5m')
    expect(cli.parseInstrumentArgs(['build', '--wait', '5m']).wait).toBe('5m')
    expect(cli.parseInstrumentArgs(['build', '--wait=5m']).wait).toBe('5m')
    expect(cli.parseInstrumentArgs(['build', '--wait=5m']).unknown).toEqual([])
  })
  it('device keeps the command after -- and collects stray tokens as unknown', () => {
    expect(cli.parseDeviceArgs(['with', '--as', 'a', '--', 'ls', '--bogus'])).toMatchObject({
      cmd: ['ls', '--bogus'],
      unknown: [],
      as: 'a',
    })
    expect(cli.parseDeviceArgs(['with', 'stray']).unknown).toEqual(['stray'])
    expect(cli.parseDeviceArgs(['watch', '--interval']).interval).toBe('')
    expect(cli.parseDeviceArgs(['log', '--tail=x']).tailRaw).toBe('x')
  })
  it('instrument takes the verify target and flags a second positional', () => {
    expect(cli.parseInstrumentArgs(['verify', 'a.zip', 'b.zip'])).toMatchObject({ target: 'a.zip', unknown: ['b.zip'] })
    expect(cli.parseInstrumentArgs(['build', '--strict', '--no-strict']).strict).toBe(false)
  })
  it('e2e: the action is only the first token; a flag missing its value is reported', () => {
    expect(cli.parseE2eArgs(['inspect', '--id=x', '--index', '2', '--focused'])).toMatchObject({
      e2eAction: 'inspect',
      sel: { id: 'x', index: 2, focused: true },
    })
    expect(cli.parseE2eArgs(['run', '--video', '--no-lease', 'a.yaml'])).toMatchObject({
      video: 'mp4',
      noLease: true,
      flows: ['a.yaml'],
    })
    expect(cli.parseE2eArgs(['run', '--content-id', 'a, b', '--timeout=5'])).toMatchObject({
      contentIds: ['a', 'b'],
      timeout: 5,
    })
    expect(cli.parseE2eArgs(['run', '--host']).parseErrors).toEqual(['--host needs a value'])
  })
  it('studio: bare --host picks, a value sets it, unknown flags are errors', () => {
    expect(cli.parseStudioArgs(['--host', '--open'])).toMatchObject({ pickHost: true, open: true })
    expect(cli.parseStudioArgs(['--port=8800', '--flows-dir', 'f'])).toMatchObject({
      port: 8800,
      flowsDir: 'f',
      errors: [],
    })
    expect(cli.parseStudioArgs(['--simulater']).errors).toHaveLength(1)
  })
})
