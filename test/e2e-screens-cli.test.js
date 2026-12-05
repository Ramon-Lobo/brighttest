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
    expect(run(['learn']).err).toContain('--yes')
    expect(run(['nope']).err).toContain('unknown action "nope"')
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

// ---- learn --via (fake ECP device, injected lease) ----------------------------------------------------------------

describe('e2e screens learn --via', () => {
  const { createRequire } = require('node:module')
  const screensCli = createRequire(import.meta.url)('../lib/e2e/screens-cli.js')
  const ARROWS = ['Up', 'Down', 'Left', 'Right']

  // Two panes. Select on pane A opens pane B (outer node "tabs-b", three buttons in a column).
  function fakeDevice({ log, failKey = null, info = { firmware: '12.5.0' } } = {}) {
    const panes = {
      a: { outer: 'tabs-a', ids: ['a1', 'a2'] },
      b: { outer: 'tabs-b', ids: ['bx', 'by', 'bz'] },
    }
    const dev = { keys: [], reads: 0, infoCalls: 0, shots: 0, hasPassword: true, pane: 'a', focus: 'a1' }
    dev.screenshot = async () => (dev.shots++, { buffer: Buffer.from('x'), ext: 'png' })
    const xml = () => {
      const p = panes[dev.pane]
      const nodes = p.ids
        .map(
          (id, i) =>
            `<Button name="${id}" bounds="{100, ${100 + i * 100}, 100, 60}" focusable="true" visible="true"${id === dev.focus ? ' focused="true"' : ''}/>`,
        )
        .join('')
      return `<sgnodes><status>OK</status><All_Nodes><MainScene name="scene" bounds="{0, 0, 1920, 1080}" visible="true"><Group name="${p.outer}" bounds="{0, 0, 1920, 1080}" visible="true">${nodes}</Group></MainScene></All_Nodes></sgnodes>`
    }
    dev.ecpGet = async () => {
      dev.reads++
      return { status: 200, text: xml() }
    }
    dev.deviceInfo = async () => (dev.infoCalls++, info)
    dev.activeApp = async () => ({ id: 'dev', home: false })
    dev.keypress = async (key) => {
      if (key === failKey) throw new Error('key refused')
      dev.keys.push(key)
      log.push(`key ${key}`)
      const ids = panes[dev.pane].ids
      const i = ids.indexOf(dev.focus)
      if (key === 'Select' && dev.pane === 'a') {
        dev.pane = 'b'
        dev.focus = 'bx'
      }
      if (key === 'Down' && i < ids.length - 1) dev.focus = ids[i + 1]
      if (key === 'Up' && i > 0) dev.focus = ids[i - 1]
    }
    dev.keypressSeq = async (key, n = 1) => {
      for (let i = 0; i < n; i++) await dev.keypress(key)
    }
    return dev
  }

  let work, lines, errs, log
  const put = (rel, text) => {
    const f = path.join(work, rel)
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(f, text)
  }
  beforeEach(() => {
    work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'screens-via-')))
    lines = []
    errs = []
    log = []
    put('flows/open-b.e2e.yaml', 'appId: dev\nsteps:\n  - press: Select\n')
  })
  afterEach(() => fs.rmSync(work, { recursive: true, force: true }))

  const mk = (dev, extra = {}) => ({
    cwd: work,
    cfg: null,
    isTTY: false,
    out: (l) => lines.push(l),
    err: (l) => errs.push(l),
    createDevice: () => dev,
    acquireForLane: async (a) => {
      log.push(`acquire hygiene=${a.hygiene} purpose=${a.purpose}`)
      return { lease: { release: () => log.push('release') } }
    },
    ...extra,
  })
  const o = (extra = {}) => ({ host: '10.0.0.5', via: path.join('flows', 'open-b.e2e.yaml'), ...extra })
  const draftFile = () => path.join(work, 'flows', 'screens', 'tabs-b.screen.json')
  const untouched = (dev) => {
    expect(log).toEqual([])
    expect(dev.keys).toEqual([])
    expect(dev.reads).toBe(0)
    expect(dev.infoCalls).toBe(0)
  }

  it('runs the flow, then writes the draft of the screen it reached, with provenance and the plan line', async () => {
    const dev = fakeDevice({ log })
    const code = await screensCli.learn([], o({ yes: true }), mk(dev))
    expect([code, errs]).toEqual([0, []])
    const doc = JSON.parse(fs.readFileSync(draftFile(), 'utf8'))
    expect(doc.name).toBe('tabs-b')
    expect(doc.provenance).toMatchObject({ author: 'capture', createdFrom: 'via flows/open-b.e2e.yaml' })
    expect(doc.edges.some((e) => e.from === 'bx' && e.key === 'Down' && e.to === 'by')).toBe(true)
    const text = lines.join('\n')
    expect(text).toMatch(/reached via:\s+flows\/open-b\.e2e\.yaml \(1 step\)/)
    expect(text).toMatch(/^open-b {2}flows[\\/]open-b\.e2e\.yaml/m)
    expect(dev.shots).toBe(0) // the via flow takes no screenshots
  })

  it('exploration presses arrow keys only; the flow keeps its own keys', async () => {
    const dev = fakeDevice({ log })
    await screensCli.learn([], o({ yes: true }), mk(dev))
    expect(dev.keys[0]).toBe('Select')
    expect(dev.keys.length).toBeGreaterThan(1)
    expect(dev.keys.slice(1).every((k) => ARROWS.includes(k))).toBe(true)
  })

  it('takes the lease once, with Home hygiene, holds it through the capture and releases it once', async () => {
    const dev = fakeDevice({ log })
    await screensCli.learn([], o({ yes: true }), mk(dev))
    expect(log.filter((l) => l.startsWith('acquire'))).toEqual([
      'acquire hygiene=true purpose=e2e screens learn --via flows/open-b.e2e.yaml',
    ])
    expect(log.filter((l) => l === 'release')).toHaveLength(1)
    expect(log[0]).toMatch(/^acquire/)
    expect(log[log.length - 1]).toBe('release')
    expect(log.indexOf('key Select')).toBeGreaterThan(0)
    expect(log.slice(1, -1).every((l) => l.startsWith('key '))).toBe(true)
  })

  it('plain learn still takes no hygiene', async () => {
    const dev = fakeDevice({ log })
    await screensCli.learn([], { host: '10.0.0.5', yes: true }, mk(dev))
    expect(log[0]).toBe('acquire hygiene=false purpose=e2e screens learn')
  })

  it('--purpose overrides the default purpose', async () => {
    const dev = fakeDevice({ log })
    await screensCli.learn([], o({ yes: true, purpose: 'mine' }), mk(dev))
    expect(log[0]).toBe('acquire hygiene=true purpose=mine')
  })

  it('asks one question naming the flow, its steps and the budget, before the lease', async () => {
    const dev = fakeDevice({ log })
    const asked = []
    const d = mk(dev, {
      isTTY: true,
      ask: async (q) => {
        asked.push(q)
        log.push('ask')
        return true
      },
    })
    const code = await screensCli.learn([], o({ maxPresses: 40 }), d)
    expect(code).toBe(0)
    expect(asked).toEqual([
      'Run flows/open-b.e2e.yaml (1 step; it presses the keys it lists), then press arrow keys on the screen it reaches (up to 40)? [y/N] ',
    ])
    expect(log[0]).toBe('ask')
    expect(log[1]).toMatch(/^acquire/)
  })

  it('"no" at the question exits 2 with no lease and no key', async () => {
    const dev = fakeDevice({ log })
    const code = await screensCli.learn([], o(), mk(dev, { isTTY: true, ask: async () => false }))
    expect(code).toBe(2)
    expect(errs.join('\n')).toMatch(/not confirmed; no keys pressed/)
    untouched(dev)
  })

  it('without a terminal and without --yes exits 2 with zero device calls', async () => {
    const dev = fakeDevice({ log })
    let asked = false
    const code = await screensCli.learn([], o(), mk(dev, { ask: async () => ((asked = true), true) }))
    expect(code).toBe(2)
    expect(errs.join('\n')).toMatch(/--yes/)
    expect(asked).toBe(false)
    untouched(dev)
  })

  it('a failing via step exits 1, writes no file and releases the lease', async () => {
    const dev = fakeDevice({ log, failKey: 'Select' })
    const code = await screensCli.learn([], o({ yes: true }), mk(dev))
    expect(code).toBe(1)
    expect(errs.join('\n')).toMatch(/the --via flow failed at step 1 \(press\): key refused; nothing learned/)
    expect(fs.existsSync(path.join(work, 'flows', 'screens'))).toBe(false)
    expect(log).toEqual(['acquire hygiene=true purpose=e2e screens learn --via flows/open-b.e2e.yaml', 'release'])
  })

  it('a flow with a net step exits 2 before the lease', async () => {
    put('flows/net.e2e.yaml', 'steps:\n  - clearHttp: {}\n')
    const dev = fakeDevice({ log })
    const code = await screensCli.learn([], o({ yes: true, via: 'flows/net.e2e.yaml' }), mk(dev))
    expect(code).toBe(2)
    expect(errs.join('\n')).toMatch(/net steps need the instrument hub/)
    untouched(dev)
  })

  it('a missing via file exits 2 before the lease', async () => {
    const dev = fakeDevice({ log })
    expect(await screensCli.learn([], o({ yes: true, via: 'flows/gone.e2e.yaml' }), mk(dev))).toBe(2)
    untouched(dev)
  })

  it('an unmet requires exits 2 with the refusal text, no key, lease released', async () => {
    put('flows/req.e2e.yaml', 'requires: { firmware: ">=99.0" }\nsteps:\n  - press: Select\n')
    const dev = fakeDevice({ log })
    const code = await screensCli.learn([], o({ yes: true, via: 'flows/req.e2e.yaml' }), mk(dev))
    expect(code).toBe(2)
    expect(errs.join('\n')).toMatch(/refusing to learn: the --via flow's requires is not met \(requires firmware/)
    expect(dev.keys).toEqual([])
    expect(log[log.length - 1]).toBe('release')
  })

  it('--dry-run --via runs the flow keys only, prints the plan, asks nothing and writes nothing', async () => {
    const dev = fakeDevice({ log })
    let asked = false
    const code = await screensCli.learn(
      [],
      o({ dryRun: true }),
      mk(dev, { isTTY: true, ask: async () => ((asked = true), true) }),
    )
    expect(code).toBe(0)
    expect(asked).toBe(false)
    expect(dev.keys).toEqual(['Select'])
    const text = lines.join('\n')
    expect(text).toMatch(/screen learn plan for "tabs-b"/)
    expect(text).toMatch(/predicted edges/)
    expect(text).toMatch(/reached via:/)
    expect(fs.existsSync(draftFile())).toBe(false)
    expect(log[log.length - 1]).toBe('release')
  })

  it('Ctrl-C during the flow exits 130, writes no draft, presses nothing more and releases', async () => {
    put('flows/two.e2e.yaml', 'steps:\n  - press: Select\n  - press: Down\n')
    const dev = fakeDevice({ log })
    const ctl = new AbortController()
    const press = dev.keypress
    dev.keypress = async (k) => {
      await press(k)
      ctl.abort()
    }
    const code = await screensCli.learn(
      [],
      o({ yes: true, via: 'flows/two.e2e.yaml' }),
      mk(dev, { signal: ctl.signal }),
    )
    expect(code).toBe(130)
    expect(dev.keys).toEqual(['Select'])
    expect(fs.existsSync(path.join(work, 'flows', 'screens'))).toBe(false)
    expect(log[log.length - 1]).toBe('release')
  })

  it('--update keeps the file provenance', async () => {
    expect(await screensCli.learn([], o({ yes: true }), mk(fakeDevice({ log })))).toBe(0)
    const before = JSON.parse(fs.readFileSync(draftFile(), 'utf8'))
    before.provenance = { author: 'agent', createdFrom: 'hand' }
    fs.writeFileSync(draftFile(), JSON.stringify(before))
    const dev = fakeDevice({ log })
    const code = await screensCli.learn([], o({ yes: true, update: draftFile(), force: true }), mk(dev))
    expect(code).toBe(0)
    expect(JSON.parse(fs.readFileSync(draftFile(), 'utf8')).provenance).toEqual({
      author: 'agent',
      createdFrom: 'hand',
    })
  })

  it('a flow outside the project exits 2 before the lease', async () => {
    const outside = path.join(work, 'sub')
    fs.mkdirSync(outside)
    const dev = fakeDevice({ log })
    const code = await screensCli.learn([], o({ yes: true }), mk(dev, { cwd: outside }))
    expect(code).toBe(2)
    untouched(dev)
    const dev2 = fakeDevice({ log })
    expect(
      await screensCli.learn(
        [],
        o({ yes: true, via: path.join('..', 'flows', 'open-b.e2e.yaml') }),
        mk(dev2, { cwd: outside }),
      ),
    ).toBe(2)
    expect(errs.join('\n')).toMatch(/must be inside the project/)
    untouched(dev2)
  })

  it('a log step or a subflow with a state step exits 2 before the lease', async () => {
    put('flows/log.e2e.yaml', 'steps:\n  - assertLog: "x"\n')
    put('flows/top.e2e.yaml', 'steps:\n  - runFlow: { file: st.e2e.yaml }\n')
    put('flows/st.e2e.yaml', 'steps:\n  - snapshot: { name: a }\n')
    for (const via of ['flows/log.e2e.yaml', 'flows/top.e2e.yaml']) {
      const dev = fakeDevice({ log })
      expect(await screensCli.learn([], o({ yes: true, via }), mk(dev))).toBe(2)
      untouched(dev)
    }
  })

  it('an unmet requires in a subflow exits 2 and never reaches the capture', async () => {
    put('flows/top.e2e.yaml', 'steps:\n  - runFlow: { file: sub.e2e.yaml }\n')
    put('flows/sub.e2e.yaml', 'requires: { firmware: ">=99.0" }\nsteps:\n  - press: Select\n')
    const dev = fakeDevice({ log })
    expect(await screensCli.learn([], o({ yes: true, via: 'flows/top.e2e.yaml' }), mk(dev))).toBe(2)
    expect(dev.keys).toEqual([])
    expect(fs.existsSync(path.join(work, 'flows', 'screens'))).toBe(false)
  })

  it('Ctrl-C after the flow, before the capture, exits 130 and presses no arrow key', async () => {
    for (const dryRun of [false, true]) {
      log.length = 0
      const dev = fakeDevice({ log })
      const ctl = new AbortController()
      dev.activeApp = async () => (ctl.abort(), { id: 'dev', home: false }) // the plan read, right after the flow
      const code = await screensCli.learn([], o({ yes: true, dryRun }), mk(dev, { signal: ctl.signal }))
      expect(code).toBe(130)
      expect(dev.keys).toEqual(['Select'])
      expect(fs.existsSync(draftFile())).toBe(false)
      expect(log[log.length - 1]).toBe('release')
    }
  })

  it('a draft that turns invalid once createdFrom is set exits 3 and writes nothing', async () => {
    if (process.platform === 'win32') return // the path would pass the Windows path length limit
    const deep = path.join('flows', 'a'.repeat(100), 'b'.repeat(100), 'c'.repeat(100), 'open.e2e.yaml')
    put(deep, 'appId: dev\nsteps:\n  - press: Select\n')
    const dev = fakeDevice({ log })
    const code = await screensCli.learn([], o({ yes: true, via: deep }), mk(dev))
    expect(code).toBe(3)
    expect(errs.join('\n')).toMatch(/the draft is invalid; nothing was written/)
    expect(fs.existsSync(draftFile())).toBe(false)
    expect(log[log.length - 1]).toBe('release')
  })

  it('a real Ctrl-C during the capture (process handler, no injected signal) writes the partial draft inside the lease window', async () => {
    const { vi } = await import('vitest')
    const registry = createRequire(import.meta.url)('../lib/lease/registry.js')
    const spy = vi.spyOn(registry, 'deferSigint')
    const baseline = new Set(process.listeners('SIGINT'))
    const dev = fakeDevice({ log })
    const press = dev.keypress
    let sent = false
    dev.keypress = async (k) => {
      await press(k)
      if (k !== 'Select' && !sent) {
        sent = true
        for (const l of process.listeners('SIGINT')) if (!baseline.has(l)) l()
      }
    }
    const d = mk(dev)
    d.acquireForLane = async () => {
      log.push('acquire')
      return { lease: { release: () => log.push(`release draft=${fs.existsSync(draftFile())}`) } }
    }
    try {
      const code = await screensCli.learn([], o({ yes: true }), d)
      expect(sent).toBe(true)
      expect(code).toBe(130)
      expect(spy).toHaveBeenCalledTimes(1)
      expect(log[log.length - 1]).toBe('release draft=true')
      expect(JSON.parse(fs.readFileSync(draftFile(), 'utf8')).provenance.createdFrom).toBe('via flows/open-b.e2e.yaml')
      expect([...process.listeners('SIGINT')].filter((l) => !baseline.has(l))).toEqual([])
    } finally {
      spy.mockRestore()
    }
  })

  it('--via with no value is a usage error', async () => {
    const dev = fakeDevice({ log })
    expect(await screensCli.learn([], o({ yes: true, via: '  ' }), mk(dev))).toBe(2)
    untouched(dev)
  })

  it('the help lists --via, and check --via is a usage error', () => {
    const h = run(['--help'])
    expect(h.out).toMatch(/--via <flow>/)
    expect(h.out).toMatch(/\[--via <flow>\]/)
    const r = run(['check', '--via', 'x.e2e.yaml'])
    expect(r.code).toBe(2)
    expect(r.err).toContain('--via is not an option of "check"')
  })
})
