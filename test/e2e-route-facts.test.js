import { describe, it, expect } from 'vitest'
import { RouteFacts } from '../lib/e2e/route-facts.js'
import { buildEdges, planRoute } from '../lib/e2e/focus-graph.js'

const S = 'settings-menu'

describe('partitions', () => {
  it('shares one partition per host and app', () => {
    const f = new RouteFacts()
    expect(f.partition('host-a', 'demo-app')).toBe(f.partition('host-a', 'demo-app'))
  })

  it('never shares across hosts or apps', () => {
    const f = new RouteFacts()
    f.partition('host-a', 'demo-app').record('u1', S, 'a', 'Down', 'b')
    f.partition('host-a', 'demo-app').record('u2', S, 'a', 'Down', 'b')
    expect(f.partition('host-b', 'demo-app').lookup('u3', S, 'a', 'Down')).toBeUndefined()
    expect(f.partition('host-a', 'other-app').lookup('u3', S, 'a', 'Down')).toBeUndefined()
    expect(f.partition('host-a', 'demo-app').lookup('u3', S, 'a', 'Down').to).toBe('b')
  })

  it('a new store starts empty', () => {
    new RouteFacts().partition('h', 'a').record('u1', S, 'a', 'Down', 'b')
    expect(new RouteFacts().partition('h', 'a').lookup('u1', S, 'a', 'Down')).toBeUndefined()
  })
})

describe('rank', () => {
  it('is observed in the unit that saw it', () => {
    const p = new RouteFacts().partition('h', 'a')
    p.record('u1', S, 'a', 'Down', 'b')
    expect(p.lookup('u1', S, 'a', 'Down')).toEqual({ to: 'b', rank: 'observed', drainMax: null })
  })

  it('is a hint after a single observation in another unit', () => {
    const p = new RouteFacts().partition('h', 'a')
    p.record('u1', S, 'a', 'Down', 'b')
    expect(p.lookup('u2', S, 'a', 'Down').rank).toBe('hint')
  })

  it('is observed everywhere once two units agree', () => {
    const p = new RouteFacts().partition('h', 'a')
    p.record('u1', S, 'a', 'Down', 'b')
    p.record('u2', S, 'a', 'Down', 'b')
    expect(p.lookup('u3', S, 'a', 'Down').rank).toBe('observed')
  })

  it('stores no-move and exit results', () => {
    const p = new RouteFacts().partition('h', 'a')
    p.record('u1', S, 'a', 'Up', null)
    p.record('u1', S, 'a', 'Left', 'exit:home')
    expect(p.lookup('u1', S, 'a', 'Up').to).toBeNull()
    expect(p.lookup('u1', S, 'a', 'Left').to).toBe('exit:home')
  })
})

describe('contradiction', () => {
  it('keeps the newest result, is unstable and is not returned', () => {
    const p = new RouteFacts().partition('h', 'a')
    p.record('u1', S, 'a', 'Down', 'b')
    p.record('u2', S, 'a', 'Down', 'c')
    expect(p.lookup('u2', S, 'a', 'Down')).toEqual({ to: 'c', rank: 'unstable', drainMax: null })
    expect(p.snapshot()[0]).toMatchObject({ to: 'c', unstable: true })
  })

  it('is never confirmed again', () => {
    const p = new RouteFacts().partition('h', 'a')
    p.record('u1', S, 'a', 'Down', 'b')
    p.record('u2', S, 'a', 'Down', 'c')
    p.record('u3', S, 'a', 'Down', 'c')
    p.record('u4', S, 'a', 'Down', 'c')
    expect(p.lookup('u4', S, 'a', 'Down').rank).toBe('unstable')
  })

  it('shows a prediction that moved and then did not as unstable', () => {
    const p = new RouteFacts().partition('h', 'a')
    p.record('u1', 's', 'x', 'Down', 'y')
    p.record('u1', 's', 'x', 'Down', null)
    expect(p.lookup('u1', 's', 'x', 'Down')).toEqual({ to: null, rank: 'unstable', drainMax: null })
  })
})

describe('dormancy', () => {
  it('does not return facts of another screen key, and keeps them', () => {
    const p = new RouteFacts().partition('h', 'a')
    p.record('u1', S, 'a', 'Down', 'b')
    expect(p.lookup('u1', 'other-screen', 'a', 'Down')).toBeUndefined()
    expect(p.known('u1', 'other-screen')).toEqual({ edges: [], observed: [], contradicted: [] })
    p.record('u1', 'other-screen', 'x', 'Up', 'y')
    expect(p.size).toBe(2)
    expect(p.lookup('u1', S, 'a', 'Down').to).toBe('b')
  })
})

describe('drains', () => {
  it('keeps the largest press count', () => {
    const p = new RouteFacts().partition('h', 'a')
    p.record('u1', S, 'kb', 'Down', { to: 'ok', presses: 3 })
    p.record('u1', S, 'kb', 'Down', { to: 'ok', presses: 5 })
    p.record('u1', S, 'kb', 'Down', { to: 'ok', presses: 2 })
    expect(p.lookup('u1', S, 'kb', 'Down').drainMax).toBe(5)
  })
})

describe('confirmation', () => {
  it('counts two sightings in one flow as confirmed for other flows', () => {
    const p = new RouteFacts().partition('h', 'a')
    p.record('u1', S, 'a', 'Down', 'b')
    p.record('u1', S, 'a', 'Down', 'b')
    expect(p.lookup('u2', S, 'a', 'Down').rank).toBe('observed')
  })

  it('keeps the drain of a single sighting', () => {
    const p = new RouteFacts().partition('h', 'a')
    p.record('u1', S, 'kb', 'Down', { to: 'ok', presses: 4 })
    expect(p.lookup('u1', S, 'kb', 'Down')).toEqual({ to: 'ok', rank: 'observed', drainMax: 4 })
  })

  it('snapshots are independent of the recording order', () => {
    const rec = (p, order) => {
      for (const [from, key] of order) p.record('u1', S, from, key, 'z')
    }
    const pairs = [
      ['b', 'Up'],
      ['a', 'Left'],
      ['a', 'Down'],
      ['c', 'Right'],
    ]
    const p1 = new RouteFacts().partition('h', 'a')
    const p2 = new RouteFacts().partition('h', 'a')
    rec(p1, pairs)
    rec(p2, [...pairs].reverse())
    expect(p1.snapshot()).toEqual(p2.snapshot())
    expect(p1.snapshot().map((f) => f.id)).toEqual([`${S}|a|Down`, `${S}|a|Left`, `${S}|b|Up`, `${S}|c|Right`])
  })
})

describe('known', () => {
  it('maps facts to planner shapes, sorted', () => {
    const p = new RouteFacts().partition('h', 'a')
    p.record('u1', S, 'b', 'Up', 'a')
    p.record('u1', S, 'a', 'Right', null)
    p.record('u1', S, 'a', 'Left', 'exit:home')
    p.record('u1', S, 'kb', 'Down', { to: 'ok', presses: 3 })
    p.record('u1', S, 'a', 'Up', 'q')
    p.record('u1', S, 'a', 'Up', 'r')
    p.record('u2', 'other', 'zz', 'Up', 'yy')
    expect(p.known('u2', S)).toEqual({
      edges: [
        { from: 'a', key: 'Right', to: null, source: 'hint', drain: null },
        { from: 'a', key: 'Left', to: 'exit:home', source: 'hint', drain: null },
        { from: 'b', key: 'Up', to: 'a', source: 'hint', drain: null },
        { from: 'kb', key: 'Down', to: 'ok', source: 'hint', drain: 3 },
      ],
      observed: ['a', 'b', 'kb', 'ok', 'r'],
      contradicted: [{ from: 'a', key: 'Up' }],
    })
    expect(p.known('u1', S).edges.every((e) => e.source === 'observed')).toBe(true)
  })

  it('feeds the planner: a learned shortcut beats geometry, a contradicted one is left out', () => {
    // a, b, c stacked: geometry says Down reaches b first, but the run saw a Down -> c.
    const cand = (identity, y, order) => ({
      identity,
      node: { subtype: 'Button' },
      rect: { x: 0, y, w: 100, h: 50 },
      rec: { parent: null },
      order,
    })
    const cands = [cand('a', 0, 0), cand('b', 100, 1), cand('c', 200, 2)]
    const plan = (known) => planRoute({ start: 'a', goals: new Set(['c']), edges: buildEdges(cands, { known }) })
    expect(plan([]).keys).toEqual(['Down', 'Down'])
    const p = new RouteFacts().partition('h', 'a')
    p.record('u1', S, 'a', 'Down', 'c')
    expect(plan(p.known('u1', S).edges).keys).toEqual(['Down'])
    p.record('u1', S, 'a', 'Down', 'b')
    const k = p.known('u1', S)
    expect(k.edges).toEqual([])
    expect(k.contradicted).toEqual([{ from: 'a', key: 'Down' }])
    expect(plan(k.edges).keys).toEqual(['Down', 'Down'])
  })
})

describe('guards', () => {
  it('rejects bad ids, keys and results', () => {
    const p = new RouteFacts().partition('h', 'a')
    const bad = ['', 5, null, undefined, 'a\u0000b']
    for (const v of bad) {
      expect(() => p.record(v, S, 'a', 'Down', 'b')).toThrow(/unitId/)
      expect(() => p.record('u1', v, 'a', 'Down', 'b')).toThrow(/screenKey/)
      expect(() => p.record('u1', S, v, 'Down', 'b')).toThrow(/fromId/)
      expect(() => p.lookup(v, S, 'a', 'Down')).toThrow(/unitId/)
      expect(() => p.lookup('u1', v, 'a', 'Down')).toThrow(/screenKey/)
      expect(() => p.lookup('u1', S, v, 'Down')).toThrow(/fromId/)
      expect(() => p.known(v, S)).toThrow(/unitId/)
      expect(() => p.known('u1', v)).toThrow(/screenKey/)
      expect(() => new RouteFacts().partition(v, 'a')).toThrow(/host/)
      expect(() => new RouteFacts().partition('h', v)).toThrow(/appId/)
    }
    for (const k of ['', 'down', 'Enter', 5, null, 'Down\u0000']) {
      expect(() => p.record('u1', S, 'a', k, 'b')).toThrow(/key/)
      expect(() => p.lookup('u1', S, 'a', k)).toThrow(/key/)
    }
    expect(() => p.record('u1', S, 'a', 'Down', 'exit:')).toThrow(/screen key/)
    expect(() => p.record('u1', S, 'a', 'Down', '')).toThrow(/empty/)
    expect(() => p.record('u1', S, 'a', 'Down', 'b\u0000c')).toThrow(/NUL/)
    expect(() => p.record('u1', S, 'a', 'Down', { to: 5 })).toThrow(/result\.to/)
    expect(() => p.record('u1', S, 'a', 'Down', { to: 'b', presses: -1 })).toThrow(/presses/)
    expect(() => p.record('u1', S, 'a', 'Down', { to: 'b', presses: 1.5 })).toThrow(/presses/)
    expect(() => p.record('u1', S, 'a', 'Down', 7)).toThrow(/result/)
    expect(p.size).toBe(0)
  })

  it('does not let NUL join two different keys', () => {
    const p = new RouteFacts().partition('h', 'a')
    expect(() => p.record('u1', 'a\u0000b', 'c', 'Down', 'x')).toThrow(/NUL/)
    expect(() => p.record('u1', 'a', 'b\u0000c', 'Down', 'x')).toThrow(/NUL/)
  })

  it('rejects a record without a result', () => {
    const p = new RouteFacts().partition('h', 'a')
    expect(() => p.record('u1', S, 'a', 'Down')).toThrow(/result/)
    expect(() => p.record('u1', S, 'a', 'Down', undefined)).toThrow(/result/)
    expect(() => p.record('u1', S, 'a', 'Down', { presses: 2 })).toThrow(/result/)
    expect(p.size).toBe(0)
  })
})

// Seeded generator (mulberry32): fixed seeds only.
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

const HOSTS = ['host-a', 'host-b']
const APPS = ['demo-app', 'other-app']
const UNITS = ['u1', 'u2', 'u3', 'u4']
const SCREENS = ['s1', 's2', 's3']
const FROMS = ['a', 'b', 'c']
const KEYS = ['Down', 'Up', 'Left', 'Right']
const RESULTS = ['a', 'b', 'c', null, 'exit:s2']

function script(seed, n) {
  const r = rng(seed)
  const pick = (xs) => xs[Math.floor(r() * xs.length)]
  const ops = []
  for (let i = 0; i < n; i++) {
    const op = {
      kind: r() < 0.55 ? 'record' : 'lookup',
      host: pick(HOSTS),
      app: pick(APPS),
      unit: pick(UNITS),
      screen: pick(SCREENS),
      from: pick(FROMS),
      key: pick(KEYS),
    }
    if (op.kind === 'record') {
      const to = pick(RESULTS)
      op.result = r() < 0.2 && to !== null ? { to, presses: Math.floor(r() * 8) } : to
    }
    ops.push(op)
  }
  return ops
}

// Independent model: per-partition history of results for each key, in order, with the unit.
function run(ops, check) {
  const facts = new RouteFacts()
  const model = new Map() // partition|screen|from|key -> [{ unit, to }]
  const recordedKeys = new Map() // partition -> Set of keys
  const parts = new Set()
  for (const op of ops) {
    const p = facts.partition(op.host, op.app)
    const pid = `${op.host}/${op.app}`
    parts.add(pid)
    const kid = `${pid}|${op.screen}|${op.from}|${op.key}`
    if (op.kind === 'record') {
      p.record(op.unit, op.screen, op.from, op.key, op.result)
      const to = op.result !== null && typeof op.result === 'object' ? op.result.to : op.result
      if (!model.has(kid)) model.set(kid, [])
      model.get(kid).push({ unit: op.unit, to })
      if (!recordedKeys.has(pid)) recordedKeys.set(pid, new Set())
      recordedKeys.get(pid).add(kid)
    } else {
      const got = p.lookup(op.unit, op.screen, op.from, op.key)
      check?.(op, got, model.get(kid) || [])
    }
    for (const part of parts) {
      const [h, a] = part.split('/')
      expect(facts.partition(h, a).size).toBeLessThanOrEqual(recordedKeys.get(part)?.size ?? 0)
    }
  }
  const snap = {}
  for (const part of parts) {
    const [h, a] = part.split('/')
    snap[part] = facts.partition(h, a).snapshot()
  }
  return { snap, model }
}

describe('property: seeded sequences', () => {
  const seeds = [1, 2, 3, 7, 42, 99, 2024, 31337]

  it.each(seeds)('seed %i keeps the invariants', (seed) => {
    const ops = script(seed, 300)
    run(ops, (op, got, hist) => {
      if (hist.length === 0) return expect(got).toBeUndefined() // nothing recorded in this partition and key
      const last = hist[hist.length - 1].to
      // Evidence since the last change of result.
      let tail = 0
      const units = new Set()
      for (let i = hist.length - 1; i >= 0 && hist[i].to === last; i--) {
        tail++
        units.add(hist[i].unit)
      }
      const everChanged = hist.some((h) => h.to !== hist[0].to)
      expect(got).toBeDefined()
      expect(got.to).toBe(last)
      if (everChanged) return expect(got.rank).toBe('unstable')
      if (got.rank === 'observed') {
        expect(units.has(op.unit) || tail >= 2).toBe(true)
      } else {
        expect(got.rank).toBe('hint')
        expect(tail).toBe(1)
        expect(units.size).toBe(1)
        expect(units.has(op.unit)).toBe(false)
      }
    })
  })

  it.each(seeds)('seed %i is deterministic', (seed) => {
    const ops = script(seed, 300)
    expect(run(ops).snap).toEqual(run(ops).snap)
  })

  it.each(seeds)('seed %i never leaks across partitions and never deletes on screen change', (seed) => {
    const ops = script(seed, 300)
    const { snap, model } = run(ops)
    // Every recorded key is still present in exactly its own partition.
    for (const kid of model.keys()) {
      const [part, screen, from, key] = kid.split('|')
      const ids = (snap[part] || []).map((f) => f.id)
      expect(ids).toContain(`${screen}|${from}|${key}`)
    }
    const total = Object.values(snap).reduce((n, s) => n + s.length, 0)
    expect(total).toBe(model.size)
  })
})
