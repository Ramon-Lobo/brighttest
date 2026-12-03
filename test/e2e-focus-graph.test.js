import { describe, it, expect } from 'vitest'
import {
  KEYS,
  indexTree,
  candidates,
  goalSet,
  screenKey,
  screenLabel,
  focusedRecord,
  predictTarget,
  predictEdge,
  buildEdges,
  planRoute,
} from '../lib/e2e/focus-graph.js'

// Fake focus trees: plain parsed-node objects (the shape lib/e2e/sgnodes.js produces), no device.
const node = (subtype, id, ...rest) => {
  const [x, y, w, h, extra = {}] = rest
  return {
    subtype,
    id,
    text: null,
    uri: null,
    bounds: { x, y, w, h },
    translation: null,
    visible: null,
    focusable: null,
    focused: false,
    opacity: null,
    attrs: {},
    children: [],
    ...extra,
  }
}
const scene = (...children) => [node('MainScene', 'root', 0, 0, 1920, 1080, { children })]
const button = (id, x, y, extra) => node('Button', id, x, y, 200, 60, extra)

function analyse(roots, opts = {}) {
  const index = indexTree(roots)
  const cands = candidates(index, opts)
  return { index, cands, edges: (extra = {}) => buildEdges(cands, { ...opts, ...extra }) }
}
const ids = (cands) => cands.map((c) => c.identity)

// A column x row grid of buttons named r<row>c<col>.
function gridRoots(rows, cols, focus = 'r0c0') {
  const cells = []
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const id = `r${r}c${c}`
      cells.push(button(id, 100 + c * 260, 100 + r * 100, { focused: id === focus }))
    }
  return scene(...cells)
}
const route = (cands, edges, from, goal) => planRoute({ start: from, goals: new Set([goal]), edges })

describe('identity and screen key', () => {
  it('uses #id for unique ids and a path from the nearest unique ancestor otherwise', () => {
    const roots = scene(
      node('Group', 'rowA', 0, 0, 500, 100, { children: [button('ok', 0, 0), button('dup', 0, 0)] }),
      node('Group', 'rowB', 0, 200, 500, 100, { children: [button(null, 0, 200), button('ok2', 250, 200)] }),
      node('Group', null, 0, 400, 500, 100, { children: [button('dup', 0, 400)] }),
    )
    const { index } = analyse(roots)
    const byId = (id) => index.records.find((r) => r.node.id === id)
    expect(byId('ok').identity).toBe('#ok')
    expect(byId('dup').identity).toBe('#rowA/Button[1]')
    const unnamed = index.records.find((r) => r.node.id === null && r.node.subtype === 'Button')
    expect(unnamed.identity).toBe('#rowB/Button[0]')
    expect(index.records.filter((r) => r.node.id === 'dup').map((r) => r.identity)).toEqual([
      '#rowA/Button[1]',
      '#root/Group[2]/Button[0]',
    ])
  })

  it('does not depend on position, so a scrolled node keeps its identity', () => {
    const a = analyse(scene(button('item', 10, 10, { focused: true }))).index
    const b = analyse(scene(button('item', 10, 500, { focused: true }))).index
    expect(a.records[1].identity).toBe(b.records[1].identity)
  })

  it('screen key ignores focus and order, and changes when visible nodes change', () => {
    const k1 = screenKey(indexTree(scene(button('a', 0, 0, { focused: true }), button('b', 0, 100))))
    const k2 = screenKey(indexTree(scene(button('b', 0, 100, { focused: true }), button('a', 0, 0))))
    const k3 = screenKey(indexTree(scene(button('a', 0, 0), button('b', 0, 100), button('c', 0, 200))))
    expect(k1).toMatch(/^S:[0-9a-f]{12}$/)
    expect(k1).toBe(k2)
    expect(k3).not.toBe(k1)
  })

  it('screen key ignores hidden nodes; the label is the outermost visible id below the scene', () => {
    const shown = scene(node('Group', 'panel', 0, 0, 500, 500, { children: [button('a', 0, 0, { focused: true })] }))
    const withHidden = scene(
      node('Group', 'panel', 0, 0, 500, 500, { children: [button('a', 0, 0, { focused: true })] }),
      button('ghost', 0, 600, { visible: false }),
    )
    expect(screenKey(indexTree(withHidden))).toBe(screenKey(indexTree(shown)))
    expect(screenLabel(indexTree(shown))).toBe('panel')
  })
})

describe('candidates', () => {
  it('requires visibility through every ancestor and a non-empty rectangle on the scene', () => {
    const roots = scene(
      node('Group', 'hiddenGroup', 0, 0, 500, 200, { visible: false, children: [button('inHidden', 0, 0)] }),
      node('Group', 'fadedGroup', 0, 0, 500, 200, { opacity: 0, children: [button('inFaded', 0, 100)] }),
      button('flat', 0, 300, { bounds: { x: 0, y: 300, w: 0, h: 60 } }),
      button('offscreen', 5000, 0),
      button('visible', 0, 400),
    )
    const { cands } = analyse(roots)
    expect(ids(cands)).toEqual(['#visible'])
  })

  it('takes widgets, focusable nodes, the focused node and the target; skips plain nodes', () => {
    const roots = scene(
      node('Label', 'plain', 0, 0, 100, 30),
      node('Rectangle', 'flagged', 0, 100, 100, 30, { focusable: true }),
      node('Group', 'cursor', 0, 200, 100, 30, { focused: true }),
      node('Label', 'wanted', 0, 300, 100, 30),
      node('Label', 'seen', 0, 400, 100, 30),
      node('Label', 'named', 0, 500, 100, 30),
      button('widget', 0, 600),
    )
    const base = analyse(roots)
    const target = base.index.records.find((r) => r.node.id === 'wanted').node
    const { cands } = analyse(roots, { target, observed: new Set(['#seen']), named: new Set(['#named']) })
    expect(ids(cands)).toEqual(['#flagged', '#cursor', '#wanted', '#seen', '#named', '#widget'])
    expect(ids(base.cands)).toEqual(['#flagged', '#cursor', '#widget'])
  })

  it('treats a composite as one node: its items are not candidates unless seen focused', () => {
    const list = node('LabelList', 'menu', 0, 0, 300, 300, {
      children: [button('item0', 0, 0), button('item1', 0, 60, { focused: true }), button('item2', 0, 120)],
    })
    const { cands } = analyse(scene(list), { observed: new Set(['#item2']) })
    expect(ids(cands)).toEqual(['#menu', '#item2'])
  })

  it('goal set holds the target and the candidates inside it', () => {
    const roots = scene(
      node('Group', 'toggleRow', 0, 0, 500, 100, { children: [button('toggle', 0, 0)] }),
      button('other', 0, 200),
    )
    const { index, cands } = analyse(roots)
    const target = index.records.find((r) => r.node.id === 'toggleRow').node
    expect([...goalSet(index, cands, target)].sort()).toEqual(['#toggle', '#toggleRow'])
  })

  it('scene-space geometry: parent translation shifts child candidates', () => {
    const roots = scene(
      node('Group', 'shifted', 0, 0, 10, 10, {
        translation: { x: 500, y: 0 },
        children: [button('inner', 0, 0, { focused: true })],
      }),
    )
    const { cands } = analyse(roots)
    expect(cands.find((c) => c.identity === '#inner').rect.x).toBe(500)
  })
})

describe('predicted edges', () => {
  it('prefers the in-beam neighbour, then the nearer one', () => {
    const roots = scene(
      button('a', 100, 100, { focused: true }),
      button('near', 400, 100),
      button('far', 800, 100),
      button('diag', 360, 400),
    )
    const { cands } = analyse(roots)
    const a = cands[0]
    expect(predictTarget(a, 'Right', cands).identity).toBe('#near')
    expect(predictTarget(a, 'Down', cands).identity).toBe('#diag')
    expect(predictTarget(a, 'Up', cands)).toBeNull()
    expect(predictTarget(a, 'Left', cands)).toBeNull()
  })

  it('an in-beam candidate beats a closer one that is out of the beam', () => {
    const roots = scene(
      button('a', 100, 100, { focused: true }),
      button('aside', 320, 140), // overlaps vertically but only by sitting right; not in the Down beam
      button('below', 100, 700),
      button('nearDiag', 330, 200),
    )
    const { cands } = analyse(roots)
    expect(predictTarget(cands[0], 'Down', cands).identity).toBe('#below')
  })

  it('ignores a candidate whose centre is within 4 px of the focused centre along the key', () => {
    const roots = scene(button('a', 100, 100, { focused: true }), button('b', 103, 300))
    const { cands } = analyse(roots)
    expect(predictTarget(cands[0], 'Right', cands)).toBeNull()
    expect(predictTarget(cands[0], 'Down', cands).identity).toBe('#b')
  })

  it('never links a node to its ancestor or descendant', () => {
    const roots = scene(
      node('Group', 'outer', 0, 0, 500, 500, { focusable: true, children: [button('inner', 0, 300)] }),
    )
    const { cands } = analyse(roots)
    const outer = cands.find((c) => c.identity === '#outer')
    expect(predictTarget(outer, 'Down', cands)).toBeNull()
  })

  it('breaks exact ties by tree order', () => {
    const roots = scene(button('a', 100, 100, { focused: true }), button('x', 400, 300), button('y', 400, 300))
    const { cands } = analyse(roots)
    expect(predictTarget(cands[0], 'Down', cands).identity).toBe('#x')
  })
})

describe('in-beam tagging', () => {
  it('predictEdge says whether the winner overlaps the focused rect on the other axis', () => {
    const { cands } = analyse(
      scene(button('a', 0, 0, { focused: true }), button('right', 400, 0), button('diag', 400, 300)),
    )
    const a = cands.find((c) => c.identity === '#a')
    expect(predictEdge(a, 'Right', cands)).toMatchObject({ inBeam: true, b: { identity: '#right' } })
    expect(predictEdge(a, 'Down', cands)).toMatchObject({ inBeam: false, b: { identity: '#diag' } })
    expect(predictEdge(a, 'Up', cands)).toBeNull()
  })
  it('geometry edges carry guess 0 in beam and 1 out of beam; known edges carry 0', () => {
    const { edges } = analyse(
      scene(button('a', 0, 0, { focused: true }), button('right', 400, 0), button('diag', 400, 300)),
    )
    const known = [{ from: '#right', key: 'Down', to: '#diag', source: 'observed' }]
    const e = edges({ known })
    expect(e.find((x) => x.from === '#a' && x.key === 'Right')).toMatchObject({ source: 'geometry', guess: 0 })
    expect(e.find((x) => x.from === '#a' && x.key === 'Down')).toMatchObject({ source: 'geometry', guess: 1 })
    expect(e.find((x) => x.from === '#right' && x.key === 'Down')).toMatchObject({ source: 'observed', guess: 0 })
  })
  it('planRoute prefers fewer guesses over fewer presses, and pressesFirst reverses that', () => {
    const { edges, cands } = analyse(
      scene(button('a', 0, 0, { focused: true }), button('m', 0, 200), button('m2', 500, 200), button('t', 500, 500)),
    )
    const e = edges()
    // in beam all the way: Down to m, Right to m2, Down to t (three presses); Right from a to m2 is a long shot
    const safe = route(cands, e, '#a', '#t')
    expect(safe).toMatchObject({ presses: 3, guesses: 0, keys: ['Down', 'Right', 'Down'] })
    const fast = planRoute({ start: '#a', goals: new Set(['#t']), edges: e, pressesFirst: true })
    expect(fast.presses).toBe(2)
    expect(fast.guesses).toBeGreaterThan(0)
  })
})

describe('route planning', () => {
  it('routes a nested toggle in 2 presses', () => {
    const roots = scene(
      button('saveA', 100, 100, { focused: true }),
      button('saveB', 100, 200),
      node('Group', 'toggleRow', 100, 300, 600, 80, { children: [button('toggle', 100, 300)] }),
    )
    const { index, cands, edges } = analyse(roots)
    const target = index.records.find((r) => r.node.id === 'toggleRow').node
    const r = planRoute({ start: '#saveA', goals: goalSet(index, cands, target), edges: edges() })
    expect(r.presses).toBe(2)
    expect(r.keys).toEqual(['Down', 'Down'])
  })

  it('routes a flat 8x4 panel in 10 presses, straight down then right', () => {
    const { edges, cands } = analyse(gridRoots(8, 4))
    const r = route(cands, edges(), '#r0c0', '#r7c3')
    expect(r.presses).toBe(10)
    expect(r.keys).toEqual([...Array(7).fill('Down'), ...Array(3).fill('Right')])
  })

  it('goes around an observed dead end and stays within the pinned cap of 14', () => {
    const { edges, cands } = analyse(gridRoots(8, 4))
    const known = [{ from: '#r3c0', key: 'Down', to: null, source: 'observed' }]
    const r = route(cands, edges({ known }), '#r0c0', '#r7c3')
    expect(r.presses).toBe(10)
    expect(r.keys).toEqual([...Array(3).fill('Right'), ...Array(7).fill('Down')])
    expect(r.keys.length).toBeLessThanOrEqual(14)
    expect(r.route.some((e) => e.from === '#r3c0' && e.key === 'Down')).toBe(false)
  })

  it('returns null when every route is blocked, and an empty route at the goal', () => {
    const { edges, cands } = analyse(gridRoots(1, 3))
    const known = [{ from: '#r0c1', key: 'Right', to: 'exit:S:abc', source: 'observed' }]
    expect(route(cands, edges({ known }), '#r0c0', '#r0c2')).toBeNull()
    expect(route(cands, edges(), '#r0c0', '#r0c0')).toEqual({ presses: 0, guesses: 0, route: [], keys: [] })
  })

  it('prefers fewer direction changes, then key order Down, Right, Up, Left', () => {
    const { edges, cands } = analyse(gridRoots(2, 2))
    expect(route(cands, edges(), '#r0c0', '#r1c1').keys).toEqual(['Down', 'Right'])
    expect(route(cands, edges(), '#r1c1', '#r0c0').keys).toEqual(['Up', 'Left'])
  })

  it('prefers observed edges over equally short geometry routes', () => {
    const { edges, cands } = analyse(gridRoots(2, 2))
    const known = [
      { from: '#r0c0', key: 'Right', to: '#r0c1', source: 'observed' },
      { from: '#r0c1', key: 'Down', to: '#r1c1', source: 'observed' },
    ]
    expect(route(cands, edges({ known }), '#r0c0', '#r1c1').keys).toEqual(['Right', 'Down'])
  })

  it('applies source precedence: observed > map > reverse > hint > geometry', () => {
    const { edges, cands } = analyse(gridRoots(1, 3))
    const pick = (known) => edges({ known }).find((e) => e.from === '#r0c0' && e.key === 'Right')
    expect(pick([]).source).toBe('geometry')
    expect(pick([{ from: '#r0c0', key: 'Right', to: '#r0c2', source: 'hint' }])).toMatchObject({
      source: 'hint',
      to: '#r0c2',
    })
    expect(
      pick([
        { from: '#r0c0', key: 'Right', to: '#r0c2', source: 'hint' },
        { from: '#r0c0', key: 'Right', to: '#r0c1', source: 'map' },
      ]),
    ).toMatchObject({ source: 'map', to: '#r0c1' })
    expect(
      pick([
        { from: '#r0c0', key: 'Right', to: '#r0c2', source: 'map' },
        { from: '#r0c0', key: 'Right', to: '#r0c1', source: 'observed' },
      ]),
    ).toMatchObject({ source: 'observed', to: '#r0c1' })
    // reverse of an observed move beats geometry and hints for the opposite key
    const rev = edges({
      known: [
        { from: '#r0c2', key: 'Left', to: '#r0c0', source: 'observed' },
        { from: '#r0c0', key: 'Right', to: '#r0c1', source: 'hint' },
      ],
    }).find((e) => e.from === '#r0c0' && e.key === 'Right')
    expect(rev).toMatchObject({ source: 'reverse', to: '#r0c2' })
    expect(cands.length).toBe(3)
  })

  it('a known blocked edge shadows geometry and is not planned', () => {
    const { edges } = analyse(gridRoots(1, 2))
    const e = edges({ known: [{ from: '#r0c0', key: 'Right', to: null, source: 'map' }] })
    expect(e.find((x) => x.from === '#r0c0' && x.key === 'Right')).toBeUndefined()
  })

  it('gives identical key sequences on repeated runs', () => {
    const runs = [0, 1, 2, 3].map(() => {
      const { edges, cands } = analyse(gridRoots(5, 5))
      return route(cands, edges(), '#r0c0', '#r4c4').keys.join(',')
    })
    expect(new Set(runs).size).toBe(1)
  })
})

describe('lists, grids and keyboards (drains)', () => {
  const listScreen = (subtype) =>
    scene(
      node(subtype, 'menu', 100, 100, 300, 300, { focused: true }),
      button('below', 100, 600),
      button('right', 700, 100),
    )

  it('a vertical list costs inner+1 presses to leave on Up/Down, one press on Left/Right', () => {
    const { edges } = analyse(listScreen('LabelList'))
    const composites = { '#menu': { inner: { Down: 2 } } }
    const e = edges({ composites })
    expect(e.find((x) => x.key === 'Down')).toMatchObject({ to: '#below', presses: 3, drain: true })
    expect(e.find((x) => x.key === 'Right')).toMatchObject({ to: '#right', presses: 1, drain: false })
  })

  it('unknown drain assumes 3 inner presses (cost 4) with a cap of 8', () => {
    const { edges } = analyse(listScreen('LabelList'))
    expect(edges().find((x) => x.key === 'Down')).toMatchObject({ presses: 4, cap: 8, drain: true })
  })

  it('uses the largest observed drain, and a map value over it', () => {
    const { edges } = analyse(listScreen('LabelList'))
    const known = [{ from: '#menu', key: 'Down', to: '#below', source: 'observed', drain: 4 }]
    expect(edges({ known }).find((x) => x.key === 'Down')).toMatchObject({ presses: 5, cap: 5 })
    const composites = { '#menu': { inner: { Down: 1 } } }
    expect(edges({ known, composites }).find((x) => x.key === 'Down')).toMatchObject({ presses: 2, cap: 2 })
  })

  it('grids and keyboards drain on all four keys', () => {
    for (const subtype of ['MarkupGrid', 'MiniKeyboard', 'Keyboard', 'DynamicKeyboard']) {
      const { edges } = analyse(listScreen(subtype))
      expect(edges().find((x) => x.key === 'Right').drain).toBe(true)
      expect(edges().find((x) => x.key === 'Down').drain).toBe(true)
    }
  })

  it('a wrap key never leaves the composite', () => {
    const { edges } = analyse(listScreen('LabelList'))
    const composites = { '#menu': { inner: { Down: 2 }, wrap: ['Down'] } }
    expect(edges({ composites }).some((x) => x.from === '#menu' && x.key === 'Down')).toBe(false)
  })

  it('plans through a keyboard drain and counts its presses', () => {
    const roots = scene(
      button('field', 100, 100, { focused: true }),
      node('MiniKeyboard', 'kbd', 100, 300, 600, 300),
      button('submit', 100, 800),
    )
    const { edges, cands } = analyse(roots)
    const composites = { '#kbd': { inner: { Down: 3 } } }
    const r = route(cands, edges({ composites }), '#field', '#submit')
    expect(r.presses).toBe(1 + 4)
    expect(r.keys).toEqual(['Down', 'Down', 'Down', 'Down', 'Down'])
    expect(r.route.map((e) => e.drain)).toEqual([false, true])
  })

  it('steers from the outermost focused composite, not its focused item', () => {
    const roots = scene(
      node('LabelList', 'menu', 0, 0, 200, 300, {
        focused: true,
        children: [button('i0', 0, 0, { focused: true })],
      }),
      button('below', 0, 600),
    )
    const index = indexTree(roots)
    expect(focusedRecord(index).identity).toBe('#menu')
    expect(KEYS).toEqual(['Down', 'Right', 'Up', 'Left'])
    const cands = candidates(index)
    const composites = { '#menu': { inner: { Down: 4 } } }
    const edges = buildEdges(cands, { composites })
    const r = planRoute({ start: focusedRecord(index).identity, goals: new Set(['#below']), edges })
    expect(r.presses).toBe(5)
    expect(r.route[0]).toMatchObject({ from: '#menu', drain: true, cap: 5 })
  })

  it('ignores negative inner and drain values and uses the default', () => {
    const { edges } = analyse(listScreen('LabelList'))
    const composites = { '#menu': { inner: { Down: -2 } } }
    const known = [{ from: '#menu', key: 'Down', to: '#below', source: 'observed', drain: -1 }]
    expect(edges({ composites, known }).find((x) => x.key === 'Down')).toMatchObject({ presses: 4, cap: 8 })
  })

  it('keeps the larger drain when the same fact is seen twice', () => {
    const { edges } = analyse(listScreen('LabelList'))
    const fact = (drain) => ({ from: '#menu', key: 'Down', to: '#below', source: 'observed', drain })
    for (const known of [
      [fact(2), fact(4)],
      [fact(4), fact(2)],
    ]) {
      expect(edges({ known }).find((x) => x.key === 'Down')).toMatchObject({ presses: 5, cap: 5 })
    }
  })
})

// ---- property test: planner vs exhaustive search on random small screens -----------------------------

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// A simulated screen: nodes n0..nK-1, an edge table, and list nodes whose cursor needs inner[key]+1
// consecutive presses of that key before focus leaves. Dead ends, one-way edges, cycles (wrapping) and
// absorbing keys all occur in the random tables.
function randomScreen(rand) {
  const count = 2 + Math.floor(rand() * 5)
  const nodes = []
  for (let i = 0; i < count; i++) {
    const list = rand() < 0.4
    const inner = {}
    if (list) for (const k of KEYS) inner[k] = Math.floor(rand() * 4)
    nodes.push({ id: `n${i}`, list, inner })
  }
  const edge = {} // `${from}|${key}` -> to
  const edges = []
  for (const n of nodes)
    for (const key of KEYS) {
      if (rand() < 0.45) continue // no edge: dead end or absorbing key
      const to = nodes[Math.floor(rand() * count)].id
      if (to === n.id) continue
      const source = rand() < 0.5 ? 'observed' : 'geometry'
      const guess = source === 'geometry' && rand() < 0.4 ? 1 : 0 // an out-of-beam geometry guess
      edge[`${n.id}|${key}`] = { to, guess }
      edges.push({
        from: n.id,
        key,
        to,
        source,
        guess,
        presses: n.list ? n.inner[key] + 1 : 1,
        cap: n.list ? n.inner[key] + 1 : 1,
        drain: n.list,
      })
    }
  return { nodes, edge, edges, byId: new Map(nodes.map((n) => [n.id, n])) }
}

// One key press on the simulated screen. state = { at, last, count, guesses }. A press that leaves the node
// through an out-of-beam guess adds one guess.
function press(screen, state, key) {
  const n = screen.byId.get(state.at)
  const count = n.list ? Math.min(state.last === key ? state.count + 1 : 1, 4) : 1
  const e = screen.edge[`${state.at}|${key}`]
  if (e && (!n.list || count > n.inner[key]))
    return { at: e.to, last: null, count: 0, guesses: state.guesses + e.guess }
  return { at: state.at, last: key, count, guesses: state.guesses }
}

const stateId = (s) => `${s.at}|${s.last || ''}|${s.count}`
const start0 = (at) => ({ at, last: null, count: 0, guesses: 0 })

// Exhaustive search over every reachable (node, run-of-keys) state for the lexicographically cheapest
// (out-of-beam guesses, presses) pair to the goal, or null. Costs are small integers, so relax until stable.
function bestCost(screen, start, goal) {
  const best = new Map([[stateId(start0(start)), { guesses: 0, presses: 0, s: start0(start) }]])
  const less = (a, b) => a.guesses < b.guesses || (a.guesses === b.guesses && a.presses < b.presses)
  let changed = true
  while (changed) {
    changed = false
    for (const cur of [...best.values()])
      for (const key of KEYS) {
        const t = press(screen, cur.s, key)
        const cand = { guesses: t.guesses, presses: cur.presses + 1, s: t }
        const id = stateId(t)
        // guesses accumulate along the path, so compare the path totals stored with the state
        if (!best.has(id) || less(cand, best.get(id))) (best.set(id, cand), (changed = true))
      }
  }
  let out = null
  for (const v of best.values()) if (v.s.at === goal && (!out || less(v, out))) out = v
  return out && { guesses: out.guesses, presses: out.presses }
}

// Brute force over every key sequence shorter than `limit`: does one reach the goal with at most `guesses`
// out-of-beam guesses?
function anySequenceReaches(screen, start, goal, limit, guesses) {
  const walk = (s, left) => {
    if (s.at === goal && s.guesses <= guesses) return true
    if (left === 0) return false
    return KEYS.some((key) => walk(press(screen, s, key), left - 1))
  }
  return walk(start0(start), limit - 1)
}

describe('property: planner agrees with exhaustive search', () => {
  it('matches the fewest out-of-beam guesses, then the fewest presses, and yields a valid route on 400 seeded random screens', () => {
    const rand = mulberry32(20261202)
    let routed = 0
    let unreachable = 0
    let withGuesses = 0
    for (let i = 0; i < 400; i++) {
      const screen = randomScreen(rand)
      const start = screen.nodes[0].id
      const goal = screen.nodes[1 + Math.floor(rand() * (screen.nodes.length - 1))].id
      const plan = planRoute({ start, goals: new Set([goal]), edges: screen.edges })
      const best = bestCost(screen, start, goal)
      if (!plan) {
        expect(best, `screen ${i}: planner found no route but one exists`).toBeNull()
        unreachable++
        continue
      }
      routed++
      if (plan.guesses > 0) withGuesses++
      expect({ guesses: plan.guesses, presses: plan.presses }, `screen ${i}`).toEqual(best)
      expect(plan.keys.length).toBe(plan.presses)
      // the route replays on the simulated screen and lands on the goal
      let s = start0(start)
      for (const key of plan.keys) s = press(screen, s, key)
      expect(s.at, `screen ${i}: route does not reach the goal`).toBe(goal)
      // route edges chain from the start to the goal
      let at = start
      for (const e of plan.route) {
        expect(e.from).toBe(at)
        expect(screen.edge[`${e.from}|${e.key}`].to).toBe(e.to)
        at = e.to
      }
      expect(at).toBe(goal)
      // no shorter key sequence exists (brute force, bounded to keep the test quick)
      if (plan.presses <= 7) expect(anySequenceReaches(screen, start, goal, plan.presses, plan.guesses)).toBe(false)
    }
    expect(routed).toBeGreaterThan(100)
    expect(unreachable).toBeGreaterThan(5)
    expect(withGuesses).toBeGreaterThan(20) // the guess component decides some of the routes
  })

  it('is deterministic: the same seed gives the same routes', () => {
    const run = () => {
      const rand = mulberry32(7)
      const out = []
      for (let i = 0; i < 60; i++) {
        const screen = randomScreen(rand)
        const goal = screen.nodes[screen.nodes.length - 1].id
        const plan = planRoute({ start: 'n0', goals: new Set([goal]), edges: screen.edges })
        out.push(plan ? plan.keys.join(',') : null)
      }
      return out
    }
    expect(run()).toEqual(run())
  })
})

describe('map edges and precedence', () => {
  // a, b, c in a column; geometry says Down from a reaches b.
  const col3 = () => scene(button('a', 100, 100, { focused: true }), button('b', 100, 200), button('c', 100, 300))
  const down = (edges) => edges.find((x) => x.from === '#a' && x.key === 'Down')

  it('orders observed, map, reverse of observed, hint, geometry for one (node, key)', () => {
    const { edges } = analyse(col3())
    const e = (known) => down(edges({ known }))
    const map = { from: '#a', key: 'Down', to: '#c', source: 'map' }
    const observed = { from: '#a', key: 'Down', to: '#b', source: 'observed' }
    const hint = { from: '#a', key: 'Down', to: '#c', source: 'hint' }
    const reverse = { from: '#b', key: 'Up', to: '#a', source: 'observed' } // implies #a Down -> #b
    expect(e([])).toMatchObject({ to: '#b', source: 'geometry' })
    expect(e([hint])).toMatchObject({ to: '#c', source: 'hint' })
    expect(e([hint, map])).toMatchObject({ to: '#c', source: 'map' })
    expect(e([map, observed])).toMatchObject({ to: '#b', source: 'observed' })
    expect(e([hint, reverse])).toMatchObject({ to: '#b', source: 'reverse' })
    expect(e([map, reverse])).toMatchObject({ to: '#c', source: 'map' })
  })

  it('a map edge to null or an exit shadows geometry and is never planned', () => {
    const { edges } = analyse(col3())
    expect(down(edges({ known: [{ from: '#a', key: 'Down', to: null, source: 'map' }] }))).toBeUndefined()
    expect(down(edges({ known: [{ from: '#a', key: 'Down', to: 'exit:side', source: 'map' }] }))).toBeUndefined()
  })

  it('complete keeps only observed and map edges', () => {
    const { edges } = analyse(col3())
    const map = { from: '#a', key: 'Down', to: '#b', source: 'map' }
    const all = edges({ known: [map], complete: true })
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ from: '#a', source: 'map' })
    expect(edges({ known: [{ ...map, source: 'hint' }], complete: true })).toHaveLength(0)
  })

  it('passes a to-list through as alts', () => {
    const { edges } = analyse(col3())
    const e = down(edges({ known: [{ from: '#a', key: 'Down', to: '#b', alts: ['#b', '#c'], source: 'map' }] }))
    expect(e.alts).toEqual(['#b', '#c'])
  })
})
