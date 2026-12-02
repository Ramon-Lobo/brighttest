import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const CLI = path.resolve(__dirname, '..', 'bin', 'cli.js')

const validMap = (name, extra = {}) => ({
  schema: 'brighttest-screen/v1',
  name,
  description: 'Generated panel',
  provenance: { author: 'agent', createdFrom: 'components/panel.brs', date: '2026-12-02' },
  match: { present: [`${name}A`, `${name}B`] },
  edges: [
    { from: `${name}A`, key: 'Down', to: `${name}B`, ref: 'components/panel.brs:4' },
    { from: `${name}B`, key: 'Up', to: `${name}A` },
  ],
  ...extra,
})

// small deterministic generator (fixed seeds, no Math.random)
function rng(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 2 ** 32
  }
}
const KEYS = ['Up', 'Down', 'Left', 'Right']
function generated(seed) {
  const r = rng(seed)
  const name = `gen-${seed}`
  const refs = Array.from({ length: 2 + Math.floor(r() * 4) }, (_, i) => `n${i}`)
  const edges = refs.map((from, i) => ({
    from,
    key: KEYS[Math.floor(r() * 4)],
    to: refs[(i + 1) % refs.length],
    note: `step ${i}`,
  }))
  return { schema: 'brighttest-screen/v1', name, match: { present: [refs[0]] }, edges }
}

let dir
const write = (name, doc, raw) => {
  const f = path.join(dir, `${name}.screen.json`)
  fs.writeFileSync(f, raw ?? JSON.stringify(doc, null, 2))
  return f
}
const run = (args, cwd = dir) => {
  const env = { ...process.env }
  delete env.ROKU_PASSWORD
  const r = spawnSync(process.execPath, [CLI, 'e2e', 'screens', ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 30000,
  })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'screens-cli-')))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('e2e screens check: exit codes', () => {
  it('exits 0 on a valid directory and prints a summary', () => {
    write('alpha', validMap('alpha'))
    write('beta', validMap('beta'))
    const r = run(['check', dir])
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/ok: 2 valid maps, 0 errors/)
  })

  it('defaults to flows/screens under the working directory', () => {
    fs.mkdirSync(path.join(dir, 'flows', 'screens'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'flows', 'screens', 'alpha.screen.json'), JSON.stringify(validMap('alpha')))
    expect(run(['check']).code).toBe(0)
    expect(run(['check']).out).toMatch(/1 valid map,/)
  })

  it('accepts file arguments and a directory argument alike', () => {
    const a = write('alpha', validMap('alpha'))
    write('beta', validMap('beta', { name: 'beta' }), '{ nope')
    expect(run(['check', a]).code).toBe(0)
    expect(run(['check', dir]).code).toBe(3)
  })

  const broken = {
    S1: (n) => [n, null, '{ not json'],
    S5: (n) => [n, { ...validMap(n), edges: [{ from: 'x', key: 'Sideways', to: 'y' }] }],
    S12: (n) => [n, { ...validMap(n), description: 'bad \u001b[31m text' }],
    S3: (n) => [n, { ...validMap(n), extra: 1 }],
  }
  for (const [rule, mk] of Object.entries(broken)) {
    it(`exits 3 and names ${rule} on a broken map`, () => {
      write('good', validMap('good'))
      const [n, doc, raw] = mk('bad')
      write(n, doc, raw)
      const r = run(['check', dir])
      expect(r.code).toBe(3)
      expect(r.out).toContain(rule)
      expect(r.out).toMatch(new RegExp(`^bad\\.screen\\.json#(/[^:]*)?: error ${rule}`, 'm'))
    })
  }

  it('exits 2 on usage errors', () => {
    expect(run([]).code).toBe(2)
    expect(run([]).err).toContain('needs an action')
    expect(run(['learn']).code).toBe(2)
    expect(run(['learn']).err).toContain('unknown action "learn"')
    expect(run(['check', '--host', '1.2.3.4']).code).toBe(2)
    expect(run(['check', '--bogus']).code).toBe(2)
    expect(run(['check', path.join(dir, 'nope')]).code).toBe(2)
    expect(run(['check']).code).toBe(2) // default library missing
    expect(run(['check', '--json=1']).code).toBe(2)
  })

  it('prints help with exit 0', () => {
    const r = run(['--help'])
    expect(r.code).toBe(0)
    expect(r.out).toContain('e2e screens check')
  })

  it('warnings do not fail the run', () => {
    write('alpha', validMap('alpha', { edges: [{ from: 'alphaA', key: 'Left', to: { screen: 'elsewhere' } }] }))
    const r = run(['check', dir])
    expect(r.code).toBe(0)
    expect(r.out).toContain('warning W1')
  })
})

describe('e2e screens check: --json', () => {
  it('has a stable shape with pointers', () => {
    write('bad', { ...validMap('bad'), description: 'x\u0007y' })
    const r = run(['check', dir, '--json'])
    expect(r.code).toBe(3)
    const j = JSON.parse(r.out)
    expect(Object.keys(j)).toEqual(['ok', 'maps', 'errors', 'warnings'])
    expect(j.ok).toBe(false)
    expect(j.maps).toBe(0)
    expect(j.errors[0]).toEqual({
      severity: 'error',
      rule: 'S12',
      file: 'bad.screen.json',
      pointer: '/description',
      message: expect.any(String),
    })
  })

  it('reports ok on a valid library', () => {
    write('alpha', validMap('alpha'))
    const j = JSON.parse(run(['check', dir, '--json']).out)
    expect(j).toEqual({ ok: true, maps: 1, errors: [], warnings: [] })
  })
})

describe('e2e screens check: generated maps', () => {
  const seeds = [1, 2, 3, 7, 42, 99, 1234, 20261202]
  it('exits 0 on valid generated maps with identical output twice', () => {
    for (const s of seeds) write(`gen-${s}`, generated(s))
    const a = run(['check', dir])
    expect(a.code).toBe(0)
    expect(run(['check', dir]).out).toBe(a.out)
    expect(run(['check', dir, '--json']).out).toBe(run(['check', dir, '--json']).out)
  })

  const mutations = [
    ['/schema', (d) => (d.schema = 'brighttest-screen/v9')],
    ['/name', (d) => (d.name = 'Not A Slug')],
    ['/match/present', (d) => (d.match.present = [])],
    ['/edges/0/key', (d) => (d.edges[0].key = 'Diagonal')],
    ['/edges/0/extra', (d) => (d.edges[0].extra = true)],
    ['/edges/0/note', (d) => (d.edges[0].note = 'bell \u0007')],
    ['/edges', (d) => (d.edges = 'none')],
  ]
  for (const [pointer, mutate] of mutations) {
    it(`a single mutation at ${pointer} exits 3 and names it`, () => {
      for (const s of seeds) {
        const d = generated(s)
        mutate(d)
        write(`gen-${s}`, d)
        const r = run(['check', dir, '--json'])
        expect(r.code).toBe(3)
        expect(JSON.parse(r.out).errors.map((e) => e.pointer)).toContain(pointer)
        fs.rmSync(path.join(dir, `gen-${s}.screen.json`))
      }
    })
  }
})

describe('e2e screens check: labels, duplicates, empty directories', () => {
  it('labels the text line as file#pointer', () => {
    write('bad', { ...validMap('bad'), description: 'x\u0007y' })
    expect(run(['check', dir]).out).toContain('bad.screen.json#/description: error S12: ')
  })

  it('labels a file the same alone and with an unrelated extra argument', () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'screens-cli-other-'))
    try {
      write('bad', { ...validMap('bad'), extra: 1 })
      fs.writeFileSync(path.join(other, 'fine.screen.json'), JSON.stringify(validMap('fine')))
      const alone = JSON.parse(run(['check', 'bad.screen.json', '--json']).out)
      const both = JSON.parse(run(['check', 'bad.screen.json', other, '--json']).out)
      expect(alone.errors.map((e) => e.file)).toEqual(['bad.screen.json'])
      expect(both.errors).toEqual(alone.errors)
    } finally {
      fs.rmSync(other, { recursive: true, force: true })
    }
  })

  it('labels an absolute path inside the working directory as relative', () => {
    const f = write('bad', { ...validMap('bad'), extra: 1 })
    expect(JSON.parse(run(['check', f, '--json']).out).errors[0].file).toBe('bad.screen.json')
  })

  it('labels a path outside the working directory with its absolute path', () => {
    const f = write('bad', { ...validMap('bad'), extra: 1 })
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'screens-cli-cwd-'))
    try {
      expect(JSON.parse(run(['check', f, '--json'], cwd).out).errors[0].file).toBe(f.split(path.sep).join('/'))
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('counts a file once when it is reached twice', () => {
    const f = write('alpha', validMap('alpha'))
    for (const args of [
      [dir, dir],
      [dir, f],
      [f, f],
      [dir, path.join(dir, '.', 'alpha.screen.json')],
    ]) {
      const r = run(['check', ...args])
      expect(r.code).toBe(0)
      expect(r.out).toMatch(/1 valid map,/)
    }
  })

  it('lists errors in file order whatever the argument order', () => {
    const z = write('z', { ...validMap('z'), extra: 1 })
    const a = write('a', { ...validMap('a'), extra: 1 })
    const text = run(['check', z, a]).out
    expect(text.indexOf('a.screen.json#')).toBeGreaterThanOrEqual(0)
    expect(text.indexOf('a.screen.json#')).toBeLessThan(text.indexOf('z.screen.json#'))
    const j = JSON.parse(run(['check', z, a, '--json']).out)
    expect(j.errors.map((e) => e.file)).toEqual(['a.screen.json', 'z.screen.json'])
  })

  it('treats a directory with no maps as an error (exit 3)', () => {
    fs.mkdirSync(path.join(dir, 'empty'))
    const r = run(['check', 'empty', '--json'])
    expect(r.code).toBe(3)
    expect(JSON.parse(r.out).errors[0]).toMatchObject({
      rule: 'S1',
      file: 'empty',
      message: 'no screen maps found in empty',
    })
  })
})
