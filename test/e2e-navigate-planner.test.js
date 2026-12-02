import { describe, it, expect } from 'vitest'
import { focusTo } from '../lib/e2e/navigate.js'
import { parseTree } from '../lib/e2e/sgnodes.js'
import fg from '../lib/e2e/focus-graph.js'

const FAST = { settle: { intervalMs: 0, stableReads: 2, timeoutMs: 200 } }

// A fake device over a flat list of nodes { tag, id, b: [x, y, w, h] }. `routes[key][from] = to` moves focus.
// `inner[id][key] = n` makes a composite swallow n presses of `key` (its inner cursor moves while the tree keeps
// reporting the one node) before the route applies. `reads` counts tree reads; `afterPress[i]` is the focused
// id after press i; `readsBetween[i]` is how many reads happened between press i-1 and press i.
function makeDevice({ nodes, routes, start, inner = {} }) {
  const state = { focus: start, cursor: {}, keys: [], reads: 0, readsBetween: [], afterPress: [], lastReads: 0 }
  const render = () =>
    nodes
      .map(
        (n) =>
          `<${n.tag} name="${n.id}" bounds="{${n.b.join(', ')}}"${n.id === state.focus ? ' focused="true"' : ''} />`,
      )
      .join('')
  return {
    state,
    async keypress(key) {
      state.readsBetween.push(state.reads - state.lastReads)
      state.keys.push(key)
      const cap = inner[state.focus] && inner[state.focus][key]
      const used = state.cursor[`${state.focus}|${key}`] || 0
      if (cap && used < cap) {
        state.cursor[`${state.focus}|${key}`] = used + 1
      } else {
        const to = routes[key] && routes[key][state.focus]
        if (to) {
          state.cursor = {}
          state.focus = to
        }
      }
      state.afterPress.push(state.focus)
      state.lastReads = state.reads
      return 200
    },
    async ecpGet() {
      state.reads++
      return {
        status: 200,
        text: `<sgnodes><All_Nodes node-count="9"><Default name="" /><Scene name="root" bounds="{0, 0, 1920, 1080}">${render()}</Scene></All_Nodes><status>OK</status></sgnodes>`,
      }
    },
  }
}

describe('focusTo lists, grids and keyboards', () => {
  it('drains a list: Down presses until focus leaves the list, in one planned edge', async () => {
    const d = makeDevice({
      nodes: [
        { tag: 'LabelList', id: 'list', b: [0, 0, 300, 300] },
        { tag: 'Button', id: 'below', b: [0, 500, 300, 60] },
      ],
      routes: { Down: { list: 'below' } },
      inner: { list: { Down: 2 } },
      start: 'list',
    })
    const r = await focusTo(d, { id: 'below' }, FAST)
    expect(r.presses).toBe(3)
    expect(r.route.map((e) => [e.key, e.source, e.drain, e.to])).toEqual([
      ['Down', 'geometry', true, '#list'],
      ['Down', 'geometry', true, '#list'],
      ['Down', 'geometry', true, '#below'],
    ])
  })
  it('drains a grid on the horizontal axis too', async () => {
    const d = makeDevice({
      nodes: [
        { tag: 'MarkupGrid', id: 'grid', b: [0, 0, 600, 200] },
        { tag: 'Button', id: 'side', b: [900, 0, 200, 60] },
      ],
      routes: { Right: { grid: 'side' } },
      inner: { grid: { Right: 2 } },
      start: 'grid',
    })
    const r = await focusTo(d, { id: 'side' }, FAST)
    expect(r.presses).toBe(3)
    expect(d.state.keys).toEqual(['Right', 'Right', 'Right'])
    expect(r.route.every((e) => e.drain === true)).toBe(true)
  })
  it('keeps draining a keyboard past the default estimate, up to the cap', async () => {
    const d = makeDevice({
      nodes: [
        { tag: 'Keyboard', id: 'kb', b: [0, 0, 600, 300] },
        { tag: 'Button', id: 'go', b: [0, 500, 200, 60] },
      ],
      routes: { Down: { kb: 'go' } },
      inner: { kb: { Down: 5 } }, // the default estimate is 4 presses; the cap is 8
      start: 'kb',
    })
    const r = await focusTo(d, { id: 'go' }, FAST)
    expect(r.presses).toBe(6)
    expect(r.route.at(-1)).toMatchObject({ key: 'Down', to: '#go', drain: true })
  })
  // A mini keyboard keeps focus on one node through 6 Downs; the 7th hands focus to the next node.
  for (const [inner, label] of [
    [6, 'a mini keyboard that needs 7 presses (past the old cap of 6)'],
    [7, 'a keyboard that needs exactly the cap (8 presses)'],
  ]) {
    it(`drains ${label}`, async () => {
      const d = makeDevice({
        nodes: [
          { tag: 'MiniKeyboard', id: 'kb', b: [0, 0, 600, 300] },
          { tag: 'Button', id: 'kbDone', b: [0, 500, 200, 60] },
        ],
        routes: { Down: { kb: 'kbDone' } },
        inner: { kb: { Down: inner } },
        start: 'kb',
      })
      const r = await focusTo(d, { id: 'kbDone' }, FAST)
      expect(r.presses).toBe(inner + 1)
      expect(d.state.keys).toEqual(Array(inner + 1).fill('Down'))
    })
  }
  it('a keyboard that needs more than the cap fails after the cap on the pointing key, not before', async () => {
    const d = makeDevice({
      nodes: [
        { tag: 'MiniKeyboard', id: 'kb', b: [0, 0, 600, 300] },
        { tag: 'Button', id: 'kbDone', b: [0, 500, 200, 60] },
      ],
      routes: { Down: { kb: 'kbDone' } },
      inner: { kb: { Down: 8 } },
      start: 'kb',
    })
    await expect(focusTo(d, { id: 'kbDone' }, FAST)).rejects.toMatchObject({ code: 'FOCUS_FAILED' })
    expect(d.state.keys.slice(0, 8)).toEqual(Array(8).fill('Down'))
  })
  it('a list that never releases focus is treated as absorbing: plan elsewhere, never past the cap', async () => {
    const d = makeDevice({
      nodes: [
        { tag: 'LabelList', id: 'list', b: [0, 0, 300, 300] },
        { tag: 'Button', id: 'below', b: [0, 500, 300, 60] },
        { tag: 'Button', id: 'side', b: [600, 0, 200, 60] },
      ],
      routes: { Right: { list: 'side' }, Down: { side: 'below' } },
      inner: { list: { Down: 50 } },
      start: 'list',
    })
    const r = await focusTo(d, { id: 'below' }, FAST)
    // list is vertical-only: Right leaves at once. Down is tried up to the cap of 8 and not again.
    expect(d.state.focus).toBe('below')
    expect(d.state.keys.filter((k, i) => k === 'Down' && d.state.afterPress[i] === 'list').length).toBeLessThanOrEqual(
      8,
    )
    expect(r.route.some((e) => e.drain === true)).toBe(true)
  })
})

// ---- property tests: random small focus graphs from fixed seeds -------------------------------------------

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

const KEYS = ['Down', 'Right', 'Up', 'Left']

// A random screen: 4..8 buttons on distinct cells of a 5x4 lattice, a start and a goal. `faithful` tables move
// focus exactly where the planner's geometry predicts; otherwise each (node, key) is faithful, goes to a random
// node, or does nothing, so predictions are often wrong.
function makeCase(seed, faithful) {
  const rand = mulberry32(seed)
  const pick = (n) => Math.floor(rand() * n)
  const cells = []
  for (let i = 0; i < 20; i++) cells.push(i)
  const count = 4 + pick(5)
  const chosen = []
  for (let i = 0; i < count; i++) chosen.push(cells.splice(pick(cells.length), 1)[0])
  const nodes = chosen.map((c, i) => ({
    tag: 'Button',
    id: `n${i}`,
    b: [100 + (c % 5) * 300, 100 + Math.floor(c / 5) * 200, 200, 80],
  }))
  const xml = `<Scene name="root" bounds="{0, 0, 1920, 1080}">${nodes.map((n) => `<Button name="${n.id}" bounds="{${n.b.join(', ')}}" />`).join('')}</Scene>`
  const index = fg.indexTree(
    parseTree(`<sgnodes><All_Nodes node-count="9"><Default name="" />${xml}</All_Nodes><status>OK</status></sgnodes>`)
      .roots,
  )
  const cands = fg.candidates(index)
  const routes = { Down: {}, Right: {}, Up: {}, Left: {} }
  for (const a of cands) {
    for (const key of KEYS) {
      const predicted = fg.predictTarget(a, key, cands)
      const roll = rand()
      if (faithful || roll < 0.5) {
        if (predicted) routes[key][a.node.id] = predicted.node.id
      } else if (roll < 0.8) {
        routes[key][a.node.id] = nodes[pick(nodes.length)].id
      }
    }
  }
  const start = nodes[pick(nodes.length)].id
  let goal = nodes[pick(nodes.length)].id
  if (goal === start) goal = nodes[(nodes.findIndex((n) => n.id === start) + 1) % nodes.length].id
  return { nodes, routes, start, goal, cands, index }
}

const SEEDS = Array.from({ length: 40 }, (_, i) => 1000 + i * 37)

describe('focusTo property tests (seeded random focus graphs)', () => {
  const run = async (seed, faithful, maxPresses = 30) => {
    const c = makeCase(seed, faithful)
    const d = makeDevice({ nodes: c.nodes, routes: c.routes, start: c.start })
    // stability: every press is followed by at least stableReads settled reads before the next decision
    let result = null
    let error = null
    try {
      result = await focusTo(d, { id: c.goal }, { ...FAST, maxPresses })
    } catch (e) {
      error = e
    }
    return { c, d, result, error }
  }

  it('reads the tree after every press and the route log matches the observed focus', async () => {
    let succeeded = 0
    for (const seed of SEEDS) {
      for (const faithful of [true, false]) {
        const { d, result } = await run(seed, faithful)
        d.state.readsBetween.forEach((n, i) => {
          if (i > 0) expect(n, `seed ${seed}: reads before press ${i + 1}`).toBeGreaterThanOrEqual(1)
        })
        if (!result) continue
        succeeded++
        expect(result.route.length, `seed ${seed}`).toBe(result.presses)
        expect(result.route.map((e) => e.key)).toEqual(d.state.keys)
        expect(result.route.map((e) => e.to)).toEqual(d.state.afterPress.map((id) => `#${id}`))
        expect(d.state.focus).toBe(result.route.at(-1).to.slice(1))
      }
    }
    expect(succeeded).toBeGreaterThan(40)
  })

  it('reaches the target whenever the planner reports a route within budget (faithful device)', async () => {
    let planned = 0
    for (const seed of SEEDS) {
      const { c, d, result, error } = await run(seed, true)
      const goalIds = fg.goalSet(c.index, c.cands, c.index.records.find((r) => r.node.id === c.goal).node)
      const plan = fg.planRoute({
        start: `#${c.start}`,
        goals: goalIds,
        edges: fg.buildEdges(c.cands),
      })
      if (plan && plan.presses <= 30) {
        planned++
        expect(error, `seed ${seed}`).toBeNull()
        expect(d.state.focus).toBe(c.goal)
        expect(result.presses, `seed ${seed}`).toBe(plan.presses)
        expect(result.route.every((e) => e.source === 'geometry')).toBe(true)
      }
    }
    expect(planned).toBeGreaterThan(10)
  })

  it('terminates within maxPresses on every seed, including devices that break the prediction', async () => {
    for (const seed of SEEDS) {
      for (const max of [1, 6, 30]) {
        for (const faithful of [true, false]) {
          const { d, error, result } = await run(seed, faithful, max)
          expect(d.state.keys.length, `seed ${seed} max ${max}`).toBeLessThanOrEqual(max)
          if (error) expect(error.code).toBe('FOCUS_FAILED')
          else {
            expect(result.presses).toBeLessThanOrEqual(max)
            expect(result.route).toHaveLength(result.presses)
          }
        }
      }
    }
  })

  it('gives the identical key sequence for the same seed on two runs', async () => {
    for (const seed of SEEDS) {
      for (const faithful of [true, false]) {
        const a = await run(seed, faithful)
        const b = await run(seed, faithful)
        expect(a.d.state.keys, `seed ${seed}`).toEqual(b.d.state.keys)
        expect(a.error && a.error.message).toEqual(b.error && b.error.message)
        expect(a.result && a.result.route).toEqual(b.result && b.result.route)
        if (a.result) expect(a.result.route.map((e) => e.key)).toEqual(a.d.state.keys)
      }
    }
  })

  it('re-plans from the real position when the device violates the predicted geometry', async () => {
    let violated = 0
    for (const seed of SEEDS) {
      const { c, d, result, error } = await run(seed, false)
      const goalNode = c.index.records.find((r) => r.node.id === c.goal).node
      const plan = fg.planRoute({
        start: `#${c.start}`,
        goals: fg.goalSet(c.index, c.cands, goalNode),
        edges: fg.buildEdges(c.cands),
      })
      if (!plan || !plan.route.length) continue
      const first = plan.route[0]
      const real = c.routes[first.key][c.start] ? `#${c.routes[first.key][c.start]}` : `#${c.start}`
      if (real === first.to) continue
      violated++
      // the first press went where the device sent it, not where the plan said, and the run still ended cleanly
      expect(d.state.keys[0], `seed ${seed}`).toBe(first.key)
      if (result) expect(result.route[0].to).toBe(real)
      else expect(error.code).toBe('FOCUS_FAILED')
      expect(d.state.keys.length).toBeLessThanOrEqual(30)
    }
    expect(violated).toBeGreaterThan(5)
  })
})
