import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { parseStudioArgs } = require('../bin/cli')
const { pickHost, mergeChoices } = require('../lib/studio/host-picker')

const cached = [
  { host: '192.0.2.1', name: 'Den', hasPassword: true },
  { host: '192.0.2.2', name: 'Lab' },
]
const found = [
  { host: '192.0.2.2', name: 'Lab', model: 'Ultra' },
  { host: '192.0.2.3', name: 'Attic', model: 'Express' },
]
const mk = (answers, over = {}) => {
  const lines = []
  const asked = []
  const q = [...answers]
  return {
    lines,
    asked,
    deps: {
      isTTY: true,
      cachedDevices: () => cached,
      discover: async () => found,
      ask: async (p) => {
        asked.push(p)
        return q.shift()
      },
      out: (s) => lines.push(s),
      ...over,
    },
  }
}

describe('parseStudioArgs bare --host', () => {
  it('is the picker request, not an error', () => {
    expect(parseStudioArgs(['--host'])).toMatchObject({ pickHost: true, host: null })
    expect(parseStudioArgs(['--host', '--open'])).toMatchObject({ pickHost: true, host: null, open: true })
    expect(parseStudioArgs(['--host='])).toMatchObject({ pickHost: true, host: null })
  })
  it('a value still wins', () => {
    expect(parseStudioArgs(['--host', '192.0.2.9'])).toMatchObject({ pickHost: false, host: '192.0.2.9' })
    expect(parseStudioArgs(['--host=192.0.2.9'])).toMatchObject({ pickHost: false, host: '192.0.2.9' })
    expect(parseStudioArgs([]).pickHost).toBe(false)
  })
})

describe('pickHost', () => {
  it('merges cached and found, cached label wins, no duplicates', () => {
    const l = mergeChoices(cached, found)
    expect(l.map((d) => [d.host, d.source])).toEqual([
      ['192.0.2.1', 'cached'],
      ['192.0.2.2', 'cached'],
      ['192.0.2.3', 'found'],
    ])
    expect(l[1].model).toBe('Ultra')
  })
  it('lists name, model, ip, source and a last "Start without a device" entry', async () => {
    const { lines, deps } = mk(['3'])
    const r = await pickHost(deps)
    expect(r.host).toBe('192.0.2.3')
    expect(lines.join('\n')).toContain('3. Attic  ·  Express  ·  192.0.2.3  ·  found')
    expect(lines.join('\n')).toContain('1. Den  ·  ?  ·  192.0.2.1  ·  cached')
    expect(lines.join('\n')).toContain('4. Start without a device')
  })
  it('choosing the last entry, or empty input, starts without a device', async () => {
    expect((await pickHost(mk(['4']).deps)).host).toBeNull()
    expect((await pickHost(mk(['']).deps)).host).toBeNull()
  })
  it('re-asks on a bad answer', async () => {
    const { deps, asked } = mk(['x', '9', '1'])
    expect((await pickHost(deps)).host).toBe('192.0.2.1')
    expect(asked).toHaveLength(3)
  })
  it('discovery failure or hang still shows the cached devices', async () => {
    const { lines, deps } = mk(['1'], {
      discover: async () => {
        throw new Error('no network')
      },
    })
    expect((await pickHost(deps)).host).toBe('192.0.2.1')
    expect(lines.join('\n')).not.toContain('found')
  })
  it('non-TTY: no prompt, no discovery, one explanatory line, no device', async () => {
    let discovered = false
    const { lines, deps, asked } = mk([], {
      isTTY: false,
      discover: async () => {
        discovered = true
        return []
      },
    })
    expect((await pickHost(deps)).host).toBeNull()
    expect(asked).toHaveLength(0)
    expect(discovered).toBe(false)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/starting without a device/)
  })
  it('Ctrl-C from the prompt propagates as ABORT', async () => {
    const { deps } = mk([], {
      ask: async () => {
        const e = new Error('aborted')
        e.code = 'ABORT'
        throw e
      },
    })
    await expect(pickHost(deps)).rejects.toMatchObject({ code: 'ABORT' })
  })
  it('never prints a password', async () => {
    const { lines, deps } = mk(['4'], { cachedDevices: () => [{ host: '192.0.2.1', name: 'Den', password: 'sekret' }] })
    await pickHost(deps)
    expect(lines.join('\n')).not.toContain('sekret')
  })
})

describe('studio --simulator with bare --host', () => {
  it('exits 2', () => {
    const r = require('node:child_process').spawnSync(
      process.execPath,
      [require('node:path').resolve(__dirname, '..', 'bin', 'cli.js'), 'studio', '--simulator', '--host'],
      { encoding: 'utf8', timeout: 20000 },
    )
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('--simulator cannot be combined with --host')
  })
})
