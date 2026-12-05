import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'

// The exit graph between screen maps: pure functions over loaded entries, no device and no files.
const require = createRequire(import.meta.url)
const { exitGraph, targetScreens, planScreens } = require('../lib/e2e/screen-graph.js')

const entry = (name, map = {}) => ({
  name,
  label: `${name}.screen.json`,
  map: { schema: 'brighttest-screen/v1', name, match: { present: [`${name}-root`] }, edges: [], ...map },
})
const exit = (from, key, screen) => ({ from, key, to: { screen } })
const names = (route) => route && route.map((s) => `${s.name}>${s.exit.to}#${s.exit.pointer}`)

describe('exitGraph', () => {
  it('lists named exits only, in edge order, with a key for every map', () => {
    const a = entry('a', {
      edges: [
        { from: 'x', key: 'Down', to: 'y' },
        exit('x', 'Right', 'b'),
        { from: 'x', key: 'Up', to: null },
        { from: 'x', key: 'Left', to: { screen: null } },
        { from: 'y', key: 'Right', to: ['p', 'q'] },
        { ...exit('y', 'Left', 'c'), when: { present: ['w'] } },
      ],
    })
    const graph = exitGraph([a, entry('b'), entry('c')])
    expect([...graph.keys()]).toEqual(['a', 'b', 'c'])
    expect(graph.get('a')).toEqual([
      { to: 'b', from: 'x', key: 'Right', when: undefined, pointer: '/edges/1', label: 'a.screen.json' },
      { to: 'c', from: 'y', key: 'Left', when: { present: ['w'] }, pointer: '/edges/5', label: 'a.screen.json' },
    ])
    expect(graph.get('b')).toEqual([])
  })

  it('reports the key as written, without filtering', () => {
    const graph = exitGraph([entry('a', { edges: [exit('x', 'Select', 'b')] })])
    expect(graph.get('a')[0].key).toBe('Select')
  })

  it('returns an empty graph for no entries', () => {
    expect(exitGraph([]).size).toBe(0)
  })
})

describe('targetScreens', () => {
  const sel = { id: 'target' }
  const only = (map) => targetScreens([entry('one', map), entry('two')], sel)

  it('finds an id in match.present', () => expect(only({ match: { present: ['target'] } })).toEqual(['one']))
  it('finds an id in match.absent', () =>
    expect(only({ match: { present: ['r'], absent: ['target'] } })).toEqual(['one']))
  it('finds an id in focusWithin', () =>
    expect(only({ match: { present: ['r'], focusWithin: 'target' } })).toEqual(['one']))
  it('finds an id as an edge from', () =>
    expect(only({ edges: [{ from: 'target', key: 'Down', to: 'z' }] })).toEqual(['one']))
  it('finds an id as an edge to', () =>
    expect(only({ edges: [{ from: 'z', key: 'Down', to: 'target' }] })).toEqual(['one']))
  it('finds an id inside a to list', () =>
    expect(only({ edges: [{ from: 'z', key: 'Down', to: ['k', 'target'] }] })).toEqual(['one']))
  it('finds an id as a composites key', () =>
    expect(only({ composites: { target: { inner: { Down: 2 } } } })).toEqual(['one']))
  it('finds an id behind a nodes alias whose selector is { id }', () => {
    const map = { nodes: { first: { id: 'target' } }, edges: [{ from: 'first', key: 'Down', to: 'z' }] }
    expect(only(map)).toEqual(['one'])
  })
  it('finds an id behind a declared nodes alias that no edge or match uses', () => {
    expect(only({ nodes: { spare: { id: 'target' } } })).toEqual(['one'])
  })
  it('does not treat an alias with another selector as naming the id', () => {
    const map = { nodes: { target: { text: 'Hello' } }, edges: [{ from: 'target', key: 'Down', to: 'z' }] }
    expect(only(map)).toEqual([])
  })
  it('returns every map that names it, in list order', () => {
    const entries = [
      entry('p', { match: { present: ['target'] } }),
      entry('q'),
      entry('r', { composites: { target: {} } }),
    ]
    expect(targetScreens(entries, sel)).toEqual(['p', 'r'])
  })
  it('returns [] for a selector that is not exactly { id }', () => {
    const entries = [entry('p', { match: { present: ['target'] } })]
    expect(targetScreens(entries, { text: 'target' })).toEqual([])
    expect(targetScreens(entries, { id: 'target', index: 1 })).toEqual([])
    expect(targetScreens(entries, { subtype: 'Button' })).toEqual([])
    expect(targetScreens(entries, null)).toEqual([])
  })
})

describe('planScreens', () => {
  const graphOf = (...entries) => exitGraph(entries)

  it('returns [] for the same screen and null when there is no route', () => {
    const graph = graphOf(entry('a'), entry('b'))
    expect(planScreens(graph, 'a', 'a')).toEqual([])
    expect(planScreens(graph, 'a', 'b')).toBeNull()
    expect(planScreens(graph, 'a', 'nope')).toBeNull()
    expect(planScreens(graph, 'nope', 'a')).toBeNull()
    expect(planScreens(graph, 'nope', 'nope')).toBeNull()
  })

  it('takes the fewest exits', () => {
    const graph = graphOf(
      entry('a', { edges: [exit('x', 'Right', 'b'), exit('y', 'Left', 'c')] }),
      entry('b', { edges: [exit('x', 'Right', 'd')] }),
      entry('c', { edges: [exit('x', 'Right', 'd')] }),
      entry('d'),
    )
    const direct = graphOf(
      entry('a', { edges: [exit('x', 'Right', 'b'), exit('y', 'Left', 'd')] }),
      entry('b', { edges: [exit('x', 'Right', 'd')] }),
      entry('d'),
    )
    expect(planScreens(graph, 'a', 'd')).toHaveLength(2)
    expect(names(planScreens(direct, 'a', 'd'))).toEqual(['a>d#/edges/1'])
  })

  it('breaks ties by edge index on the first map', () => {
    const graph = graphOf(
      entry('a', { edges: [exit('x', 'Right', 'c'), exit('y', 'Left', 'b')] }),
      entry('b', { edges: [exit('x', 'Right', 'd')] }),
      entry('c', { edges: [exit('x', 'Right', 'd')] }),
      entry('d'),
    )
    expect(names(planScreens(graph, 'a', 'd'))).toEqual(['a>c#/edges/0', 'c>d#/edges/0'])
  })

  it('breaks ties by edge order on the first map, not by map list order', () => {
    const graph = graphOf(
      entry('a', { edges: [exit('x', 'Right', 'c'), exit('x', 'Left', 'b')] }),
      entry('b', { edges: [exit('x', 'Right', 'd')] }),
      entry('c', { edges: [exit('x', 'Right', 'd')] }),
      entry('d'),
    )
    // a>c is the first edge, so the route runs through c even though b comes first in the list
    expect(names(planScreens(graph, 'a', 'd'))).toEqual(['a>c#/edges/0', 'c>d#/edges/0'])
    const twice = graphOf(
      entry('a', { edges: [exit('x', 'Right', 'b'), exit('x', 'Left', 'b')] }),
      entry('b', { edges: [exit('x', 'Right', 'c'), exit('y', 'Right', 'c')] }),
      entry('c'),
    )
    expect(names(planScreens(twice, 'a', 'c'))).toEqual(['a>b#/edges/0', 'b>c#/edges/0'])
  })

  it('at equal exit counts prefers the route with fewer Select exits, even when the Select edge comes first', () => {
    const graph = graphOf(
      entry('a', { edges: [exit('x', 'Select', 'b'), exit('y', 'Right', 'c')] }),
      entry('b', { edges: [exit('x', 'Right', 'd')] }),
      entry('c', { edges: [exit('x', 'Right', 'd')] }),
      entry('d'),
    )
    expect(names(planScreens(graph, 'a', 'd'))).toEqual(['a>c#/edges/1', 'c>d#/edges/0'])
    // the Select count is for the whole route: a Select on a later hop counts as well
    const later = graphOf(
      entry('a', { edges: [exit('x', 'Right', 'b'), exit('y', 'Right', 'c')] }),
      entry('b', { edges: [exit('x', 'Select', 'd')] }),
      entry('c', { edges: [exit('x', 'Down', 'd')] }),
      entry('d'),
    )
    expect(names(planScreens(later, 'a', 'd'))).toEqual(['a>c#/edges/1', 'c>d#/edges/0'])
  })

  it('still takes fewer exits over fewer Select exits', () => {
    const graph = graphOf(
      entry('a', { edges: [exit('x', 'Right', 'b'), exit('y', 'Select', 'd')] }),
      entry('b', { edges: [exit('x', 'Right', 'd')] }),
      entry('d'),
    )
    expect(names(planScreens(graph, 'a', 'd'))).toEqual(['a>d#/edges/1'])
  })

  it('takes a Select route when it is the only one, and the first of equal Select routes by edge order', () => {
    const graph = graphOf(
      entry('a', { edges: [exit('x', 'Select', 'c'), exit('y', 'Select', 'b')] }),
      entry('b', { edges: [exit('x', 'Right', 'd')] }),
      entry('c', { edges: [exit('x', 'Right', 'd')] }),
      entry('d'),
    )
    expect(names(planScreens(graph, 'a', 'd'))).toEqual(['a>c#/edges/0', 'c>d#/edges/0'])
  })

  it('does not search beyond maxHops', () => {
    const chain = (n) =>
      graphOf(
        ...Array.from({ length: n + 1 }, (_, i) =>
          entry(`s${i}`, { edges: i < n ? [exit('x', 'Right', `s${i + 1}`)] : [] }),
        ),
      )
    expect(planScreens(chain(8), 's0', 's8')).toHaveLength(8)
    expect(planScreens(chain(9), 's0', 's9')).toBeNull()
    expect(planScreens(chain(3), 's0', 's3', { maxHops: 2 })).toBeNull()
    expect(planScreens(chain(3), 's0', 's3', { maxHops: 3 })).toHaveLength(3)
  })

  it('leaves out exits the caller marks unusable', () => {
    const graph = graphOf(
      entry('a', { edges: [exit('x', 'Right', 'b'), exit('y', 'Left', 'c')] }),
      entry('b', { edges: [exit('x', 'Right', 'd')] }),
      entry('c', { edges: [exit('x', 'Right', 'd')] }),
      entry('d'),
    )
    const seen = []
    const route = planScreens(graph, 'a', 'd', {
      usable: (e, name) => {
        seen.push(`${name}:${e.pointer}`)
        return !(name === 'a' && e.to === 'b')
      },
    })
    expect(names(route)).toEqual(['a>c#/edges/1', 'c>d#/edges/0'])
    expect(seen).toEqual(['a:/edges/0', 'a:/edges/1', 'b:/edges/0', 'c:/edges/0'])
    expect(planScreens(graph, 'a', 'd', { usable: () => false })).toBeNull()
  })

  it('passes the exit through unchanged, whatever its key', () => {
    const graph = graphOf(entry('a', { edges: [exit('x', 'Select', 'b')] }), entry('b'))
    expect(planScreens(graph, 'a', 'b')[0].exit.key).toBe('Select')
  })

  it('ignores an exit to a screen that is not in the library', () => {
    const graph = graphOf(entry('a', { edges: [exit('x', 'Right', 'ghost')] }))
    expect(planScreens(graph, 'a', 'ghost')).toBeNull()
  })

  it('matches a brute-force search on generated graphs', () => {
    // seeded generator: the same graphs on every run
    let seed = 20240607
    const rand = (n) => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
      return seed % n
    }
    const brute = (graph, from, to, usable, maxHops) => {
      const order = [...graph.keys()]
      let best = null
      const cmp = (p, q) => {
        for (let i = 0; i < p.length; i++) {
          const a = [order.indexOf(p[i].name), p[i].index]
          const b = [order.indexOf(q[i].name), q[i].index]
          if (a[0] !== b[0]) return a[0] - b[0]
          if (a[1] !== b[1]) return a[1] - b[1]
        }
        return 0
      }
      const walk = (at, path) => {
        if (at === to) {
          const sel = (p) => p.filter((x) => x.exit.key === 'Select').length
          const better = (p, q) =>
            p.length < q.length || (p.length === q.length && (sel(p) < sel(q) || (sel(p) === sel(q) && cmp(p, q) < 0)))
          if (!best || better(path, best)) best = path
          return
        }
        if (path.length === maxHops) return
        graph.get(at).forEach((e, index) => {
          if (graph.has(e.to) && usable(e, at)) walk(e.to, [...path, { name: at, index, exit: e }])
        })
      }
      walk(from, [])
      return best
    }
    let cases = 0
    let routed = 0
    for (let g = 0; g < 150; g++) {
      const count = 1 + rand(6)
      const entries = Array.from({ length: count }, (_, i) =>
        entry(`m${i}`, {
          edges: Array.from({ length: rand(5) }, () =>
            rand(5) === 0
              ? { from: 'x', key: 'Down', to: 'n' }
              : exit(`n${rand(3)}`, rand(3) === 0 ? 'Select' : 'Right', `m${rand(count)}`),
          ),
        }),
      )
      const graph = exitGraph(entries)
      const blocked = rand(4)
      const usable = (e, name) => (e.pointer.length + name.length + e.to.length) % 4 !== blocked
      const maxHops = 1 + rand(4)
      for (let from = 0; from < count; from++)
        for (let to = 0; to < count; to++) {
          const want = brute(graph, `m${from}`, `m${to}`, usable, maxHops)
          const got = planScreens(graph, `m${from}`, `m${to}`, { usable, maxHops })
          cases++
          if (want) routed++
          expect(got && got.map((s) => [s.name, s.exit.pointer, s.exit.to])).toEqual(
            want && want.map((s) => [s.name, s.exit.pointer, s.exit.to]),
          )
        }
    }
    expect(cases).toBeGreaterThan(300)
    expect(routed).toBeGreaterThan(100)
  })
})
