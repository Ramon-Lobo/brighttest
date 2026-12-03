import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import screensCli from '../lib/e2e/screens-cli.js'

const CLI = path.resolve(__dirname, '..', 'bin', 'cli.js')
const { learn, checkHost } = screensCli

// A fake device showing one column of three buttons: a (top), b, c. Up and Down move focus, Left and Right are blocked.
function fakeDevice({ app = 'dev', root = 'MainScene', focus = 'a', ids = ['a', 'b', 'c'] } = {}) {
  const dev = { keys: [], reads: 0, focus }
  const xml = () => {
    const nodes = ids
      .map(
        (id, i) =>
          `<Button name="${id}" bounds="{100, ${100 + i * 100}, 100, 60}" focusable="true" visible="true"${id === dev.focus ? ' focused="true"' : ''}/>`,
      )
      .join('')
    return `<sgnodes><status>OK</status><All_Nodes><${root} name="scene" bounds="{0, 0, 1920, 1080}" visible="true">${nodes}</${root}></All_Nodes></sgnodes>`
  }
  dev.ecpGet = async () => {
    dev.reads++
    return { status: 200, text: xml() }
  }
  dev.activeApp = async () => ({ id: app, home: false })
  dev.keypress = async (key) => {
    dev.keys.push(key)
    const i = ids.indexOf(dev.focus)
    if (key === 'Down' && i < ids.length - 1) dev.focus = ids[i + 1]
    if (key === 'Up' && i > 0) dev.focus = ids[i - 1]
  }
  return dev
}

let dir, lines, errs, log
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-screens-learn-'))
  lines = []
  errs = []
  log = []
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

function deps(dev, extra = {}) {
  return {
    cwd: dir,
    cfg: null,
    isTTY: false,
    out: (l) => lines.push(l),
    err: (l) => errs.push(l),
    createDevice: () => dev,
    acquireForLane: async (a) => {
      log.push(`acquire hygiene=${a.hygiene} as=${a.opts.as} purpose=${a.opts.purpose} wait=${a.opts.wait}`)
      return { lease: { release: () => log.push('release') } }
    },
    ...extra,
  }
}
const base = { host: '10.0.0.5', name: 'demo-menu' }
const screenFile = () => path.join(dir, 'flows', 'screens', 'demo-menu.screen.json')
const arrowsOnly = (dev) => expect(dev.keys.every((k) => ['Up', 'Down', 'Left', 'Right'].includes(k))).toBe(true)

describe('screens learn', () => {
  it('a dry run reads once, presses nothing and prints the predicted edges', async () => {
    const dev = fakeDevice()
    const code = await learn([], { ...base, dryRun: true }, deps(dev))
    expect(code).toBe(0)
    expect(dev.keys).toEqual([])
    expect(dev.reads).toBe(1)
    const text = lines.join('\n')
    expect(text).toMatch(/predicted edges/)
    expect(text).toMatch(/a Down -> b/)
    expect(fs.existsSync(screenFile())).toBe(false)
  })

  it('refuses without a terminal and without --yes (exit 2), before the lease', async () => {
    const dev = fakeDevice()
    expect(await learn([], base, deps(dev))).toBe(2)
    expect(log).toEqual([])
    expect(dev.keys).toEqual([])
  })

  it('with --yes writes the draft, takes the lease without hygiene and presses arrow keys only', async () => {
    const dev = fakeDevice()
    const code = await learn([], { ...base, yes: true, as: 'dev#1', purpose: 'check', wait: '30s' }, deps(dev))
    expect(code).toBe(0)
    expect(log).toEqual(['acquire hygiene=false as=dev#1 purpose=check wait=30s', 'release'])
    const doc = JSON.parse(fs.readFileSync(screenFile(), 'utf8'))
    expect(doc.name).toBe('demo-menu')
    expect(doc.complete).toBe(false)
    expect(doc.edges.some((e) => e.from === 'a' && e.key === 'Down' && e.to === 'b')).toBe(true)
    expect(dev.keys.length).toBeGreaterThan(0)
    arrowsOnly(dev)
    expect(lines.join('\n')).toMatch(/presses used/)
  })

  it('asks on a terminal and presses nothing when the answer is no', async () => {
    const dev = fakeDevice()
    let asked = ''
    const code = await learn([], base, deps(dev, { isTTY: true, ask: async (q) => ((asked = q), false) }))
    expect(code).toBe(2)
    expect(asked).toMatch(/Press arrow keys on this screen \(up to 150\)\? \[y\/N\]/)
    expect(dev.keys).toEqual([])
    expect(log[log.length - 1]).toBe('release')
  })

  it('refuses to overwrite without --force and overwrites with it', async () => {
    fs.mkdirSync(path.dirname(screenFile()), { recursive: true })
    fs.writeFileSync(screenFile(), 'keep')
    const dev = fakeDevice()
    expect(await learn([], { ...base, yes: true }, deps(dev))).toBe(2)
    expect(fs.readFileSync(screenFile(), 'utf8')).toBe('keep')
    expect(dev.keys).toEqual([])
    expect(await learn([], { ...base, yes: true, force: true }, deps(fakeDevice()))).toBe(0)
    expect(fs.readFileSync(screenFile(), 'utf8')).not.toBe('keep')
  })

  it('--out and the e2e.screens setting choose the output file', async () => {
    const cfg = { e2e: { screens: ['maps'] } }
    expect(await learn([], { ...base, yes: true }, deps(fakeDevice(), { cfg }))).toBe(0)
    expect(fs.existsSync(path.join(dir, 'maps', 'demo-menu.screen.json'))).toBe(true)
    expect(await learn([], { ...base, yes: true, out: 'x/demo-menu.screen.json' }, deps(fakeDevice()))).toBe(0)
    expect(fs.existsSync(path.join(dir, 'x', 'demo-menu.screen.json'))).toBe(true)
  })

  it('--update prints the diff and writes only with --force, keeping ref and note', async () => {
    expect(await learn([], { ...base, yes: true }, deps(fakeDevice()))).toBe(0)
    const doc = JSON.parse(fs.readFileSync(screenFile(), 'utf8'))
    doc.edges.find((e) => e.from === 'a' && e.key === 'Down').note = 'hand written'
    doc.edges.push({ from: 'z', key: 'Down', to: 'a' }) // not observed by the new run
    doc.complete = true
    fs.writeFileSync(screenFile(), JSON.stringify(doc))
    const before = fs.readFileSync(screenFile(), 'utf8')
    lines.length = 0
    const rc = await learn(
      [],
      { name: 'demo-menu', host: base.host, yes: true, update: screenFile() },
      deps(fakeDevice()),
    )
    expect([rc, errs]).toEqual([0, []])
    expect(fs.readFileSync(screenFile(), 'utf8')).toBe(before)
    expect(lines.join('\n')).toMatch(/not observed:\s+z Down -> "a".*kept in the file/)
    lines.length = 0
    expect(
      await learn(
        [],
        { name: 'demo-menu', host: base.host, yes: true, update: screenFile(), force: true },
        deps(fakeDevice()),
      ),
    ).toBe(0)
    const after = JSON.parse(fs.readFileSync(screenFile(), 'utf8'))
    expect(after.edges.find((e) => e.from === 'a' && e.key === 'Down').note).toBe('hand written')
    expect(after.edges.some((e) => e.from === 'z' && e.key === 'Down')).toBe(true)
    expect(after.complete).toBe(true)
  })

  it('--keys with a non-arrow key is a usage error before anything else', async () => {
    const dev = fakeDevice()
    expect(await learn([], { ...base, yes: true, keys: 'Up,Select' }, deps(dev))).toBe(2)
    expect(errs.join('\n')).toMatch(/arrow keys only/)
    expect(log).toEqual([])
    expect(dev.keys).toEqual([])
  })

  it('exits 75 when the device is busy and presses nothing', async () => {
    const dev = fakeDevice()
    const d = deps(dev, { acquireForLane: async () => ({ code: 75 }) })
    expect(await learn([], { ...base, yes: true }, d)).toBe(75)
    expect(dev.keys).toEqual([])
    expect(dev.reads).toBe(0)
  })

  it('refuses before any press when the app is not in front, a dialog is in front, or nothing is focused', async () => {
    for (const dev of [
      fakeDevice({ app: 'other' }),
      fakeDevice({ root: 'SystemDialog' }),
      fakeDevice({ focus: 'none' }),
    ]) {
      expect(await learn([], { ...base, yes: true }, deps(dev))).toBe(2)
      expect(dev.keys).toEqual([])
    }
    const dev = fakeDevice({ app: 'other' })
    expect(await learn([], { ...base, yes: true, app: 'other' }, deps(dev))).toBe(0)
  })

  it('Ctrl-C (abort signal) writes the partial draft and exits 130, with no non-arrow key', async () => {
    const dev = fakeDevice()
    const ctl = new AbortController()
    const press = dev.keypress
    dev.keypress = async (k) => {
      await press(k)
      ctl.abort()
    }
    const code = await learn([], { ...base, yes: true }, deps(dev, { signal: ctl.signal }))
    expect(code).toBe(130)
    expect(JSON.parse(fs.readFileSync(screenFile(), 'utf8')).complete).toBe(false)
    expect(lines.join('\n')).toMatch(/stop reason:\s+aborted/)
    arrowsOnly(dev)
  })
})

describe('screens check --host', () => {
  const lib = (names) => {
    fs.mkdirSync(path.join(dir, 'flows', 'screens'), { recursive: true })
    for (const [n, map] of Object.entries(names))
      fs.writeFileSync(path.join(dir, 'flows', 'screens', `${n}.screen.json`), JSON.stringify(map))
  }
  const map = (name, extra = {}) => ({
    schema: 'brighttest-screen/v1',
    name,
    provenance: { author: 'agent' },
    match: { present: ['a'] },
    edges: [{ from: 'a', key: 'Down', to: 'b' }],
    ...extra,
  })

  it('makes one tree read and no presses, and names the map and its unresolved refs', async () => {
    // the screen label is the id of the outermost visible id'd ancestor of the focus
    lib({ panel: map('panel', { edges: [{ from: 'a', key: 'Down', to: 'gone' }] }) })
    const dev = fakeDevice()
    dev.ecpGet = async () => {
      dev.reads++
      return {
        status: 200,
        text: '<sgnodes><status>OK</status><All_Nodes><MainScene name="scene" bounds="{0, 0, 1920, 1080}" visible="true"><Group name="panel" bounds="{0, 0, 500, 500}" visible="true"><Button name="a" bounds="{10, 10, 100, 60}" focusable="true" visible="true" focused="true"/></Group></MainScene></All_Nodes></sgnodes>',
      }
    }
    const code = await checkHost([], { host: '10.0.0.5' }, deps(dev))
    expect(code).toBe(0)
    expect(dev.reads).toBe(1)
    expect(dev.keys).toEqual([])
    expect(log[0]).toMatch(/hygiene=false/)
    const text = lines.join('\n')
    expect(text).toMatch(/name match only/)
    expect(text).toMatch(/recognised by map: panel/)
    expect(text).toMatch(/ref does not resolve: gone/)
  })

  it('reports no recognised map and exits 75 when busy', async () => {
    lib({ other: map('other') })
    const dev = fakeDevice()
    expect(await checkHost([], { host: '10.0.0.5' }, deps(dev))).toBe(0)
    expect(lines.join('\n')).toMatch(/no map name matches/)
    expect(await checkHost([], { host: '10.0.0.5' }, deps(dev, { acquireForLane: async () => ({ code: 75 }) }))).toBe(
      75,
    )
  })
})

describe('bin/cli.js e2e screens', () => {
  const run = (...args) => spawnSync(process.execPath, [CLI, 'e2e', 'screens', ...args], { cwd: dir, encoding: 'utf8' })

  it('help lists every flag and exit code', () => {
    const r = run('--help')
    expect(r.status).toBe(0)
    for (const f of [
      '--name',
      '--host',
      '--app',
      '--out',
      '--dry-run',
      '--yes',
      '--max-presses',
      '--keys',
      '--inner-cap',
      '--update',
      '--force',
      '--as',
      '--purpose',
      '--wait',
      '--json',
    ])
      expect(r.stdout).toContain(f)
    expect(r.stdout).toMatch(/name only/)
    for (const c of ['0 ok', '2 usage', '3 a map', '75 the device is busy', '130 stopped', '1 unexpected'])
      expect(r.stdout).toContain(c)
  })

  it('exits 2 on a non-arrow key, a missing name, or no terminal without --yes', () => {
    expect(run('learn', '--name', 'demo-menu', '--keys', 'Up,Home', '--host', '10.0.0.5', '--yes').status).toBe(2)
    expect(run('learn', '--host', '10.0.0.5', '--yes').status).toBe(2)
    const r = run('learn', '--name', 'demo-menu', '--host', '10.0.0.5')
    expect(r.status).toBe(2)
    expect(r.stderr).toMatch(/--yes/)
  })

  it('offline check is unchanged', () => {
    fs.mkdirSync(path.join(dir, 'flows', 'screens'), { recursive: true })
    expect(run('check').status).toBe(3)
    expect(run('check', './nope').status).toBe(2)
  })
})
