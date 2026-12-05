import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const sm = require('../lib/e2e/screen-maps')

const good = () => ({
  schema: 'brighttest-screen/v1',
  name: 'settings-menu',
  description: 'Settings panel',
  provenance: { author: 'agent', createdFrom: 'components/panel.brs', date: '2026-12-02' },
  match: { present: ['saveA', 'toggle'], focusWithin: 'panel' },
  nodes: { applyBtn: { subtype: 'Button', text: 'Apply' } },
  composites: { toggle: { inner: { Down: 2, Up: 2 }, wrap: [] } },
  complete: true,
  edges: [
    { from: 'saveA', key: 'Down', to: 'saveB', ref: 'components/panel.brs:4' },
    { from: 'saveA', key: 'Up', to: null },
    { from: 'menu', key: 'Right', to: ['tabHome', 'tabSearch'], note: 'returns to the last tab' },
    { from: 'saveA', key: 'Left', to: { screen: 'side-nav' } },
    { from: 'banner', key: 'Down', to: 'rowA', when: { absent: ['promo'] } },
  ],
})

const rules = (doc, opts) => sm.validateMap(doc, opts).findings.filter((f) => f.severity === 'error')
const only = (doc, rule, opts) => rules(doc, opts).filter((f) => f.rule === rule)

describe('screen maps: validation rules', () => {
  it('accepts a good map', () => {
    expect(sm.validateMap(good(), { fileBase: 'settings-menu' })).toEqual({ ok: true, findings: [] })
  })

  it('S1 unreadable, directory, over 1 MB, not JSON', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-s1-'))
    try {
      const big = path.join(dir, 'big.screen.json')
      fs.writeFileSync(big, ' '.repeat(sm.MAX_BYTES + 1))
      const bad = path.join(dir, 'bad.screen.json')
      fs.writeFileSync(bad, '{ nope')
      fs.mkdirSync(path.join(dir, 'dir.screen.json'))
      for (const f of [big, bad, path.join(dir, 'dir.screen.json'), path.join(dir, 'missing.screen.json')]) {
        const r = sm.loadMapFile(f, { root: dir })
        expect(r.map).toBeNull()
        expect(r.findings[0].rule).toBe('S1')
      }
      expect(sm.loadMapFile(bad, { root: dir }).findings[0].message).toBe('not valid JSON')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('S2 schema missing or unknown', () => {
    const a = good()
    delete a.schema
    expect(only(a, 'S2')[0].pointer).toBe('/schema')
    expect(only({ ...good(), schema: 'brighttest-screen/v9' }, 'S2')).toHaveLength(1)
  })

  it('S3 unknown key at every level', () => {
    const d = good()
    d.extra = 1
    d.provenance.extra = 1
    d.match.extra = 1
    d.composites.toggle.extra = 1
    d.edges[0].extra = 1
    d.edges[4].when.extra = 1
    d.edges[3].to.extra = 1
    const p = only(d, 'S3')
      .map((f) => f.pointer)
      .sort()
    expect(p).toEqual(
      [
        '/extra',
        '/provenance/extra',
        '/match/extra',
        '/composites/toggle/extra',
        '/edges/0/extra',
        '/edges/4/when/extra',
        '/edges/3/to/extra',
      ].sort(),
    )
  })

  it('S4 wrong type, range and caps', () => {
    const d = good()
    d.description = 'x'.repeat(301)
    d.complete = 'yes'
    d.composites.toggle.inner.Down = 0
    d.edges[0].observed = 0
    d.provenance.date = '2026-13-40'
    d.provenance.author = 'robot'
    d.match.present = ['a', 5]
    delete d.edges[1].to
    const p = only(d, 'S4').map((f) => f.pointer)
    for (const want of [
      '/description',
      '/complete',
      '/composites/toggle/inner/Down',
      '/edges/0/observed',
      '/provenance/date',
      '/provenance/author',
      '/match/present/1',
      '/edges/1/to',
    ])
      expect(p).toContain(want)
    const many = good()
    many.edges = Array.from({ length: 2001 }, () => ({ from: 'a', key: 'Up', to: null }))
    expect(only(many, 'S4').map((f) => f.pointer)).toContain('/edges')
    expect(only({ ...good(), edges: 'no' }, 'S4')).toHaveLength(1)
    expect(only([], 'S4')[0].pointer).toBe('')
  })

  it('S5 non-arrow key in key, inner and wrap', () => {
    const d = good()
    d.edges[0].key = 'Back'
    d.composites.toggle.inner.Select = 1
    d.composites.toggle.wrap = ['Home']
    expect(
      only(d, 'S5')
        .map((f) => f.pointer)
        .sort(),
    ).toEqual(['/composites/toggle/inner/Select', '/composites/toggle/wrap/0', '/edges/0/key'])
  })

  it('S5 Select in wrap, and Back, Home and Lit keys on an edge, list the allowed keys', () => {
    const w = good()
    w.composites.toggle.wrap = ['Select']
    expect(only(w, 'S5').map((f) => f.pointer)).toEqual(['/composites/toggle/wrap/0'])
    for (const key of ['Back', 'Home', 'Lit_a', 'Play', 'select']) {
      const d = good()
      d.edges[0].key = key
      const f = only(d, 'S5')
      expect(f.map((x) => x.pointer)).toEqual(['/edges/0/key'])
      expect(f[0].message).toContain('Up, Down, Left, Right, Select')
      expect(only(d, 'S16')).toHaveLength(0)
    }
  })

  it('Select is valid on an exit to a named screen', () => {
    const d = good()
    d.edges.push({ from: 'saveA', key: 'Select', to: { screen: 'about-screen' } })
    expect(sm.validateMap(d, { fileBase: 'settings-menu' })).toEqual({ ok: true, findings: [] })
  })

  it('S16 Select on a node ref, a node list, null and an unnamed exit', () => {
    const bad = ['saveB', ['saveB', 'saveC'], null, { screen: null }]
    for (const to of bad) {
      const d = good()
      d.edges.push({ from: 'saveA', key: 'Select', to })
      const f = rules(d)
      expect(f.map((x) => [x.rule, x.pointer])).toEqual([['S16', '/edges/5']])
      expect(f[0].message).toBe('"Select" is only allowed on an exit to a named screen (to: { "screen": "<name>" })')
    }
  })

  it('S16 is not added on top of a malformed "to"', () => {
    const d = good()
    d.edges.push({ from: 'saveA', key: 'Select', to: ['only'] }, { from: 'saveA', key: 'Select', to: 7 })
    expect(only(d, 'S16')).toHaveLength(0)
    expect(only(d, 'S10').map((f) => f.pointer)).toEqual(['/edges/5/to'])
    expect(only(d, 'S4').map((f) => f.pointer)).toEqual(['/edges/6/to'])
  })

  it('S8 applies to Select edges', () => {
    const d = good()
    d.edges.push(
      { from: 'saveA', key: 'Select', to: { screen: 'one' } },
      { from: 'saveA', key: 'Select', to: { screen: 'one' } },
      { from: 'saveA', key: 'Select', to: { screen: 'two' } },
    )
    expect(only(d, 'S8').map((f) => f.pointer)).toEqual(['/edges/7'])
  })

  it('S6 dangerous alias, empty and unknown-key selectors', () => {
    const d = good()
    d.nodes = JSON.parse(
      '{"__proto__": {"id":"a"}, "constructor": {"id":"a"}, "prototype": {"id":"a"}, "empty": {}, "odd": {"colour":"red"}}',
    )
    expect(
      only(d, 'S6')
        .map((f) => f.pointer)
        .sort(),
    ).toEqual(['/nodes/__proto__', '/nodes/constructor', '/nodes/empty', '/nodes/odd/colour', '/nodes/prototype'])
  })

  it('S7 name not a slug or not the file base name', () => {
    expect(only({ ...good(), name: 'Bad Name' }, 'S7')).toHaveLength(1)
    expect(only(good(), 'S7', { fileBase: 'other' })).toHaveLength(1)
    expect(only(good(), 'S7', { fileBase: 'settings-menu' })).toHaveLength(0)
  })

  it('S8 same from, key and when with a different to', () => {
    const d = good()
    d.edges.push({ from: 'saveA', key: 'Down', to: 'other' })
    expect(only(d, 'S8')[0].pointer).toBe('/edges/5')
    const okd = good()
    okd.edges.push({ from: 'saveA', key: 'Down', to: 'other', when: { present: ['x'] } })
    expect(only(okd, 'S8')).toHaveLength(0)
  })

  it('S8 compares canonical forms: reordered when and to lists, empty when', () => {
    const d = good()
    d.edges = [
      { from: 'a', key: 'Up', to: ['x', 'y'], when: { present: ['p', 'q'], absent: ['z'] } },
      { from: 'a', key: 'Up', to: ['y', 'x'], when: { absent: ['z', 'z'], present: ['q', 'p'] } },
      { from: 'b', key: 'Up', to: 'x' },
      { from: 'b', key: 'Up', to: 'x', when: {} },
      { from: 'b', key: 'Up', to: 'x', when: { present: [] } },
    ]
    expect(only(d, 'S8')).toHaveLength(0)
    d.edges.push({ from: 'b', key: 'Up', to: 'other', when: {} })
    expect(only(d, 'S8').map((f) => f.pointer)).toEqual(['/edges/5'])
  })

  it('S9 an edge leaves a composite on a wrap key', () => {
    const d = good()
    d.composites.toggle.wrap = ['Down']
    d.edges.push({ from: 'toggle', key: 'Down', to: 'saveC' })
    expect(only(d, 'S9')[0].pointer).toBe('/edges/5')
  })

  it('S10 to list with duplicates or fewer than 2 entries', () => {
    const d = good()
    d.edges[2].to = ['a', 'a']
    d.edges[0].to = ['only']
    expect(
      only(d, 'S10')
        .map((f) => f.pointer)
        .sort(),
    ).toEqual(['/edges/0/to', '/edges/2/to'])
  })

  it('S11 match.present empty', () => {
    const d = good()
    d.match.present = []
    expect(only(d, 'S11')[0].pointer).toBe('/match/present')
  })

  it('S12 unsafe text in free-text fields', () => {
    const d = good()
    d.description = 'see /Users/someone/app/file.brs'
    d.edges[0].note = 'fetch https://user:pw@example.com/x'
    d.provenance.createdFrom = 'token abcdef0123456789abcdef0123456789abcd'
    d.nodes.applyBtn.text = 'Bearer abcdef123456'
    expect(
      only(d, 'S12')
        .map((f) => f.pointer)
        .sort(),
    ).toEqual(['/description', '/edges/0/note', '/nodes/applyBtn/text', '/provenance/createdFrom'])
  })
})

describe('screen maps: files, library and references', () => {
  let root
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-lib-'))
    fs.mkdirSync(path.join(root, 'flows', 'screens'), { recursive: true })
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))
  const put = (rel, doc) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), typeof doc === 'string' ? doc : JSON.stringify(doc))
  }
  const named = (name, present = ['a']) => ({ ...good(), name, match: { present }, edges: [] })

  it('library path rule: directory, non-recursive, sorted, only .screen.json', () => {
    put('flows/screens/b-screen.screen.json', named('b-screen', ['b']))
    put('flows/screens/a-screen.screen.json', named('a-screen', ['a1', 'a2']))
    put('flows/screens/notes.json', '{}')
    put('flows/screens/deep/c-screen.screen.json', named('c-screen', ['c']))
    const lib = sm.loadLibrary(['flows/screens'], { root })
    expect(lib.findings).toEqual([])
    expect(lib.maps.map((m) => m.name)).toEqual(['a-screen', 'b-screen'])
  })

  it('a bad file is reported with its file name and left out', () => {
    put('flows/screens/a.screen.json', named('wrong'))
    const lib = sm.loadLibrary(['flows/screens'], { root })
    expect(lib.maps).toEqual([])
    expect(lib.findings[0]).toMatchObject({ rule: 'S7', file: path.join('flows', 'screens', 'a.screen.json') })
  })

  it('S13 two files with the same name', () => {
    put('flows/screens/a.screen.json', named('a'))
    put('flows/other/a.screen.json', named('a'))
    const lib = sm.loadLibrary(['flows/screens', 'flows/other'], { root })
    expect(lib.findings.filter((f) => f.rule === 'S13')).toHaveLength(1)
    expect(lib.maps).toHaveLength(1)
  })

  it('library entries that dangle or cannot be read are S1 findings, not throws', () => {
    fs.symlinkSync(path.join(root, 'gone'), path.join(root, 'dangling'))
    fs.mkdirSync(path.join(root, 'locked'))
    fs.chmodSync(path.join(root, 'locked'), 0o000)
    try {
      const lib = sm.loadLibrary(['dangling', 'locked', 'absent'], { root })
      const s1 = lib.findings.filter((f) => f.rule === 'S1')
      expect(s1.length).toBeGreaterThanOrEqual(2)
      for (const f of lib.findings) expect(JSON.stringify(f)).not.toContain(root)
      expect(sm.loadLibrary('flows/screens', { root }).findings[0].rule).toBe('S15')
    } finally {
      fs.chmodSync(path.join(root, 'locked'), 0o755)
    }
  })

  it('S13 a name chosen twice by one flow', () => {
    put('flows/screens/a.screen.json', named('a'))
    put('flows/extra/a.screen.json', named('a'))
    const lib = sm.loadLibrary(['flows/screens'], { root })
    const r = sm.selectForFlow(lib, ['a', 'extra/a.screen.json'], { root, flowDir: path.join(root, 'flows') })
    expect(r.findings.filter((f) => f.rule === 'S13')).toHaveLength(1)
    expect(r.findings[0].message).not.toContain(root)
  })

  it('messages escape user text', () => {
    const d = good()
    d.bad_key = 1
    const m = only(d, 'S3')[0].message
    expect(m).toBe('unknown key "bad_key"')
    d['x\u001b[31m\ny'] = 1
    const msgs = only(d, 'S3')
      .map((f) => f.message)
      .join('')
    expect(msgs.includes(String.fromCharCode(27)) || msgs.includes('\n')).toBe(false)
  })

  it('S13 a flow names a map not in the library', () => {
    put('flows/screens/a.screen.json', named('a'))
    const lib = sm.loadLibrary(['flows/screens'], { root })
    const ok = sm.selectForFlow(lib, ['a'], { root, flowDir: path.join(root, 'flows') })
    expect(ok.findings).toEqual([])
    expect(ok.maps.map((m) => m.name)).toEqual(['a'])
    const miss = sm.selectForFlow(lib, ['nope'], { root, flowDir: path.join(root, 'flows') })
    expect(miss.findings[0]).toMatchObject({ rule: 'S13', pointer: '/config/screens/0' })
    expect(sm.selectForFlow(lib, undefined, { root }).maps).toHaveLength(1)
    expect(sm.selectForFlow(lib, [], { root }).maps).toEqual([])
  })

  it('a flow can name a map file outside the library, relative to the flow', () => {
    put('flows/screens/a.screen.json', named('a'))
    put('flows/extra/x.screen.json', named('x', ['x']))
    const lib = sm.loadLibrary(['flows/screens'], { root })
    const r = sm.selectForFlow(lib, ['extra/x.screen.json', 'a'], { root, flowDir: path.join(root, 'flows') })
    expect(r.findings).toEqual([])
    expect(r.maps.map((m) => m.name)).toEqual(['x', 'a'])
  })

  it('S14 path outside the root or through a symlink out of it', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-out-'))
    try {
      fs.writeFileSync(path.join(outside, 'z.screen.json'), JSON.stringify(named('z')))
      fs.symlinkSync(outside, path.join(root, 'link'))
      const r = sm.resolveReference(['../elsewhere', 'link', 'flows/screens'], { root })
      expect(r.findings.map((f) => f.rule)).toEqual(['S14', 'S14'])
      expect(r.paths).toHaveLength(1)
      const lib = sm.loadLibrary(['link'], { root })
      expect(lib.findings[0].rule).toBe('S14')
      expect(sm.loadMapFile(path.join(root, 'link', 'z.screen.json'), { root }).findings[0].rule).toBe('S14')
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it('S15 reference of the wrong type', () => {
    for (const bad of [5, { a: 1 }, true, [1], ['']])
      expect(sm.resolveReference(bad, { root }).findings[0].rule).toBe('S15')
    expect(sm.resolveReference('flows/screens', { root }).findings).toEqual([])
    expect(sm.selectForFlow({ maps: [] }, 'a', { root }).findings[0].rule).toBe('S15')
  })

  it('warnings never fail the load', () => {
    put('flows/screens/a.screen.json', {
      ...named('a', ['x']),
      edges: [{ from: 'x', key: 'Up', to: { screen: 'gone' } }],
    })
    put('flows/screens/b.screen.json', { ...named('b', ['x', 'y']), provenance: { author: 'capture' } })
    const lib = sm.loadLibrary(['flows/screens'], { root })
    expect(lib.findings).toEqual([])
    expect(lib.maps).toHaveLength(2)
    expect(lib.warnings.map((w) => w.rule).sort()).toEqual(['W1', 'W2', 'W3'])
  })
})

describe('screen maps: strict keys, writer, schema', () => {
  it('strict keys on selectors are S6 and on edges S3, so nothing unknown passes', () => {
    const d = good()
    d.nodes.applyBtn.bogus = 1
    expect(only(d, 'S6')[0].pointer).toBe('/nodes/applyBtn/bogus')
  })

  it('round-trips through the writer byte for byte and in canonical order', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-w-'))
    try {
      const shuffled = good()
      const rev = (o) => Object.fromEntries(Object.entries(o).reverse())
      const scrambled = rev({ ...shuffled, edges: shuffled.edges.map(rev), match: rev(shuffled.match) })
      expect(Object.keys(scrambled)[0]).not.toBe('schema')
      const file = sm.writeMap(scrambled, 'flows/screens', { root })
      expect(path.basename(file)).toBe('settings-menu.screen.json')
      const text = fs.readFileSync(file, 'utf8')
      expect(text.endsWith('}\n')).toBe(true)
      const written = JSON.parse(text)
      const canonicalTop = sm.facts().keys.top.filter((k) => k in written)
      expect(Object.keys(written)).toEqual(canonicalTop)
      expect(Object.keys(written.edges[0])).toEqual(['from', 'key', 'to', 'ref'])
      expect(Object.keys(written.match)).toEqual(['present', 'focusWithin'])
      const back = sm.loadMapFile(file, { root })
      expect(back.findings).toEqual([])
      expect(JSON.parse(JSON.stringify(back.map))).toEqual(JSON.parse(JSON.stringify(shuffled)))
      expect(sm.serialize(back.map)).toBe(text)
      expect(() => sm.writeMap(good(), 'flows/screens', { root })).toThrow(/already exists/)
      sm.writeMap(good(), 'flows/screens', { root, overwrite: true })
      expect(fs.readdirSync(path.dirname(file))).toEqual(['settings-menu.screen.json'])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('the writer refuses an invalid map and a directory outside the root', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-w2-'))
    try {
      const bad = good()
      bad.edges[0].key = 'Home'
      expect(() => sm.writeMap(bad, 'screens', { root })).toThrow(/S5/)
      expect(() => sm.writeMap(good(), '../outside', { root })).toThrow(/outside the project root/)
      expect(fs.readdirSync(root)).toEqual([])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('committed JSON Schema matches jsonSchema()', () => {
    const file = path.join(__dirname, '..', 'lib', 'e2e', 'screen-v1.schema.json')
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(sm.jsonSchema())
    expect(sm.jsonSchema().additionalProperties).toBe(false)
  })

  it('committed JSON Schema allows Select on an edge key only, not on wrap', () => {
    const file = path.join(__dirname, '..', 'lib', 'e2e', 'screen-v1.schema.json')
    const schema = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(schema.properties.edges.items.properties.key.enum).toEqual(['Up', 'Down', 'Left', 'Right', 'Select'])
    expect(schema.properties.composites.additionalProperties.properties.wrap.items.enum).toEqual([
      'Up',
      'Down',
      'Left',
      'Right',
    ])
    expect(schema.description).toContain('Select only on a named exit')
  })

  it('facts() lists the schema id, keys, caps and rules S1-S16', () => {
    const f = sm.facts()
    expect(f.schema).toBe('brighttest-screen/v1')
    expect(f.rules).toHaveLength(16)
    expect(f.rules).toContain('S16')
    expect(f.exitKeys).toEqual(['Up', 'Down', 'Left', 'Right', 'Select'])
    expect(f.keys.edge).toContain('from')
    expect(f.arrowKeys).toEqual(['Up', 'Down', 'Left', 'Right'])
  })
})
