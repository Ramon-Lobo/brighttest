import { describe, it, expect } from 'vitest'
import cfgmod from '../lib/config.js'
import jr from '../lib/ts-lane.js'

const { resolveTsConfig, ConfigError } = cfgmod

describe('resolveTsConfig', () => {
  it('gives the defaults when the block is absent', () => {
    expect(resolveTsConfig({})).toMatchObject({
      projectDir: null,
      node: 'node',
      command: null,
      args: [],
      timeoutSec: 600,
    })
  })
  it('keeps what is set and fills the rest', () => {
    const t = resolveTsConfig({ ts: { projectDir: '..', command: ['pnpm', 'exec', 'jest'], timeoutSec: 5 } })
    expect(t).toMatchObject({ projectDir: '..', command: ['pnpm', 'exec', 'jest'], timeoutSec: 5, node: 'node' })
  })
  it.each([
    [{ ts: 'x' }, /ts must be an object/],
    [{ ts: { nope: 1 } }, /ts\.nope is not a known setting/],
    [{ ts: { timeoutSec: 0 } }, /ts\.timeoutSec/],
    [{ ts: { timeoutSec: '5' } }, /ts\.timeoutSec/],
    [{ ts: { command: [] } }, /ts\.command/],
    [{ ts: { command: ['a', ''] } }, /ts\.command/],
    [{ ts: { args: 'x' } }, /ts\.args/],
    [{ ts: { node: '' } }, /ts\.node/],
    [{ ts: { projectDir: 3 } }, /ts\.projectDir/],
    [{ ts: { device: { jestConfig: 4 } } }, /ts\.device\.jestConfig/],
  ])('rejects %j', (cfg, msg) => {
    expect(() => resolveTsConfig(cfg)).toThrow(ConfigError)
    expect(() => resolveTsConfig(cfg)).toThrow(msg)
  })
})

describe('jestArgs', () => {
  it('puts the project args first, then the lane flags, then the pass-through args', () => {
    const ts = resolveTsConfig({ ts: { args: ['--ci'], jestConfig: 'j.mjs' } })
    expect(jr.jestArgs({ ts, extra: ['-t', 'x'], resultsFile: '/r.json', coverageDir: '/c' })).toEqual([
      '--config',
      'j.mjs',
      '--ci',
      '--json',
      '--outputFile',
      '/r.json',
      '--coverage',
      '--coverageDirectory',
      '/c',
      '-t',
      'x',
    ])
  })
})
