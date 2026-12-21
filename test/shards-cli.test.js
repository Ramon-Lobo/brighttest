import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import cli from '../lib/shards-cli.js'
import { loadConfig } from '../lib/config.js'

const dirs = []
afterEach(() => {
  vi.restoreAllMocks()
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true })
})

// A project with one spec file, so a sharded run has nothing to split.
function oneSpecConfig(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-shcli-'))
  dirs.push(dir)
  fs.cpSync(path.join(import.meta.dirname, 'fixtures', 'sample-project'), dir, { recursive: true })
  fs.rmSync(path.join(dir, 'source', 'tests', 'Widget.spec.bs'))
  fs.writeFileSync(
    path.join(dir, 'brighttest.json'),
    JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(dir, 'brighttest.json'), 'utf8')), ...extra }),
  )
  return loadConfig(dir, null)
}

const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {})

describe('shards-cli prepare: the paths that never start a shard', () => {
  it('runs in one process when no shard count is set anywhere', async () => {
    expect(await cli.prepare({}, {}, [])).toBeUndefined()
    expect(await cli.prepare({ shards: null }, {}, [])).toBeUndefined()
  })
  it('runs in one process for --shards 1', async () => {
    expect(await cli.prepare({}, { shards: '1' }, [])).toBeUndefined()
  })
  it('exits 2 for a bad value and names the flag', async () => {
    const err = quiet()
    expect(await cli.prepare({}, { shards: 'x' }, [])).toBe(2)
    expect(err.mock.calls[0][0]).toContain('--shards')
  })
  it('names the config key when the bad value comes from brighttest.json', async () => {
    const err = quiet()
    expect(await cli.prepare({ shards: 'x' }, {}, [])).toBe(2)
    expect(err.mock.calls[0][0]).toContain('shards (brighttest.json)')
  })
  it('exits 2 for --shards with --device or --cross-check, but ignores the config key there', async () => {
    const err = quiet()
    expect(await cli.prepare({}, { shards: '2', device: true }, [])).toBe(2)
    expect(await cli.prepare({}, { shards: '2', crossCheck: true }, [])).toBe(2)
    expect(err.mock.calls[0][0]).toContain('headless lanes only')
    expect(await cli.prepare({ shards: 2 }, { device: true }, [])).toBeUndefined()
  })
  it('exits 2 for --net-record with --shards', async () => {
    const err = quiet()
    expect(await cli.prepare({}, { shards: '2', netRecord: true }, [])).toBe(2)
    expect(err.mock.calls[0][0]).toContain('--net-record')
  })
  it('exits 2 for an unreadable shard plan instead of running the whole suite', async () => {
    const err = quiet()
    expect(await cli.prepare({}, { shardPlan: '/no/such/plan.json', shardIndex: '0' }, [])).toBe(2)
    expect(err).toHaveBeenCalled()
  })
  it('runs in one process, and says why, when there is only one spec file to split', async () => {
    const err = quiet()
    expect(await cli.prepare(oneSpecConfig(), { shards: '2' }, [])).toBeUndefined()
    expect(err.mock.calls.join('')).toContain('1 spec file(s) found; running in one process')
  })
  it('--shards auto never starts shards for one spec file', async () => {
    quiet()
    expect(await cli.prepare(oneSpecConfig(), { shards: 'auto', coverage: true }, [])).toBeUndefined()
  })
  it('exits 2 for malformed shardGroups', async () => {
    const err = quiet()
    expect(await cli.prepare(oneSpecConfig({ shardGroups: 'nope' }), { shards: '2' }, [])).toBe(2)
    expect(err).toHaveBeenCalled()
  })
})
