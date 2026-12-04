import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const screensCli = require('../lib/e2e/screens-cli.js')
const learnLib = require('../lib/e2e/screen-learn.js')

const CLI = path.resolve(__dirname, '..', 'bin', 'cli.js')
const { learn, checkHost, defaultAsk, stopCode, printDiff, outputDir } = screensCli

// A fake device showing one column of three buttons: a (top), b, c. Up and Down move focus, Left and Right are blocked.
function fakeDevice({ app = 'dev', root = 'MainScene', focus = 'a', ids = ['a', 'b', 'c'], outer = null } = {}) {
  const dev = { keys: [], reads: 0, focus, app, root, ids }
  const xml = () => {
    const nodes = dev.ids
      .map(
        (id, i) =>
          `<Button name="${id}" bounds="{100, ${100 + i * 100}, 100, 60}" focusable="true" visible="true"${id === dev.focus ? ' focused="true"' : ''}/>`,
      )
      .join('')
    const body = outer ? `<Group name="${outer}" bounds="{0, 0, 1920, 1080}" visible="true">${nodes}</Group>` : nodes
    return `<sgnodes><status>OK</status><All_Nodes><${dev.root} name="scene" bounds="{0, 0, 1920, 1080}" visible="true">${body}</${dev.root}></All_Nodes></sgnodes>`
  }
  dev.ecpGet = async () => {
    dev.reads++
    return { status: 200, text: xml() }
  }
  dev.activeApp = async () => ({ id: dev.app, home: false })
  dev.keypress = async (key) => {
    dev.keys.push(key)
    const i = dev.ids.indexOf(dev.focus)
    if (key === 'Down' && i < dev.ids.length - 1) dev.focus = dev.ids[i + 1]
    if (key === 'Up' && i > 0) dev.focus = dev.ids[i - 1]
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
    expect(doc.complete).toBe(true)
    expect(lines.join('\n')).toMatch(/draft complete:\s+yes/)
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
    doc.complete = false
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
    expect(after.complete).toBe(false)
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
    expect(lines.join('\n')).toMatch(/draft complete:\s+no/)
    arrowsOnly(dev)
  })
})

describe('screens learn: lease, prompt and fresh checks', () => {
  const tty = (dev, ask, extra = {}) => deps(dev, { isTTY: true, ask, ...extra })

  it('does not hold the lease while the prompt waits, and takes it again with the same options', async () => {
    const dev = fakeDevice()
    const during = []
    const code = await learn(
      [],
      { ...base, as: 'dev#1', purpose: 'p', wait: '5s' },
      tty(dev, async () => (during.push([...log]), true)),
    )
    expect(code).toBe(0)
    expect(during[0].filter((l) => l.startsWith('acquire')).length).toBe(1)
    expect(during[0][during[0].length - 1]).toBe('release')
    expect(log.filter((l) => l.startsWith('acquire'))).toEqual([
      'acquire hygiene=false as=dev#1 purpose=p wait=5s',
      'acquire hygiene=false as=dev#1 purpose=p wait=5s',
    ])
    expect(log[log.length - 1]).toBe('release')
    arrowsOnly(dev)
  })

  it('exits 75 and presses nothing when the retake finds the device busy', async () => {
    const dev = fakeDevice()
    let n = 0
    const d = tty(dev, async () => true, {
      acquireForLane: async () => (++n === 1 ? { lease: { release: () => log.push('release') } } : { code: 75 }),
    })
    expect(await learn([], base, d)).toBe(75)
    expect(dev.keys).toEqual([])
    expect(log).toEqual(['release'])
  })

  it('checks again after the prompt: a dialog that appeared while it waited stops the run before any press', async () => {
    const dev = fakeDevice()
    const code = await learn(
      [],
      base,
      tty(dev, async () => {
        dev.root = 'SystemDialog'
        return true
      }),
    )
    expect(code).toBe(2)
    expect(dev.keys).toEqual([])
    expect(errs.join('\n')).toMatch(/system dialog/)
  })

  it('checks again after the prompt: the app leaving and focus going away are caught too', async () => {
    for (const change of [(d) => (d.app = 'other'), (d) => (d.focus = 'none')]) {
      const dev = fakeDevice()
      const code = await learn(
        [],
        base,
        tty(dev, async () => (change(dev), true)),
      )
      expect(code).toBe(2)
      expect(dev.keys).toEqual([])
    }
  })

  it('treats a closed prompt (Ctrl-C or end of input) as no: exit 2 with a message', async () => {
    const dev = fakeDevice()
    expect(
      await learn(
        [],
        base,
        tty(dev, () => defaultAsk('q? ', { input: eofInput(), output: new PassThrough() })),
      ),
    ).toBe(2)
    expect(errs.join('\n')).toMatch(/not confirmed/)
    expect(dev.keys).toEqual([])
  })

  const eofInput = () => {
    const input = new PassThrough()
    setTimeout(() => input.end(), 10)
    return input
  }
  it('reads y and n at the prompt', async () => {
    for (const [text, want] of [
      ['y\n', true],
      ['yes\n', true],
      ['n\n', false],
      ['\n', false],
    ]) {
      const input = new PassThrough()
      const p = defaultAsk('q? ', { input, output: new PassThrough() })
      input.write(text)
      expect(await p).toBe(want)
    }
  })

  it('releases the lease when something throws while it is held', async () => {
    const dev = fakeDevice()
    const d = deps(dev, {
      out: () => {
        throw new Error('stdout closed')
      },
    })
    await expect(learn([], { ...base, yes: true }, d)).rejects.toThrow('stdout closed')
    expect(log[log.length - 1]).toBe('release')
  })
})

// Real signals to a child process: on Windows process.kill(pid, 'SIGINT') ends the child without running handlers.
const realSignals = it.skipIf(process.platform === 'win32')

describe('screens learn: Ctrl-C with the real signal wiring', () => {
  realSignals('keeps the lease until the run has stopped, writes the partial draft, then exits 130', () => {
    const script = path.join(dir, 'sigint-child.cjs')
    fs.writeFileSync(
      script,
      `
const path = require('path')
const root = process.argv[2]
const registry = require(path.join(root, 'lib/lease/registry.js'))
const { learn } = require(path.join(root, 'lib/e2e/screens-cli.js'))
const ids = ['a', 'b', 'c']
const dev = { focus: 'a', n: 0 }
const events = []
dev.ecpGet = async () => ({ status: 200, text: '<sgnodes><status>OK</status><All_Nodes><MainScene name="scene" bounds="{0, 0, 1920, 1080}" visible="true">' +
  ids.map((id, i) => '<Button name="' + id + '" bounds="{100, ' + (100 + i * 100) + ', 100, 60}" focusable="true" visible="true"' + (id === dev.focus ? ' focused="true"' : '') + '/>').join('') +
  '</MainScene></All_Nodes></sgnodes>' })
dev.activeApp = async () => ({ id: 'dev', home: false })
dev.keypress = async (key) => {
  events.push('press ' + key)
  const i = ids.indexOf(dev.focus)
  if (key === 'Down' && i < 2) dev.focus = ids[i + 1]
  if (key === 'Up' && i > 0) dev.focus = ids[i - 1]
  if (++dev.n === 1) { process.kill(process.pid, 'SIGINT'); await new Promise((r) => setTimeout(r, 100)) }
}
const lease = { record: { holder: { childPids: [] } }, release: (why) => events.push('release ' + (why || 'finally')) }
const deps = {
  cwd: process.argv[3], cfg: null, isTTY: false, out: () => {}, err: () => {},
  createDevice: () => dev,
  acquireForLane: async () => { registry.registerHeld(lease); return { lease } },
}
learn([], { host: '10.0.0.5', name: 'demo-menu', yes: true }, deps).then((code) => {
  console.log(JSON.stringify({ code, events }))
})
`,
    )
    const r = spawnSync(process.execPath, [script, path.resolve(__dirname, '..'), dir], {
      encoding: 'utf8',
      timeout: 30000,
    })
    expect(r.signal).toBe(null)
    const out = JSON.parse(r.stdout.trim().split('\n').pop())
    expect(out.code).toBe(130)
    expect(out.events[out.events.length - 1]).toBe('release finally')
    expect(out.events.filter((e) => e.startsWith('release'))).toEqual(['release finally'])
    expect(JSON.parse(fs.readFileSync(screenFile(), 'utf8')).complete).toBe(false)
  })
})

describe('screens learn: default name and name or match clashes', () => {
  const noName = { host: '10.0.0.5', yes: true }
  const libDir = () => path.join(dir, 'flows', 'screens')
  const mapFile = (name, extra = {}) =>
    JSON.stringify({
      schema: 'brighttest-screen/v1',
      name,
      provenance: { author: 'capture' },
      match: { present: ['x'] },
      edges: [],
      ...extra,
    })
  // a second library folder next to the default one
  const cfg = { e2e: { screens: ['flows/screens', 'more-screens'] } }
  const seed = (file, text, folder = libDir()) => {
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(path.join(folder, file), text)
  }
  const moreDir = () => path.join(dir, 'more-screens')

  it('without --name the map is named after the screen outer node id and written under that name', async () => {
    const dev = fakeDevice({ outer: 'home-screen' })
    expect(await learn([], noName, deps(dev))).toBe(0)
    const file = path.join(libDir(), 'home-screen.screen.json')
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).name).toBe('home-screen')
    expect(lines.join('\n')).toMatch(/screen learn plan for "home-screen"/)
    expect(lines.join('\n')).toMatch(/outer node id/)
    expect(fs.existsSync(screenFile())).toBe(false)
  })

  it('keeps an explicit --name even when the outer node id differs', async () => {
    const dev = fakeDevice({ outer: 'home-screen' })
    expect(await learn([], { ...noName, name: 'demo-menu' }, deps(dev))).toBe(0)
    expect(JSON.parse(fs.readFileSync(screenFile(), 'utf8')).name).toBe('demo-menu')
    expect(fs.existsSync(path.join(libDir(), 'home-screen.screen.json'))).toBe(false)
    expect(lines.join('\n')).not.toMatch(/outer node id/)
  })

  it('a dry run without --name names the plan after the outer node id and writes nothing', async () => {
    const dev = fakeDevice({ outer: 'home-screen' })
    expect(await learn([], { host: '10.0.0.5', dryRun: true }, deps(dev))).toBe(0)
    expect(lines.join('\n')).toMatch(/screen learn plan for "home-screen"/)
    expect(lines.join('\n')).toMatch(/name:\s+the screen's outer node id/)
    expect(dev.keys).toEqual([])
  })

  it('a dry run refuses an outer node id that is not a valid map name', async () => {
    expect(await learn([], { host: '10.0.0.5', dryRun: true }, deps(fakeDevice({ outer: 'HomeScreen' })))).toBe(2)
    expect(errs.join('\n')).toMatch(/not a valid map name/)
  })

  it('refuses a default name already used in another library folder', async () => {
    fs.mkdirSync(libDir(), { recursive: true })
    seed('home-screen.screen.json', mapFile('home-screen'), moreDir())
    const dev = fakeDevice({ outer: 'home-screen' })
    expect(await learn([], noName, deps(dev, { cfg }))).toBe(2)
    expect(errs.join('\n')).toMatch(/is already a map named "home-screen"/)
    expect(dev.keys).toEqual([])
  })

  it('refuses before pressing when the outer node id is not a valid map name', async () => {
    const dev = fakeDevice({ outer: 'HomeScreen' })
    expect(await learn([], noName, deps(dev))).toBe(2)
    expect(errs.join('\n')).toMatch(/"HomeScreen" is not a valid map name.*--name/)
    expect(dev.keys).toEqual([])
    expect(log.at(-1)).toBe('release')
  })

  it('refuses before pressing when the default name already has a file, until --force', async () => {
    seed('home-screen.screen.json', mapFile('home-screen'))
    const dev = fakeDevice({ outer: 'home-screen' })
    expect(await learn([], noName, deps(dev))).toBe(2)
    expect(errs.join('\n')).toMatch(/already exists; pass --force/)
    expect(dev.keys).toEqual([])
    expect(await learn([], { ...noName, force: true }, deps(fakeDevice({ outer: 'home-screen' })))).toBe(0)
  })

  it('refuses before pressing when another library folder already has a map with that name, until --force', async () => {
    fs.mkdirSync(libDir(), { recursive: true })
    seed('demo-menu.screen.json', mapFile('demo-menu'), moreDir())
    const dev = fakeDevice()
    expect(await learn([], { ...base, yes: true }, deps(dev, { cfg }))).toBe(2)
    expect(errs.join('\n')).toMatch(/more-screens\/demo-menu\.screen\.json is already a map named "demo-menu"/)
    expect(dev.keys).toEqual([])
    expect(fs.existsSync(screenFile())).toBe(false)
    errs.length = 0
    expect(await learn([], { ...base, yes: true, force: true }, deps(fakeDevice(), { cfg }))).toBe(0)
    expect(errs.join('\n')).toMatch(/warning: .*more-screens\/demo-menu\.screen\.json is also a map named "demo-menu"/)
    expect(fs.existsSync(screenFile())).toBe(true)
  })

  it('a map with another name in the other folder is no name clash', async () => {
    fs.mkdirSync(libDir(), { recursive: true })
    seed('other-menu.screen.json', mapFile('other-menu', { match: { present: ['zzz'] } }), moreDir())
    expect(await learn([], { ...base, yes: true }, deps(fakeDevice(), { cfg }))).toBe(0)
    expect(errs.join('\n')).not.toMatch(/warning|already/)
  })

  it('ignores an unreadable or unrelated file when looking for clashes', async () => {
    seed('broken.screen.json', '{ not json')
    seed('notes.txt', 'demo-menu')
    expect(await learn([], { ...base, yes: true }, deps(fakeDevice()))).toBe(0)
    expect(errs.join('\n')).not.toMatch(/warning/)
  })

  it('warns, and still writes, when the match rule is identical to another map (any order of refs)', async () => {
    seed('other-menu.screen.json', mapFile('other-menu', { match: { present: ['c', 'b', 'a'] } }))
    expect(await learn([], { ...base, yes: true }, deps(fakeDevice()))).toBe(0)
    expect(errs.join('\n')).toMatch(
      /warning: the match rule of "demo-menu" is identical to the one in flows\/screens\/other-menu\.screen\.json \("other-menu"\)/,
    )
    expect(fs.existsSync(screenFile())).toBe(true)
  })

  it('treats the same refs in another order as one match rule', async () => {
    seed('other-menu.screen.json', mapFile('other-menu', { match: { present: ['b', 'a', 'c'] } }))
    expect(await learn([], { ...base, yes: true }, deps(fakeDevice()))).toBe(0)
    expect(errs.join('\n')).toMatch(/identical to the one in flows\/screens\/other-menu\.screen\.json/)
  })

  it('warns about an identical match rule in another library folder too', async () => {
    fs.mkdirSync(libDir(), { recursive: true })
    seed('other-menu.screen.json', mapFile('other-menu', { match: { present: ['a', 'b', 'c'] } }), moreDir())
    expect(await learn([], { ...base, yes: true }, deps(fakeDevice(), { cfg }))).toBe(0)
    expect(errs.join('\n')).toMatch(/identical to the one in more-screens\/other-menu\.screen\.json/)
  })

  it('stays quiet when the match rules differ, or only overlap', async () => {
    seed('other-menu.screen.json', mapFile('other-menu', { match: { present: ['a', 'b'] } }))
    expect(await learn([], { ...base, yes: true }, deps(fakeDevice()))).toBe(0)
    expect(errs.join('\n')).not.toMatch(/identical/)
  })

  it('does not count absent refs as the same match rule', async () => {
    seed('other-menu.screen.json', mapFile('other-menu', { match: { present: ['a', 'b', 'c'], absent: ['q'] } }))
    expect(await learn([], { ...base, yes: true }, deps(fakeDevice()))).toBe(0)
    expect(errs.join('\n')).not.toMatch(/identical/)
    fs.rmSync(path.join(libDir(), 'other-menu.screen.json'))
    fs.rmSync(screenFile())
    seed('other-menu.screen.json', mapFile('other-menu', { match: { present: ['a', 'b', 'c'], absent: [] } }))
    errs.length = 0
    expect(await learn([], { ...base, yes: true }, deps(fakeDevice()))).toBe(0)
    expect(errs.join('\n')).toMatch(/identical/)
  })

  it('compares focusWithin: the same present refs under another outer node are another rule', async () => {
    const dev = () => fakeDevice({ outer: 'home-screen' })
    const probe = await learn([], { ...base, yes: true, out: path.join('probe', 'demo-menu.screen.json') }, deps(dev()))
    expect(probe).toBe(0)
    const draft = JSON.parse(fs.readFileSync(path.join(dir, 'probe', 'demo-menu.screen.json'), 'utf8'))
    expect(draft.match.focusWithin).toBe('home-screen')
    seed('other-menu.screen.json', mapFile('other-menu', { match: { present: draft.match.present } }))
    errs.length = 0
    expect(await learn([], { ...base, yes: true }, deps(dev()))).toBe(0)
    expect(errs.join('\n')).not.toMatch(/identical/)
    fs.rmSync(path.join(libDir(), 'other-menu.screen.json'))
    fs.rmSync(screenFile())
    seed('other-menu.screen.json', mapFile('other-menu', { match: draft.match }))
    expect(await learn([], { ...base, yes: true }, deps(dev()))).toBe(0)
    expect(errs.join('\n')).toMatch(/identical/)
  })

  it('a dry run shows a name clash as a warning in the plan and still exits 0', async () => {
    fs.mkdirSync(libDir(), { recursive: true })
    seed('demo-menu.screen.json', mapFile('demo-menu'), moreDir())
    const dev = fakeDevice()
    expect(await learn([], { ...base, dryRun: true }, deps(dev, { cfg }))).toBe(0)
    expect(errs.join('\n')).toMatch(
      /warning: .*demo-menu\.screen\.json is also a map named "demo-menu" \(a real run refuses/,
    )
    expect(dev.keys).toEqual([])
  })

  describe('--update reaching the file by another path', () => {
    const learned = async () => {
      expect(await learn([], { ...base, yes: true }, deps(fakeDevice()))).toBe(0)
      lines.length = 0
      errs.length = 0
    }

    it('through a symlinked folder is not a clash with itself, with or without --force', async () => {
      await learned()
      try {
        fs.symlinkSync(libDir(), path.join(dir, 'link'), 'dir')
      } catch {
        return // this platform cannot make symlinks
      }
      const via = path.join('link', 'demo-menu.screen.json')
      const first = await learn([], { host: base.host, yes: true, update: via }, deps(fakeDevice()))
      expect([first, errs.join('\n')]).toEqual([0, ''])
      expect(errs.join('\n')).not.toMatch(/already|also a map/)
      expect(await learn([], { host: base.host, yes: true, update: via, force: true }, deps(fakeDevice()))).toBe(0)
      expect(errs.join('\n')).not.toMatch(/already|also a map/)
    })

    it('through a differently cased folder is not a clash with itself', async () => {
      await learned()
      const upper = path.join(dir, 'FLOWS')
      if (!fs.existsSync(upper)) return // a case-sensitive file system: another case is another file
      const via = path.join('FLOWS', 'Screens', 'demo-menu.screen.json')
      const code = await learn([], { host: base.host, yes: true, update: via, force: true }, deps(fakeDevice()))
      expect(code).toBe(0)
      expect(errs.join('\n')).not.toMatch(/already|also a map/)
    })

    it('still sees another folder map with that name', async () => {
      await learned()
      seed('demo-menu.screen.json', mapFile('demo-menu'), moreDir())
      const code = await learn(
        [],
        { host: base.host, yes: true, update: path.join('flows', 'screens', 'demo-menu.screen.json') },
        deps(fakeDevice(), { cfg }),
      )
      expect(code).toBe(2)
      expect(errs.join('\n')).toMatch(/more-screens\/demo-menu\.screen\.json is already a map/)
    })
  })

  it('--update without --name uses the name in the file', async () => {
    expect(await learn([], { ...base, yes: true }, deps(fakeDevice()))).toBe(0)
    lines.length = 0
    const code = await learn([], { host: base.host, yes: true, update: screenFile() }, deps(fakeDevice()))
    expect(code).toBe(0)
    expect(lines.join('\n')).toMatch(/diff against the existing map/)
  })
})

describe('screens learn: returned to start in the summary', () => {
  it('prints yes after a run that ends back on the start node', async () => {
    const dev = fakeDevice({ focus: 'b' })
    expect(await learn([], { ...base, yes: true }, deps(dev))).toBe(0)
    expect(lines.join('\n')).toMatch(/returned to start:\s+yes\n/)
    expect(dev.focus).toBe('b')
  })

  it('prints skipped with the reason, and keeps the exit code, when the app left', async () => {
    const dev = fakeDevice()
    const press = dev.keypress
    dev.keypress = async (k) => {
      await press(k)
      if (dev.keys.length === 2) dev.app = 'other'
    }
    expect(await learn([], { ...base, yes: true }, deps(dev))).toBe(1)
    expect(lines.join('\n')).toMatch(/returned to start:\s+skipped \(the run stopped on app-left\)/)
    expect(dev.keys.length).toBe(2)
  })

  it('prints no with the reason, and keeps exit 0, when no learned route leads back', async () => {
    const dev = fakeDevice({ focus: 'a' })
    // 3 presses: Up, Down, then the run stops on b; the way back (b Up) was never observed
    const code = await learn([], { ...base, yes: true, maxPresses: 3 }, deps(dev))
    expect(code).toBe(0)
    expect(dev.keys).toEqual(['Up', 'Down'])
    expect(lines.join('\n')).toMatch(/returned to start:\s+no \(no learned route back to the start node\)/)
    expect(lines.join('\n')).toMatch(/draft complete:\s+no/)
  })
})

describe('screens learn: exit codes by stop reason', () => {
  it('maps every stop reason', () => {
    for (const r of ['exhausted', 'budget', 'wall-clock', 'unreachable']) expect(stopCode(r)).toBe(0)
    expect(stopCode('aborted')).toBe(130)
    for (const r of ['return-failed', 'walk-left-screen', 'app-left', 'dialog', 'crash', 'focus-lost', 'error'])
      expect(stopCode(r)).toBe(1)
  })

  it('a budget-limited run writes its draft and exits 0', async () => {
    const dev = fakeDevice()
    expect(await learn([], { ...base, yes: true, maxPresses: 3 }, deps(dev))).toBe(0)
    expect(lines.join('\n')).toMatch(/stop reason:\s+budget/)
    expect(fs.existsSync(screenFile())).toBe(true)
  })

  const abnormal = {
    'app-left': (d) => (d.app = 'other'),
    dialog: (d) => (d.root = 'SystemDialog'),
    'focus-lost': (d) => (d.focus = 'none'),
  }
  for (const [reason, change] of Object.entries(abnormal)) {
    it(`${reason} exits 1 after writing the draft and printing the reason`, async () => {
      const dev = fakeDevice()
      const press = dev.keypress
      dev.keypress = async (k) => {
        await press(k)
        change(dev)
      }
      expect(await learn([], { ...base, yes: true }, deps(dev))).toBe(1)
      expect(lines.join('\n')).toContain(`stop reason:         ${reason}`)
      expect(fs.existsSync(screenFile())).toBe(true)
    })
  }

  it('a device error mid-run exits 1 and still writes the draft', async () => {
    const dev = fakeDevice()
    const get = dev.ecpGet
    dev.ecpGet = async () => {
      if (dev.keys.length >= 1) throw new Error('connection reset')
      return get()
    }
    expect(await learn([], { ...base, yes: true }, deps(dev))).toBe(1)
    expect(lines.join('\n')).toMatch(/stop reason:\s+error/)
    expect(fs.existsSync(screenFile())).toBe(true)
  })
})

describe('screens learn: output and write failures', () => {
  it('picks the first e2e.screens entry that is a folder, skipping map files', () => {
    fs.mkdirSync(path.join(dir, 'maps'))
    expect(outputDir({ e2e: { screens: ['one.screen.json', 'maps'] } }, dir)).toBe('maps')
    expect(outputDir({ e2e: { screens: ['one.screen.json'] } }, dir)).toBe(path.join('flows', 'screens'))
    expect(outputDir({ e2e: { screens: ['new-dir', 'maps'] } }, dir)).toBe('maps')
    expect(outputDir({ e2e: { screens: ['new-dir'] } }, dir)).toBe('new-dir')
  })

  it('learn writes into the folder when the first setting entry is a map file', async () => {
    fs.mkdirSync(path.join(dir, 'maps'))
    const cfg = { e2e: { screens: ['one.screen.json', 'maps'] } }
    expect(await learn([], { ...base, yes: true }, deps(fakeDevice(), { cfg }))).toBe(0)
    expect(fs.existsSync(path.join(dir, 'maps', 'demo-menu.screen.json'))).toBe(true)
  })

  it('exits 2 before the lease when the output folder cannot exist (a file is in the way)', async () => {
    fs.writeFileSync(path.join(dir, 'blocked'), 'x')
    const dev = fakeDevice()
    expect(await learn([], { ...base, yes: true, out: 'blocked/demo-menu.screen.json' }, deps(dev))).toBe(2)
    expect(errs.join('\n')).toMatch(/cannot write to/)
    expect(log).toEqual([])
    expect(dev.keys).toEqual([])
  })

  // chmod does not make a folder unwritable on Windows, and root ignores it
  it.skipIf(process.platform === 'win32' || (process.getuid && process.getuid() === 0))(
    'exits 2 before the lease when the folder is read-only',
    async () => {
      const ro = path.join(dir, 'ro')
      fs.mkdirSync(ro)
      fs.chmodSync(ro, 0o500)
      try {
        const dev = fakeDevice()
        expect(await learn([], { ...base, yes: true, out: 'ro/demo-menu.screen.json' }, deps(dev))).toBe(2)
        expect(log).toEqual([])
      } finally {
        fs.chmodSync(ro, 0o700)
      }
    },
  )

  it('saves the draft to a temp file when the write fails after the exploration', async () => {
    const dev = fakeDevice()
    const press = dev.keypress
    dev.keypress = async (k) => {
      await press(k)
      if (!fs.existsSync(path.join(dir, 'o2.lock'))) {
        fs.writeFileSync(path.join(dir, 'o2.lock'), '')
        fs.rmSync(path.join(dir, 'o'), { recursive: true })
        fs.writeFileSync(path.join(dir, 'o'), 'now a file')
      }
    }
    fs.mkdirSync(path.join(dir, 'o'))
    expect(await learn([], { ...base, yes: true, out: 'o/demo-menu.screen.json' }, deps(dev))).toBe(1)
    const m = /saved to (.+)$/m.exec(errs.join('\n'))
    expect(m).not.toBe(null)
    expect(JSON.parse(fs.readFileSync(m[1], 'utf8')).name).toBe('demo-menu')
    fs.rmSync(m[1])
  })

  it('never overwrites a file that appeared during the run without --force, and leaves no temp file', async () => {
    const dev = fakeDevice()
    const press = dev.keypress
    dev.keypress = async (k) => {
      await press(k)
      fs.mkdirSync(path.dirname(screenFile()), { recursive: true })
      fs.writeFileSync(screenFile(), 'created meanwhile')
    }
    expect(await learn([], { ...base, yes: true }, deps(dev))).toBe(2)
    expect(fs.readFileSync(screenFile(), 'utf8')).toBe('created meanwhile')
    expect(fs.readdirSync(path.dirname(screenFile())).filter((n) => n.endsWith('.tmp'))).toEqual([])
    expect(errs.join('\n')).toMatch(/saved to/)
    for (const m of errs.join('\n').matchAll(/saved to (.+)$/gm)) fs.rmSync(m[1], { force: true })
  })

  it('a successful write leaves no temp file', async () => {
    expect(await learn([], { ...base, yes: true }, deps(fakeDevice()))).toBe(0)
    expect(fs.readdirSync(path.dirname(screenFile()))).toEqual(['demo-menu.screen.json'])
  })
})

describe('screens learn: validation gates and usage checks', () => {
  afterEach(() => vi.restoreAllMocks())
  const summary = { reached: [], neverReached: [], exits: 0, presses: 0, stopReason: 'exhausted', contradicted: [] }

  it('an invalid draft exits 3 and writes nothing', async () => {
    vi.spyOn(learnLib, 'explore').mockResolvedValue({
      draft: { name: 'demo-menu' },
      validation: { ok: false, findings: [{ severity: 'error', rule: 'S1', message: 'bad' }] },
      partial: false,
      keyLog: [],
      summary,
    })
    expect(await learn([], { ...base, yes: true }, deps(fakeDevice()))).toBe(3)
    expect(fs.existsSync(screenFile())).toBe(false)
  })

  it('an invalid merge exits 3 and leaves the file as it was', async () => {
    expect(await learn([], { ...base, yes: true }, deps(fakeDevice()))).toBe(0)
    const before = fs.readFileSync(screenFile(), 'utf8')
    vi.spyOn(learnLib, 'mergeUpdate').mockReturnValue({
      map: { name: 'demo-menu' },
      diff: {
        empty: true,
        edges: { added: [], changed: [], removed: [] },
        composites: { added: [], changed: [], removed: [] },
      },
      validation: { ok: false, findings: [{ severity: 'error', rule: 'S1', message: 'bad' }] },
    })
    const o = { ...base, yes: true, update: screenFile(), force: true }
    expect(await learn([], o, deps(fakeDevice()))).toBe(3)
    expect(fs.readFileSync(screenFile(), 'utf8')).toBe(before)
  })

  it('--update with --out, and --update with --dry-run, are usage errors', async () => {
    expect(await learn([], { ...base, yes: true }, deps(fakeDevice()))).toBe(0)
    log.length = 0
    const dev = fakeDevice()
    expect(await learn([], { ...base, yes: true, update: screenFile(), out: 'y.screen.json' }, deps(dev))).toBe(2)
    expect(errs.join('\n')).toMatch(/--update and --out/)
    errs.length = 0
    expect(await learn([], { ...base, update: screenFile(), dryRun: true }, deps(dev))).toBe(2)
    expect(errs.join('\n')).toMatch(/--update and --dry-run/)
    expect(log).toEqual([])
    expect(dev.reads).toBe(0)
  })

  it('--update with a file of another name exits 2 before the lease', async () => {
    expect(await learn([], { ...base, yes: true }, deps(fakeDevice()))).toBe(0)
    log.length = 0
    expect(await learn([], { ...base, name: 'other-menu', yes: true, update: screenFile() }, deps(fakeDevice()))).toBe(
      2,
    )
    expect(errs.join('\n')).toMatch(/not "other-menu"/)
    expect(log).toEqual([])
  })

  it('--max-presses outside 1 to 1000 exits 2', async () => {
    for (const n of [0, 1001]) {
      const dev = fakeDevice()
      expect(await learn([], { ...base, yes: true, maxPresses: n }, deps(dev))).toBe(2)
      expect(log).toEqual([])
    }
  })

  it('an empty --host is a usage error for learn and check, and does not fall back to ROKU_HOST', async () => {
    const saved = process.env.ROKU_HOST
    process.env.ROKU_HOST = '10.9.9.9'
    try {
      expect(await learn([], { ...base, yes: true, host: '' }, deps(fakeDevice()))).toBe(2)
      expect(await checkHost([], { host: '  ' }, deps(fakeDevice()))).toBe(2)
      expect(log).toEqual([])
    } finally {
      if (saved === undefined) delete process.env.ROKU_HOST
      else process.env.ROKU_HOST = saved
    }
  })

  it('the diff says when the merge drops an edge this run saw wrap', () => {
    const diff = {
      empty: false,
      edges: {
        added: [],
        changed: [],
        removed: [
          { from: 'a', key: 'Down', to: 'b' },
          { from: 'z', key: 'Up', to: 'a' },
        ],
      },
      composites: { added: [], changed: [], removed: [] },
    }
    printDiff({ out: (l) => lines.push(l) }, diff, { composites: { a: { wrap: ['Down'] } } })
    const text = lines.join('\n')
    expect(text).toMatch(/dropped edge:\s+a Down -> "b" \(this run saw Down wrap on a/)
    expect(text).toMatch(/not observed:\s+z Up -> "a".*kept in the file/)
  })
})

describe('screens learn: same screen after the prompt', () => {
  const tty = (dev, ask) => deps(dev, { isTTY: true, ask })

  it('refuses when the device moved to another screen or another node while the question waited', async () => {
    for (const change of [
      (d) => {
        d.ids = ['x', 'y', 'z']
        d.focus = 'x'
      },
      (d) => (d.focus = 'b'),
    ]) {
      const dev = fakeDevice()
      const code = await learn(
        [],
        base,
        tty(dev, async () => (change(dev), true)),
      )
      expect(code).toBe(2)
      expect(errs.join('\n')).toMatch(/screen changed while the question waited/)
      expect(dev.keys).toEqual([])
      expect(fs.existsSync(screenFile())).toBe(false)
      errs.length = 0
    }
  })

  it('goes ahead when it is the same screen', async () => {
    const dev = fakeDevice()
    expect(
      await learn(
        [],
        base,
        tty(dev, async () => true),
      ),
    ).toBe(0)
    expect(dev.keys.length).toBeGreaterThan(0)
  })
})

describe('screens learn: write failure keeps the stop code, rescue file is private', () => {
  it('a Ctrl-C run whose target appeared meanwhile still exits 130', async () => {
    const dev = fakeDevice()
    const ctl = new AbortController()
    const press = dev.keypress
    dev.keypress = async (k) => {
      await press(k)
      fs.mkdirSync(path.dirname(screenFile()), { recursive: true })
      fs.writeFileSync(screenFile(), 'created meanwhile')
      ctl.abort()
    }
    expect(await learn([], { ...base, yes: true }, deps(dev, { signal: ctl.signal }))).toBe(130)
    expect(errs.join('\n')).toMatch(/saved to/)
    for (const m of errs.join('\n').matchAll(/saved to (.+)$/gm))
      fs.rmSync(path.dirname(m[1]), { recursive: true, force: true })
  })

  it('an abnormal run whose write fails exits 1 and the rescue file sits in its own folder', async () => {
    const dev = fakeDevice()
    const press = dev.keypress
    dev.keypress = async (k) => {
      await press(k)
      dev.app = 'other'
      fs.mkdirSync(path.dirname(screenFile()), { recursive: true })
      fs.writeFileSync(screenFile(), 'created meanwhile')
    }
    expect(await learn([], { ...base, yes: true }, deps(dev))).toBe(1)
    const m = /saved to (.+)$/m.exec(errs.join('\n'))
    expect(path.basename(path.dirname(m[1]))).toMatch(/^brighttest-screen-/)
    // mode bits are not enforced on Windows
    if (process.platform !== 'win32') expect(fs.statSync(path.dirname(m[1])).mode & 0o077).toBe(0)
    fs.rmSync(path.dirname(m[1]), { recursive: true, force: true })
  })
})

// A child process with the real lease registry and a real SIGINT. Events go to stderr as they happen.
function signalChild(body) {
  const script = path.join(dir, 'child.cjs')
  fs.writeFileSync(
    script,
    `
const fs = require('fs')
const path = require('path')
const root = process.argv[2]
const registry = require(path.join(root, 'lib/lease/registry.js'))
const { learn, checkHost } = require(path.join(root, 'lib/e2e/screens-cli.js'))
const ev = (s) => fs.writeSync(2, s + '\\n')
const ids = ['a', 'b', 'c']
const dev = { focus: 'a', n: 0 }
dev.ecpGet = async () => {
  if (global.onRead) await global.onRead()
  return { status: 200, text: '<sgnodes><status>OK</status><All_Nodes><MainScene name="scene" bounds="{0, 0, 1920, 1080}" visible="true">' +
  ids.map((id, i) => '<Button name="' + id + '" bounds="{100, ' + (100 + i * 100) + ', 100, 60}" focusable="true" visible="true"' + (id === dev.focus ? ' focused="true"' : '') + '/>').join('') +
  '</MainScene></All_Nodes></sgnodes>' }
}
dev.activeApp = async () => ({ id: 'dev', home: false })
dev.keypress = async (key) => {
  ev('press ' + key)
  const i = ids.indexOf(dev.focus)
  if (key === 'Down' && i < 2) dev.focus = ids[i + 1]
  if (key === 'Up' && i > 0) dev.focus = ids[i - 1]
  if (global.onPress) await global.onPress(++dev.n)
}
const lease = { record: { holder: { childPids: [] } }, release: (why) => { ev('release ' + (why || 'finally')); if (lease._onRelease) lease._onRelease() } }
const deps = {
  cwd: process.argv[3], cfg: null, isTTY: false, out: () => {}, err: () => {},
  createDevice: () => dev,
  acquireForLane: async () => { registry.registerHeld(lease); ev('acquire'); return { lease } },
}
const sig = async (n) => { for (let i = 0; i < n; i++) { process.kill(process.pid, 'SIGINT'); await new Promise((r) => setTimeout(r, 40)) } await new Promise((r) => setTimeout(r, 100)) }
process.on('exit', (c) => ev('exit ' + c))
${body}
`,
  )
  const r = spawnSync(process.execPath, [script, path.resolve(__dirname, '..'), dir], {
    encoding: 'utf8',
    timeout: 30000,
  })
  return { ...r, events: r.stderr.split('\n').filter(Boolean) }
}

describe('screens: Ctrl-C and the lease, real signals', () => {
  realSignals('a Ctrl-C while only the plan is read releases the lease', () => {
    const r =
      signalChild(`global.onRead = (() => { let done = false; return async () => { if (!done) { done = true; await sig(1) } } })()
learn([], { host: '10.0.0.5', name: 'demo-menu', yes: true }, deps).then((c) => ev('done ' + c))`)
    expect(r.events).toContain('release signal')
    expect(r.events.filter((e) => e.startsWith('release')).length).toBe(1)
  })

  realSignals('a Ctrl-C during check --host releases the lease', () => {
    fs.mkdirSync(path.join(dir, 'flows', 'screens'), { recursive: true })
    const r = signalChild(`global.onRead = async () => { await sig(1) }
checkHost([], { host: '10.0.0.5' }, deps).then((c) => ev('done ' + c))`)
    expect(r.events).toContain('release signal')
    expect(r.events.filter((e) => e.startsWith('release')).length).toBe(1)
  })

  realSignals('a second Ctrl-C during exploration releases the lease and exits 130', () => {
    const r =
      signalChild(`global.onPress = async (n) => { if (n === 1) await sig(2) ; if (n > 1) await new Promise((r) => setTimeout(r, 2000)) }
learn([], { host: '10.0.0.5', name: 'demo-menu', yes: true }, deps).then((c) => ev('done ' + c))`)
    expect(r.status).toBe(130)
    expect(r.events).toContain('release signal')
    expect(r.events.filter((e) => e.startsWith('release')).length).toBe(1)
  })

  realSignals('one Ctrl-C during exploration releases once, in the finally, after the run stopped', () => {
    const r = signalChild(`global.onPress = async (n) => { if (n === 1) await sig(1) }
learn([], { host: '10.0.0.5', name: 'demo-menu', yes: true }, deps).then((c) => ev('done ' + c))`)
    expect(r.events.filter((e) => e.startsWith('release'))).toEqual(['release finally'])
    expect(r.events).toContain('done 130')
    expect(r.events.indexOf('release finally')).toBeLessThan(r.events.indexOf('done 130'))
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

  it('a tree read error exits 1', async () => {
    lib({ other: map('other') })
    const dev = fakeDevice()
    dev.ecpGet = async () => {
      throw new Error('connection reset')
    }
    expect(await checkHost([], { host: '10.0.0.5' }, deps(dev))).toBe(1)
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

  it('help says an unchanged edge keeps ref and note and a changed edge replaces them', () => {
    const text = run('--help').stdout.replace(/\s+/g, ' ')
    expect(text).toContain('Kept as they are: complete, provenance, match and nodes.')
    expect(text).toContain(
      "An unchanged edge keeps its ref and note; a changed edge and a composite this run saw replace the file's entry",
    )
    expect(text).not.toMatch(/provenance, match, ref and note/)
  })

  it('exits 2 on a non-arrow key or no terminal without --yes', () => {
    expect(run('learn', '--name', 'demo-menu', '--keys', 'Up,Home', '--host', '10.0.0.5', '--yes').status).toBe(2)
    const r = run('learn', '--name', 'demo-menu', '--host', '10.0.0.5')
    expect(r.status).toBe(2)
    expect(r.stderr).toMatch(/--yes/)
  })

  it('rejects flags that belong to the other action, and an empty --host', () => {
    expect(run('check', '--force').status).toBe(2)
    expect(run('check', '--name', 'x').status).toBe(2)
    expect(run('learn', '--name', 'demo-menu', '--json', '--yes', '--host', '10.0.0.5').status).toBe(2)
    expect(run('learn', '--name', 'demo-menu', '--yes', '--host=').status).toBe(2)
    fs.mkdirSync(path.join(dir, 'flows', 'screens'), { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'flows', 'screens', 'ok.screen.json'),
      JSON.stringify({
        schema: 'brighttest-screen/v1',
        name: 'ok',
        provenance: { author: 'agent' },
        match: { present: ['a'] },
        edges: [],
      }),
    )
    expect(run('check').status).toBe(0) // the library is valid, so only the empty host can make this exit 2
    expect(run('check', '--host=').status).toBe(2)
  })

  it('offline check is unchanged', () => {
    fs.mkdirSync(path.join(dir, 'flows', 'screens'), { recursive: true })
    expect(run('check').status).toBe(3)
    expect(run('check', './nope').status).toBe(2)
  })
})
