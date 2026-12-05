import { describe, it, expect } from 'vitest'
import { explore, diffMaps, mergeUpdate } from '../lib/e2e/screen-learn.js'
import { validateMap, serialize, SCHEMA_ID } from '../lib/e2e/screen-maps.js'

const KEYS = ['Up', 'Down', 'Left', 'Right']
const OPP = { Up: 'Down', Down: 'Up', Left: 'Right', Right: 'Left' }
const ARROWS = new Set(KEYS)

const node = (subtype, id, x, focused) => ({
  subtype,
  id,
  text: null,
  uri: null,
  bounds: { x, y: 100, w: 100, h: 60 },
  translation: null,
  visible: null,
  focusable: null,
  focused,
  opacity: null,
  attrs: {},
  children: [],
})

// A graph: { nodes: [{ id, subtype? }], moves: { 'id|Key': 'otherId' | '@exit' }, inner: { 'id|Key': n } }.
// '@exit' leaves to another screen whose only node returns on the opposite key.
function deviceFor(graph, start) {
  let cur = { screen: 'main', focus: start }
  let run = { key: null, n: 0 }
  const presses = []
  const tree = () => {
    const ids = cur.screen === 'main' ? graph.nodes : [{ id: 'away' }]
    const kids = ids.map((n, i) => node(n.subtype || 'Button', n.id, 100 + i * 150, n.id === cur.focus))
    return [{ ...node('MainScene', 'scene', 0, false), bounds: { x: 0, y: 0, w: 1920, h: 1080 }, children: kids }]
  }
  return {
    presses,
    readTree: async () => tree(),
    state: async () => ({ appInFront: true, dialog: false, crashed: false }),
    press: async (key) => {
      presses.push(key)
      run = run.key === key ? { key, n: run.n + 1 } : { key, n: 1 }
      if (cur.screen !== 'main') {
        if (key === OPP[cur.screen.split(':')[1]]) cur = { screen: 'main', focus: cur.screen.split(':')[0] }
        run = { key: null, n: 0 }
        return
      }
      if (run.n <= ((graph.inner || {})[`${cur.focus}|${key}`] || 0)) return
      const to = graph.moves[`${cur.focus}|${key}`]
      if (to === '@exit') cur = { screen: `${cur.focus}:${key}`, focus: 'away' }
      else if (to) cur = { screen: 'main', focus: to }
      run = { key: null, n: 0 }
    },
  }
}

const VERT = new Set(['LabelList', 'MarkupList'])
const isInner = (n, key) =>
  ['LabelList', 'MarkupList', 'MarkupGrid'].includes(n.subtype) &&
  (!VERT.has(n.subtype) || key === 'Up' || key === 'Down')

// The edges and composites a graph must produce, from the graph alone.
function truth(graph, start) {
  const seen = new Set([start])
  const queue = [start]
  while (queue.length) {
    const id = queue.shift()
    for (const k of KEYS) {
      const to = graph.moves[`${id}|${k}`]
      if (to && to !== '@exit' && !seen.has(to)) (seen.add(to), queue.push(to))
    }
  }
  const edges = []
  for (const n of graph.nodes) {
    if (!seen.has(n.id)) continue
    for (const k of KEYS) {
      const to = graph.moves[`${n.id}|${k}`]
      if (!to && isInner(n, k)) continue // an absorbing key is a wrap, not an edge
      edges.push({ from: n.id, key: k, to: to === '@exit' ? { screen: null } : to || null })
    }
  }
  return { edges, reachable: [...seen] }
}

const strip = (d) =>
  d.edges
    .map((e) => ({ from: e.from, key: e.key, to: e.to }))
    .sort((a, b) => (a.from + a.key).localeCompare(b.from + b.key))
const sorted = (l) => [...l].sort((a, b) => (a.from + a.key).localeCompare(b.from + b.key))

const graphs = {
  'flat list': {
    start: 'a',
    nodes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    moves: { 'a|Down': 'b', 'b|Up': 'a', 'b|Down': 'c', 'c|Up': 'b' },
  },
  'nested panel': {
    start: 'tab',
    nodes: [{ id: 'tab' }, { id: 'panel' }, { id: 'inner' }],
    moves: {
      'tab|Right': 'panel',
      'panel|Left': 'tab',
      'panel|Down': 'inner',
      'inner|Up': 'panel',
      'inner|Left': 'tab',
    },
  },
  'grid with wrap': {
    start: 'grid',
    nodes: [{ id: 'grid', subtype: 'MarkupGrid' }, { id: 'ok' }],
    moves: { 'grid|Down': 'ok', 'ok|Up': 'grid' },
  },
  'blocked edge': {
    start: 'a',
    nodes: [{ id: 'a' }, { id: 'b' }],
    moves: { 'a|Right': 'b' },
  },
  'exit to an unknown screen': {
    start: 'a',
    nodes: [{ id: 'a' }, { id: 'b' }],
    moves: { 'a|Right': 'b', 'b|Left': 'a', 'b|Down': '@exit' },
  },
  drain: {
    start: 'menu',
    nodes: [{ id: 'menu', subtype: 'LabelList' }, { id: 'ok' }],
    moves: { 'menu|Down': 'ok', 'ok|Up': 'menu' },
    inner: { 'menu|Down': 3 },
  },
}

describe('draft equals the graph', () => {
  for (const [name, g] of Object.entries(graphs)) {
    it(name, async () => {
      const dev = deviceFor(g, g.start)
      const r = await explore(dev, { name: 'demo-screen', innerCap: 5 })
      const want = truth(g, g.start)
      expect(r.summary.stopReason).toBe('exhausted')
      expect(r.validation.ok).toBe(true)
      expect(r.draft.complete).toBe(true)
      expect(r.draft.provenance.author).toBe('capture')
      expect(strip(r.draft)).toEqual(sorted(want.edges))
      expect(r.draft.edges.every((e) => e.observed >= 1)).toBe(true)
      if (name === 'grid with wrap') expect(r.draft.composites.grid.wrap).toEqual(['Up', 'Left', 'Right'])
      expect(r.summary.reached.sort()).toEqual(want.reachable.map((id) => `#${id}`).sort())
    })
  }

  it('records the drain count under composites.inner and caps it at innerCap', async () => {
    const g = graphs.drain
    const r = await explore(deviceFor(g, g.start), { name: 'demo-screen', innerCap: 5 })
    expect(r.draft.composites.menu.inner).toEqual({ Down: 3 })
    const capped = await explore(deviceFor(g, g.start), { name: 'demo-screen', innerCap: 2 })
    expect(capped.draft.composites.menu.inner?.Down ?? 0).toBeLessThanOrEqual(2)
    expect(capped.validation.ok).toBe(true)
  })
})

describe('hygiene', () => {
  it('presses arrow keys only over a full run with an exit, its return and a drain', async () => {
    const g = {
      start: 'menu',
      nodes: [{ id: 'menu', subtype: 'LabelList' }, { id: 'ok' }],
      moves: { 'menu|Down': 'ok', 'ok|Up': 'menu', 'ok|Right': '@exit' },
      inner: { 'menu|Down': 2 },
    }
    const dev = deviceFor(g, g.start)
    const r = await explore(dev, { name: 'demo-screen' })
    expect(r.summary.exits).toBe(1)
    expect(dev.presses.length).toBeGreaterThan(5)
    expect(dev.presses.every((k) => ARROWS.has(k))).toBe(true)
    expect(r.keyLog).toEqual(dev.presses)
    expect(dev.presses.some((k) => ['Home', 'Back', 'Select'].includes(k))).toBe(false)
  })

  it('presses nothing for a budget of zero and at most one for a budget of one', async () => {
    const g = graphs['exit to an unknown screen']
    const zero = deviceFor(g, 'a')
    await expect(explore(zero, { name: 'demo-screen', budget: 0 })).rejects.toThrow(/budget/)
    expect(zero.presses).toEqual([])
    const r = await explore(deviceFor(g, 'b'), { name: 'demo-screen', budget: 1 })
    expect(r.keyLog.length).toBeLessThanOrEqual(1)
    expect(r.keyLog.every((k) => ARROWS.has(k))).toBe(true)
  })
})

// A small seeded generator (mulberry32): never Math.random.
function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
function randomGraph(seed) {
  const r = rng(seed)
  const n = 2 + Math.floor(r() * 5)
  const nodes = Array.from({ length: n }, (_, i) => ({ id: `n${i}` }))
  const moves = {}
  for (const a of nodes) {
    for (const k of KEYS) {
      const p = r()
      if (p < 0.4) {
        const b = nodes[Math.floor(r() * n)]
        if (b.id !== a.id) moves[`${a.id}|${k}`] = b.id
      } else if (p < 0.5) moves[`${a.id}|${k}`] = '@exit'
    }
  }
  return { start: 'n0', nodes, moves }
}

describe('seeded graphs', () => {
  const stops = []
  for (let seed = 1; seed <= 25; seed++) {
    it(`seed ${seed}: valid, reproducible, ground truth, within budget`, async () => {
      const g = randomGraph(seed)
      const budget = 400
      const one = await explore(deviceFor(g, g.start), { name: 'demo-screen', budget })
      const two = await explore(deviceFor(g, g.start), { name: 'demo-screen', budget })
      expect(one.validation.ok).toBe(true)
      expect(one.draft).toEqual(two.draft)
      expect(one.keyLog.length).toBeLessThanOrEqual(budget)
      expect(one.keyLog.every((k) => ARROWS.has(k))).toBe(true)
      const want = strip({ edges: truth(g, g.start).edges }).map((e) => JSON.stringify(e))
      const got = strip(one.draft).map((e) => JSON.stringify(e))
      if (one.summary.stopReason === 'exhausted') expect(got).toEqual(want)
      else expect(got.every((e) => want.includes(e))).toBe(true)
      stops.push(one.summary.stopReason)
    })
  }

  it('exhausts a fair share of the seeds, so the ground-truth check is not skipped', () => {
    expect(stops.filter((r) => r === 'exhausted').length).toBeGreaterThanOrEqual(10)
  })

  it('never exceeds a small budget', async () => {
    for (let seed = 1; seed <= 25; seed++) {
      const g = randomGraph(seed)
      const r = await explore(deviceFor(g, g.start), { name: 'demo-screen', budget: 7 })
      expect(r.keyLog.length).toBeLessThanOrEqual(7)
    }
  })
})

const base = () => ({
  schema: SCHEMA_ID,
  name: 'demo-screen',
  provenance: { author: 'capture' },
  match: { present: ['a', 'b'] },
  complete: false,
  edges: [
    { from: 'a', key: 'Right', to: 'b', ref: 'next', note: 'keep me', observed: 1 },
    { from: 'a', key: 'Down', to: 'b', ref: 'old-ref', observed: 1 },
    { from: 'b', key: 'Left', to: null, observed: 1 },
  ],
  composites: { a: { inner: { Down: 2 } }, b: { wrap: ['Right'] } },
})
const draftOf = () => ({
  ...base(),
  edges: [
    { from: 'a', key: 'Right', to: 'b', observed: 3 },
    { from: 'a', key: 'Down', to: 'a', observed: 1 },
    { from: 'b', key: 'Up', to: { screen: null }, observed: 1 },
  ],
  composites: { a: { inner: { Down: 4 } }, c: { wrap: ['Left'] } },
})

describe('diffMaps', () => {
  it('reports added, removed and changed edges and composites', () => {
    const d = diffMaps(base(), draftOf())
    expect(d.edges.added).toEqual([{ from: 'b', key: 'Up', to: { screen: null } }])
    expect(d.edges.removed).toEqual([{ from: 'b', key: 'Left', to: null }])
    expect(d.edges.changed).toEqual([{ from: 'a', key: 'Down', to: 'a', was: 'b' }])
    expect(d.composites.added.map((c) => c.ref)).toEqual(['c'])
    expect(d.composites.removed.map((c) => c.ref)).toEqual(['b'])
    expect(d.composites.changed.map((c) => c.ref)).toEqual(['a'])
    expect(d.empty).toBe(false)
  })

  it('is empty for identical inputs and ignores observed counts', () => {
    expect(diffMaps(base(), base()).empty).toBe(true)
    const more = base()
    more.edges[0].observed = 9
    expect(diffMaps(base(), more).empty).toBe(true)
  })

  it('is byte-identical across runs and independent of input order', () => {
    const rev = draftOf()
    rev.edges.reverse()
    const a = JSON.stringify(diffMaps(base(), draftOf()))
    expect(JSON.stringify(diffMaps(base(), draftOf()))).toBe(a)
    expect(JSON.stringify(diffMaps(base(), rev))).toBe(a)
  })

  it('does not change its inputs', () => {
    const b = base()
    const d = draftOf()
    const before = JSON.stringify([b, d])
    diffMaps(b, d)
    mergeUpdate(b, d)
    expect(JSON.stringify([b, d])).toBe(before)
  })
})

describe('mergeUpdate', () => {
  it('keeps ref and note on unchanged edges and drops the ref of a changed one', () => {
    const { map, validation } = mergeUpdate(base(), draftOf())
    expect(validation.ok).toBe(true)
    const get = (f, k) => map.edges.find((e) => e.from === f && e.key === k)
    expect(get('a', 'Right')).toEqual({ from: 'a', key: 'Right', to: 'b', ref: 'next', note: 'keep me', observed: 3 })
    expect(get('a', 'Down')).toEqual({ from: 'a', key: 'Down', to: 'a', observed: 1 })
    expect(get('b', 'Up').to).toEqual({ screen: null })
    expect(get('b', 'Left')).toBeDefined() // not observed this run: kept
    expect(map.composites.a.inner).toEqual({ Down: 4 })
    expect(map.composites.b).toEqual({ wrap: ['Right'] })
    expect(map.composites.c).toEqual({ wrap: ['Left'] })
    expect(map.name).toBe('demo-screen')
  })

  it('drops unobserved edges and composites when asked, and still validates', () => {
    const { map, validation } = mergeUpdate(base(), draftOf(), { removeMissing: true })
    expect(validation.ok).toBe(true)
    expect(map.edges.find((e) => e.from === 'b' && e.key === 'Left')).toBeUndefined()
    expect(map.composites.b).toBeUndefined()
  })

  it('keeps a hand-written Select exit the draft did not observe, and lists it as removed', () => {
    const existing = base()
    existing.edges.push({ from: 'a', key: 'Select', to: { screen: 'about-screen' }, note: 'by hand' })
    const draft = draftOf()
    const { map, diff, validation } = mergeUpdate(existing, draft, { removeMissing: false })
    expect(validation.ok).toBe(true)
    expect(map.edges.find((e) => e.key === 'Select')).toEqual({
      from: 'a',
      key: 'Select',
      to: { screen: 'about-screen' },
      note: 'by hand',
    })
    expect(validateMap(map).ok).toBe(true)
    expect(diff.edges.removed).toContainEqual({ from: 'a', key: 'Select', to: { screen: 'about-screen' } })
    expect(diffMaps(existing, draft).edges.removed.map((e) => e.key)).toContain('Select')
  })

  it('serializes to the same text twice', () => {
    const a = serialize(mergeUpdate(base(), draftOf()).map)
    expect(serialize(mergeUpdate(base(), draftOf()).map)).toBe(a)
  })

  it('merges a real learn draft into a hand-edited map', async () => {
    const g = graphs['exit to an unknown screen']
    const first = (await explore(deviceFor(g, 'a'), { name: 'demo-screen' })).draft
    const edited = JSON.parse(JSON.stringify(first))
    edited.edges[0].ref = 'hand-ref'
    edited.edges[0].note = 'hand note'
    const again = (await explore(deviceFor(g, 'a'), { name: 'demo-screen' })).draft
    const { map, diff, validation } = mergeUpdate(edited, again)
    expect(diff.empty).toBe(true)
    expect(validation.ok).toBe(true)
    expect(map.edges[0].ref).toBe('hand-ref')
    expect(validateMap(map).ok).toBe(true)
  })
})

describe('merge follows the validator', () => {
  const mk = (edges, composites) => ({ ...base(), edges, ...(composites ? { composites } : { composites: undefined }) })

  it('drops a kept wrap entry when the draft saw the key leave', () => {
    const existing = mk([{ from: 'a', key: 'Down', to: 'b' }], { b: { wrap: ['Right'] } })
    const draft = mk([{ from: 'b', key: 'Right', to: 'c', observed: 1 }])
    const { map, validation } = mergeUpdate(existing, draft)
    expect(validation.ok).toBe(true)
    expect(map.edges.find((e) => e.from === 'b' && e.key === 'Right').to).toBe('c')
    expect(map.composites).toBeUndefined()
  })

  it('drops a kept edge when the draft saw the key wrap', () => {
    const existing = mk([{ from: 'b', key: 'Right', to: 'c', ref: 'go' }])
    const draft = mk([{ from: 'a', key: 'Down', to: 'b', observed: 1 }], { b: { wrap: ['Right'] } })
    const { map, validation } = mergeUpdate(existing, draft)
    expect(validation.ok).toBe(true)
    expect(map.edges.find((e) => e.from === 'b')).toBeUndefined()
    expect(map.composites.b.wrap).toEqual(['Right'])
  })

  it('keeps the other wrap entries of a node when one is overridden', () => {
    const existing = mk([], { b: { wrap: ['Right', 'Left'], inner: { Down: 2 } } })
    const draft = mk([{ from: 'b', key: 'Right', to: 'c', observed: 1 }])
    const { map, validation } = mergeUpdate(existing, draft)
    expect(validation.ok).toBe(true)
    expect(map.composites.b).toEqual({ wrap: ['Left'], inner: { Down: 2 } })
  })

  it('treats an empty when as no condition', () => {
    const existing = mk([{ from: 'a', key: 'Down', to: 'b', ref: 'r' }])
    const draft = mk([{ from: 'a', key: 'Down', to: 'c', when: {}, observed: 1 }])
    const d = diffMaps(existing, draft)
    expect(d.edges.changed).toHaveLength(1)
    expect(d.edges.added).toHaveLength(0)
    expect(d.edges.removed).toHaveLength(0)
  })

  it('does not count reordered when lists, to lists or composite keys as changes', () => {
    const w = (present) => ({ present })
    const existing = mk(
      [
        { from: 'a', key: 'Down', to: ['b', 'c'], when: w(['x', 'y']) },
        { from: 'a', key: 'Up', to: 'b' },
      ],
      { a: { inner: { Down: 1, Up: 2 }, wrap: ['Left', 'Right'] } },
    )
    const draft = mk(
      [
        { from: 'a', key: 'Down', to: ['c', 'b'], when: w(['y', 'x']), observed: 1 },
        { from: 'a', key: 'Up', to: 'b', observed: 1 },
      ],
      { a: { wrap: ['Right', 'Left'], inner: { Up: 2, Down: 1 } } },
    )
    expect(diffMaps(existing, draft).empty).toBe(true)
  })

  it('keeps two edges with the same from and key apart when their when differs', () => {
    const e = (present, to) => ({ from: 'a', key: 'Down', to, when: { present } })
    const existing = mk([e(['x'], 'b'), e(['y'], 'c')])
    const draft = mk([
      { ...e(['x'], 'a'), observed: 1 },
      { ...e(['y'], 'c'), observed: 1 },
    ])
    const d = diffMaps(existing, draft)
    expect(d.edges.changed).toEqual([{ from: 'a', key: 'Down', to: 'a', when: { present: ['x'] }, was: 'b' }])
    expect(d.edges.added).toEqual([])
    expect(d.edges.removed).toEqual([])
    const { map, validation } = mergeUpdate(existing, draft)
    expect(validation.ok).toBe(true)
    expect(map.edges.map((x) => x.to)).toEqual(['a', 'c'])
  })

  it('drops the note and ref of a changed edge but keeps its when', () => {
    const existing = mk([{ from: 'a', key: 'Down', to: 'b', when: { present: ['x'] }, ref: 'r', note: 'n' }])
    const draft = mk([{ from: 'a', key: 'Down', to: 'c', when: { present: ['x'] }, observed: 2 }])
    const { map } = mergeUpdate(existing, draft)
    expect(map.edges).toEqual([{ from: 'a', key: 'Down', to: 'c', when: { present: ['x'] }, observed: 2 }])
  })

  it('keeps the existing spelling of the when on a changed edge', () => {
    const existing = mk([{ from: 'a', key: 'Down', to: 'b', when: { present: ['y', 'x'] } }])
    const draft = mk([{ from: 'a', key: 'Down', to: 'c', when: { present: ['x', 'y'] }, observed: 1 }])
    expect(mergeUpdate(existing, draft).map.edges[0].when).toEqual({ present: ['y', 'x'] })
  })

  it('orders every diff list the same whatever the input order', () => {
    const e = (from, key, to) => ({ from, key, to })
    const existing = mk(
      [
        e('a', 'Up', 'b'),
        e('a', 'Left', 'b'),
        e('b', 'Up', 'a'),
        e('c', 'Down', 'a'),
        e('a', 'Down', 'b'),
        e('a', 'Right', 'b'),
      ],
      {
        p: { wrap: ['Up'] },
        q: { wrap: ['Up'] },
        r: { wrap: ['Up'] },
        s: { wrap: ['Up'] },
        t: { wrap: ['Up'] },
        u: { wrap: ['Up'] },
      },
    )
    const draft = mk(
      [
        e('a', 'Up', 'c'),
        e('a', 'Left', 'c'),
        e('b', 'Up', 'c'),
        e('d', 'Down', 'a'),
        e('d', 'Up', 'a'),
        e('e', 'Up', 'a'),
      ],
      {
        p: { wrap: ['Left'] },
        q: { wrap: ['Left'] },
        r: { wrap: ['Up'] },
        v: { wrap: ['Up'] },
        w: { wrap: ['Up'] },
        x: { wrap: ['Up'] },
      },
    )
    const want = diffMaps(existing, draft)
    const flip = (m) => ({
      ...m,
      edges: [...m.edges].reverse(),
      composites: Object.fromEntries(Object.entries(m.composites).reverse()),
    })
    expect(JSON.stringify(diffMaps(flip(existing), flip(draft)))).toBe(JSON.stringify(want))
    const pairs = (l) => l.map((x) => (x.ref !== undefined ? x.ref : `${x.from}${x.key}`))
    expect(pairs(want.edges.changed)).toEqual(['aUp', 'aLeft', 'bUp'])
    expect(pairs(want.edges.added)).toEqual(['dUp', 'dDown', 'eUp'])
    expect(pairs(want.edges.removed)).toEqual(['aDown', 'aRight', 'cDown'])
    expect(pairs(want.composites.added)).toEqual(['v', 'w', 'x'])
    expect(pairs(want.composites.removed)).toEqual(['s', 't', 'u'])
    expect(pairs(want.composites.changed)).toEqual(['p', 'q'])
  })

  it('refuses malformed maps with a clear message and shares nothing with its inputs', () => {
    expect(() => mergeUpdate(null, base())).toThrow(/existing map must be an object/)
    expect(() => mergeUpdate(base(), null)).toThrow(/draft map must be an object/)
    expect(() => mergeUpdate({ ...base(), edges: {} }, base())).toThrow(/edges must be a list/)
    expect(diffMaps(null, base()).edges.added).toHaveLength(3)
    const existing = base()
    const draft = draftOf()
    const { map } = mergeUpdate(existing, draft)
    map.provenance.author = 'hand'
    map.match.present.push('z')
    map.edges.forEach((e) => e.to && typeof e.to === 'object' && (e.to.screen = 'x'))
    map.composites.a.inner.Down = 99
    expect(existing).toEqual(base())
    expect(draft).toEqual(draftOf())
  })
})
