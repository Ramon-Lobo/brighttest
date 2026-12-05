import { describe, it, expect, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createTrace, buildDraft, writeDrafts, noteStep } from '../lib/e2e/route-draft.js'

const tmps = []
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-route-draft-'))
  tmps.push(d)
  return d
}
afterEach(() => {
  while (tmps.length) fs.rmSync(tmps.pop(), { recursive: true, force: true })
})

const trace = (screens, steps) => {
  const t = createTrace()
  for (const [key, label, ids] of screens) t.screens.set(key, { label, ids })
  t.steps.push(...steps)
  return t
}
const step = (screenKey, from, key, to, toScreenKey = screenKey) => ({ screenKey, from, key, to, toScreenKey })

describe('buildDraft', () => {
  it('turns one screen into one draft with sorted edges and exact output', () => {
    const t = trace(
      [['S:aaaaaaaaaaaa', 'Home Menu', ['btnA', 'btnB']]],
      [step('S:aaaaaaaaaaaa', '#btnB', 'Up', '#btnA'), step('S:aaaaaaaaaaaa', '#btnA', 'Right', '#btnB')],
    )
    const { drafts, summary } = buildDraft(t)
    expect(drafts).toHaveLength(1)
    expect(drafts[0].name).toBe('home-menu')
    expect(drafts[0].file).toBe('home-menu.screen.json')
    expect(drafts[0].validation.ok).toBe(true)
    expect(drafts[0].map).toEqual({
      schema: 'brighttest-screen/v1',
      name: 'home-menu',
      provenance: { author: 'capture', createdFrom: 'the focus moves of one run (draft: review before use)' },
      match: { present: ['btnA', 'btnB'] },
      complete: false,
      edges: [
        { from: 'btnA', key: 'Right', to: 'btnB', observed: 1 },
        { from: 'btnB', key: 'Up', to: 'btnA', observed: 1 },
      ],
    })
    expect(summary).toEqual({
      screens: 1,
      edges: 2,
      steps: 2,
      unnamed: 0,
      unclear: 0,
      conflicts: 0,
      noMatch: 0,
      complete: false,
    })
  })

  it('keeps a loop back to the start as edges and counts a repeated press once per edge', () => {
    const k = 'S:aaaaaaaaaaaa'
    const t = trace(
      [[k, 'home', ['a', 'b']]],
      [step(k, '#a', 'Right', '#b'), step(k, '#b', 'Left', '#a'), step(k, '#a', 'Right', '#b')],
    )
    const { drafts, summary } = buildDraft(t)
    expect(drafts[0].map.edges).toEqual([
      { from: 'a', key: 'Right', to: 'b', observed: 2 },
      { from: 'b', key: 'Left', to: 'a', observed: 1 },
    ])
    expect(summary.edges).toBe(2)
    expect(summary.steps).toBe(3)
  })

  it('lists two routes from one screen with different keys in key order Up Down Left Right', () => {
    const k = 'S:aaaaaaaaaaaa'
    const t = trace(
      [[k, 'home', ['a', 'b', 'c', 'd']]],
      [
        step(k, '#a', 'Right', '#b'),
        step(k, '#a', 'Left', '#d'),
        step(k, '#a', 'Down', '#c'),
        step(k, '#a', 'Up', '#d'),
      ],
    )
    const { drafts } = buildDraft(t)
    expect(drafts[0].map.edges.map((e) => `${e.from} ${e.key} ${e.to}`)).toEqual([
      'a Up d',
      'a Down c',
      'a Left d',
      'a Right b',
    ])
  })

  it('keeps the first result when one press gives two results and counts the conflict', () => {
    const k = 'S:aaaaaaaaaaaa'
    const t = trace([[k, 'home', ['a', 'b', 'c']]], [step(k, '#a', 'Right', '#b'), step(k, '#a', 'Right', '#c')])
    const { drafts, summary } = buildDraft(t)
    expect(drafts[0].map.edges).toEqual([{ from: 'a', key: 'Right', to: 'b', observed: 1 }])
    expect(summary.conflicts).toBe(1)
  })

  it('names the next screen when a press leaves for a known screen and keeps screens apart', () => {
    const h = 'S:aaaaaaaaaaaa'
    const s = 'S:bbbbbbbbbbbb'
    const t = trace(
      [
        [h, 'home', ['play', 'more']],
        [s, 'settings', ['back', 'quality']],
      ],
      [step(h, '#more', 'Right', null, s), step(s, '#back', 'Down', '#quality'), step(s, '#quality', 'Left', null, h)],
    )
    const { drafts, summary } = buildDraft(t)
    expect(drafts.map((d) => d.name)).toEqual(['home', 'settings'])
    expect(drafts[0].map.edges).toEqual([{ from: 'more', key: 'Right', to: { screen: 'settings' }, observed: 1 }])
    expect(drafts[1].map.edges).toEqual([
      { from: 'back', key: 'Down', to: 'quality', observed: 1 },
      { from: 'quality', key: 'Left', to: { screen: 'home' }, observed: 1 },
    ])
    expect(drafts.every((d) => d.validation.ok)).toBe(true)
    expect(summary.screens).toBe(2)
    expect(summary.edges).toBe(3)
  })

  it('uses a null screen for a route to an unknown screen', () => {
    const h = 'S:aaaaaaaaaaaa'
    const t = trace([[h, 'home', ['a']]], [step(h, '#a', 'Down', null, 'S:cccccccccccc')])
    const { drafts } = buildDraft(t)
    expect(drafts[0].map.edges).toEqual([{ from: 'a', key: 'Down', to: { screen: null }, observed: 1 }])
    expect(drafts[0].validation.ok).toBe(true)
  })

  it('records a press that moved nothing as a blocked edge and skips what cannot be named', () => {
    const k = 'S:aaaaaaaaaaaa'
    const t = trace(
      [[k, 'home', ['a', 'b']]],
      [
        step(k, '#a', 'Up', '#a'),
        step(k, null, 'Down', '#a'),
        step(k, '#a', 'Left', null),
        step(k, '#a', 'Right', '#grid/cell'),
        step(k, '#__proto__', 'Up', '#a'),
      ],
    )
    const { drafts, summary } = buildDraft(t)
    expect(drafts[0].map.edges).toEqual([{ from: 'a', key: 'Up', to: null, observed: 1 }])
    expect(summary.unnamed).toBe(3)
    expect(summary.unclear).toBe(1)
  })

  it('gives an empty list no drafts and a summary of zeros', () => {
    const { drafts, summary } = buildDraft(createTrace())
    expect(drafts).toEqual([])
    expect(summary).toEqual({
      screens: 0,
      edges: 0,
      steps: 0,
      unnamed: 0,
      unclear: 0,
      conflicts: 0,
      noMatch: 0,
      complete: false,
    })
  })

  it('skips a screen with no ids, names clashes -2 and falls back to the key when there is no label', () => {
    const t = trace(
      [
        ['S:aaaaaaaaaaaa', 'Home', ['a']],
        ['S:bbbbbbbbbbbb', 'home', ['b']],
        ['S:cccccccccccc', null, ['c']],
        ['S:dddddddddddd', 'empty', []],
      ],
      [],
    )
    const { drafts, summary } = buildDraft(t)
    expect(drafts.map((d) => d.name)).toEqual(['home', 'home-2', 'screen-cccccc'])
    expect(summary.noMatch).toBe(1)
  })

  it('never marks a draft complete, even when every press landed', () => {
    const k = 'S:aaaaaaaaaaaa'
    const { drafts, summary } = buildDraft(trace([[k, 'home', ['a', 'b']]], [step(k, '#a', 'Right', '#b')]))
    expect(drafts[0].map.complete).toBe(false)
    expect(summary.complete).toBe(false)
  })

  it('is deterministic: the same trace gives the same text', () => {
    const k = 'S:aaaaaaaaaaaa'
    const make = () =>
      buildDraft(trace([[k, 'home', ['a', 'b']]], [step(k, '#b', 'Up', '#a'), step(k, '#a', 'Down', '#b')]))
    expect(JSON.stringify(make())).toBe(JSON.stringify(make()))
  })
})

describe('noteStep', () => {
  it('skips a press that only drained an inner cursor and keeps the one that left', () => {
    const t = createTrace()
    const press = { from: '#l', key: 'Down', screenKey: 'S:a', edge: { drain: true, cap: 3 }, count: 1 }
    noteStep(t, press, '#l', 'S:a')
    expect(t.steps).toEqual([])
    noteStep(t, { ...press, count: 3 }, '#l', 'S:a')
    expect(t.steps).toHaveLength(1)
  })
})

describe('writeDrafts', () => {
  const k = 'S:aaaaaaaaaaaa'
  const one = () => buildDraft(trace([[k, 'home', ['a', 'b']]], [step(k, '#a', 'Right', '#b')])).drafts

  it('writes the canonical text to <dir>/<name>.screen.json', () => {
    const dir = path.join(tmp(), 'screens')
    const r = writeDrafts(one(), dir)
    const file = path.join(dir, 'home.screen.json')
    expect(r.written).toEqual([file])
    expect(r.refused).toEqual([])
    expect(r.lines).toEqual([`wrote draft ${file}`])
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).edges).toEqual([{ from: 'a', key: 'Right', to: 'b', observed: 1 }])
  })

  it('never replaces an existing file and says so', () => {
    const dir = tmp()
    const file = path.join(dir, 'home.screen.json')
    fs.writeFileSync(file, 'reviewed')
    const r = writeDrafts(one(), dir)
    expect(fs.readFileSync(file, 'utf8')).toBe('reviewed')
    expect(r.written).toEqual([])
    expect(r.refused).toEqual([file])
    expect(r.lines).toEqual([`not written: ${file} already exists (an existing map is never overwritten)`])
  })

  it('does not write an invalid draft', () => {
    const dir = tmp()
    const d = one()
    d[0].validation = { ok: false, findings: [] }
    const r = writeDrafts(d, dir)
    expect(r.invalid).toEqual([path.join(dir, 'home.screen.json')])
    expect(fs.readdirSync(dir)).toEqual([])
  })
})

describe('draft names', () => {
  it('suffixes Windows reserved names', () => {
    const t = trace(
      [
        ['S:aaaaaaaaaaaa', 'CON', ['x']],
        ['S:bbbbbbbbbbbb', 'com1', ['y']],
      ],
      [],
    )
    expect(buildDraft(t).drafts.map((d) => d.file)).toEqual(['con-screen.screen.json', 'com1-screen.screen.json'])
  })

  it('names screens by screen key, not by the order they were read', () => {
    const a = trace(
      [
        ['S:bbbbbbbbbbbb', 'Home', ['x']],
        ['S:aaaaaaaaaaaa', 'Home', ['y']],
      ],
      [],
    )
    const b = trace(
      [
        ['S:aaaaaaaaaaaa', 'Home', ['y']],
        ['S:bbbbbbbbbbbb', 'Home', ['x']],
      ],
      [],
    )
    const names = (t) => buildDraft(t).drafts.map((d) => `${d.name}:${d.map.match.present}`)
    expect(names(a)).toEqual(names(b))
    expect(names(a)).toEqual(['home:y', 'home-2:x'])
  })
})
