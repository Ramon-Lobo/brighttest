import { describe, it, expect } from 'vitest'
import { focusTo, routeBound, center, distance, sameNode, subtreeFocused } from '../lib/e2e/navigate.js'
import { parseTree, screenBounds, flatten } from '../lib/e2e/sgnodes.js'
import { parseFlow } from '../lib/e2e/flow.js'
import { focusRouteDetail } from '../lib/e2e/run.js'
import { RouteFacts } from '../lib/e2e/route-facts.js'
import { createTrace, buildDraft } from '../lib/e2e/route-draft.js'

// An in-memory 3x3 grid "device" that mimics the nav fixture: keypress moves a clamped focus cursor,
// and ecpGet returns a synthetic sgnodes tree with the focused cell flagged. This exercises the focus
// path-finding algorithm (geometry, axis choice, edges, convergence, termination) with no hardware.
function makeGridDevice(startRow = 1, startCol = 1) {
  const state = { row: startRow, col: startCol, presses: 0 }
  const cellBounds = (r, c) => ({ x: 100 + c * 260, y: 160 + r * 160, w: 220, h: 60 })
  const treeXml = () => {
    let cells = ''
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        const b = cellBounds(r, c)
        const foc = r === state.row && c === state.col ? ' focused="true"' : ''
        cells += `<Button name="cell${r}${c}" bounds="{${b.x}, ${b.y}, ${b.w}, ${b.h}}"${foc} />`
      }
    }
    return (
      `<sgnodes><All_Nodes node-count="10"><Default name="" />` +
      `<NavScene name="root" bounds="{0, 0, 1920, 1080}">${cells}</NavScene>` +
      `</All_Nodes><status>OK</status></sgnodes>`
    )
  }
  return {
    state,
    async keypress(key) {
      state.presses++
      if (key === 'Right') state.col = Math.min(state.col + 1, 2)
      else if (key === 'Left') state.col = Math.max(state.col - 1, 0)
      else if (key === 'Down') state.row = Math.min(state.row + 1, 2)
      else if (key === 'Up') state.row = Math.max(state.row - 1, 0)
      return 200
    },
    async ecpGet() {
      return { status: 200, text: treeXml() }
    },
  }
}

const FAST = { settle: { intervalMs: 0, stableReads: 2, timeoutMs: 200 } }

describe('navigate helpers', () => {
  it('center and distance', () => {
    expect(center({ x: 0, y: 0, w: 10, h: 20 })).toEqual({ x: 5, y: 10 })
    expect(distance({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(5)
  })
  it('sameNode compares by id then geometry', () => {
    expect(sameNode({ id: 'a' }, { id: 'a' })).toBe(true)
    expect(sameNode({ id: 'a' }, { id: 'b' })).toBe(false)
    const g = { bounds: { x: 0, y: 0, w: 2, h: 2 }, subtype: 'X' }
    expect(sameNode({ ...g, id: null }, { ...g, id: null })).toBe(true)
  })
  it('subtreeFocused walks descendants', () => {
    const tree = { focused: false, children: [{ focused: true, children: [] }] }
    expect(subtreeFocused(tree)).toBe(true)
  })
})

describe('focusTo path-finding (simulated grid)', () => {
  it('no-op when already focused', async () => {
    const d = makeGridDevice(1, 1)
    const r = await focusTo(d, { id: 'cell11' }, FAST)
    expect(r.presses).toBe(0)
    expect(d.state.presses).toBe(0)
  })
  it('navigates diagonally center→corner in 4 presses', async () => {
    const d = makeGridDevice(1, 1)
    const r = await focusTo(d, { id: 'cell00' }, FAST) // up 1 + left 1 = 2
    expect(r.presses).toBe(2)
    expect(d.state).toMatchObject({ row: 0, col: 0 })
  })
  it('navigates corner→opposite corner (4 presses)', async () => {
    const d = makeGridDevice(0, 0)
    const r = await focusTo(d, { id: 'cell22' }, FAST)
    expect(r.presses).toBe(4)
    expect(d.state).toMatchObject({ row: 2, col: 2 })
  })
  it('reaches an edge-only target requiring both axes', async () => {
    const d = makeGridDevice(2, 0)
    await focusTo(d, { id: 'cell02' }, FAST) // up 2, right 2
    expect(d.state).toMatchObject({ row: 0, col: 2 })
  })
  it('throws a clear error when the target is not on screen', async () => {
    const d = makeGridDevice(1, 1)
    await expect(focusTo(d, { id: 'nonexistent' }, FAST)).rejects.toThrow(/not found on screen/)
  })
  it('collects a trace of the walk without changing it, and the trace builds a draft', async () => {
    const plain = makeGridDevice(1, 1)
    const base = await focusTo(plain, { id: 'cell00' }, FAST)
    const d = makeGridDevice(1, 1)
    const trace = createTrace()
    const r = await focusTo(d, { id: 'cell00' }, { ...FAST, trace })
    expect(r).toEqual(base)
    expect(trace.steps.map((s) => `${s.from} ${s.key} ${s.to}`)).toEqual(
      r.route.map((e) => `${e.from} ${e.key} ${e.to}`),
    )
    expect(trace.steps).toHaveLength(2)
    expect(trace.screens.size).toBe(1)
    const { drafts } = buildDraft(trace)
    expect(drafts).toHaveLength(1)
    expect(drafts[0].map.match.present).toEqual([
      'cell00',
      'cell01',
      'cell02',
      'cell10',
      'cell11',
      'cell12',
      'cell20',
      'cell21',
      'cell22',
      'root',
    ])
    expect(drafts[0].map.edges).toHaveLength(2)
    expect(drafts[0].validation.ok).toBe(true)
  })
})

// Fake device with a focused node that does not move for `still` presses, then (optionally) goes via `mid`
// to the target. Target runSearch sits down-right of the start so both axes are wanted.
function makeStaticDevice({ subtype, still, mid = false }) {
  const state = { presses: 0 }
  const box = (b) => `bounds="{${b.x}, ${b.y}, ${b.w}, ${b.h}}"`
  const start = { x: 100, y: 100, w: 400, h: 200 }
  const midB = { x: 300, y: 500, w: 100, h: 50 }
  const tgt = { x: 800, y: 900, w: 200, h: 60 }
  const treeXml = () => {
    let f
    if (state.presses < still) f = `<${subtype} name="kb" ${box(start)} focused="true" />`
    else if (mid && state.presses === still) f = `<Button name="mid" ${box(midB)} focused="true" />`
    else f = ''
    const hit = !(state.presses < still) && !(mid && state.presses === still)
    return (
      `<sgnodes><All_Nodes node-count="4"><Default name="" />` +
      `<Scene name="root" bounds="{0, 0, 1920, 1080}">${f}` +
      `<Button name="mid" ${box(midB)}${mid && state.presses === still ? ' focused="true"' : ''} />` +
      `<Button name="runSearch" ${box(tgt)}${hit && !(mid && state.presses === still) ? ' focused="true"' : ''} />` +
      `</Scene></All_Nodes><status>OK</status></sgnodes>`
    )
  }
  return {
    state,
    async keypress() {
      state.presses++
      return 200
    },
    async ecpGet() {
      return { status: 200, text: treeXml() }
    },
  }
}

describe('focusTo composite focus', () => {
  for (const n of [3, 5]) {
    it(`presses through a non-moving keyboard (${n} static presses)`, async () => {
      const d = makeStaticDevice({ subtype: 'Keyboard', still: n })
      const r = await focusTo(d, { id: 'runSearch' }, FAST)
      expect(r.presses).toBe(n)
      expect(d.state.presses).toBe(n)
    })
  }
  it('gives up past the cap with an edge error and bounded presses', async () => {
    const d = makeStaticDevice({ subtype: 'Keyboard', still: 20 }) // cap is per axis (8 v + 8 h = 16), so 20 static presses can never get through (8 + 8 + one on each other key = 18)
    await expect(focusTo(d, { id: 'runSearch' }, FAST)).rejects.toMatchObject({
      code: 'FOCUS_FAILED',
      message: expect.stringMatching(/reached an edge/),
    })
    expect(d.state.presses).toBeLessThanOrEqual(18)
  })
  it('ordinary node tries each key once, pointing keys first, then reports the edge', async () => {
    const d = makeStaticDevice({ subtype: 'Button', still: 99 })
    await expect(focusTo(d, { id: 'runSearch' }, FAST)).rejects.toThrow(
      /reached an edge .* after 4 press.*keys pressed: Down, Right, /,
    )
    expect(d.state.presses).toBe(4)
  })
  it('a composite that never moves terminates with an error', async () => {
    const d = makeStaticDevice({ subtype: 'VKBGrid', still: 1e9 })
    await expect(focusTo(d, { id: 'runSearch' }, FAST)).rejects.toMatchObject({ code: 'FOCUS_FAILED' })
    expect(d.state.presses).toBeLessThanOrEqual(18) // 8 + 8 on the pointing keys, one each on the other two
  })
  it('composite that moves to a new node on press 2 keeps converging', async () => {
    const d = makeStaticDevice({ subtype: 'Keyboard', still: 2, mid: true })
    const r = await focusTo(d, { id: 'runSearch' }, FAST)
    expect(r.presses).toBe(3)
  })
})

describe('flow parser — focus step', () => {
  it('parses focus with a selector and optional maxPresses', () => {
    const flow = parseFlow('steps:\n  - focus: { id: tile, maxPresses: 12 }\n')
    expect(flow.steps[0]).toMatchObject({ op: 'focus', selector: { id: 'tile' }, maxPresses: 12 })
  })
  it('requires a selector on focus', () => {
    expect(() => parseFlow('steps:\n  - focus: { maxPresses: 5 }\n')).toThrow(/focus needs a selector/)
  })
})

// ---- panel-routed focus: a simulated device whose panel (not the nodes) routes focus --------------------------
// `spec` is a nested node tree: { tag, id, translation, bounds, children }. `routes` maps key → { from: to }.
// A LabelList with `items` moves an inner item cursor first (the tree keeps reporting the one list node).
function makePanelDevice({ spec, routes, start, items = {} }) {
  const state = { focus: start, item: 0, presses: 0, keys: [], log: [] }
  const tup = (b) => `{${b.join(', ')}}`
  const render = (n) => {
    const attrs = [
      n.id ? ` name="${n.id}"` : '',
      n.bounds ? ` bounds="${tup(n.bounds)}"` : '',
      n.translation ? ` translation="${tup(n.translation)}"` : '',
      n.id && n.id === state.focus ? ' focused="true"' : '',
    ].join('')
    const kids = (n.children || []).map(render).join('')
    return `<${n.tag}${attrs}>${kids}</${n.tag}>`
  }
  return {
    state,
    async keypress(key) {
      state.presses++
      state.keys.push(key)
      state.log.push(`${state.focus}:${key}`)
      const n = items[state.focus]
      if (n && (key === 'Down' || key === 'Up')) {
        const nextItem = state.item + (key === 'Down' ? 1 : -1)
        if (nextItem >= 0 && nextItem < n) {
          state.item = nextItem
          return 200
        }
      }
      const to = routes[key] && routes[key][state.focus]
      if (to) {
        state.focus = to
        state.item = 0
      }
      return 200
    },
    async ecpGet() {
      return {
        status: 200,
        text: `<sgnodes><All_Nodes node-count="9"><Default name="" />${render(spec)}</All_Nodes><status>OK</status></sgnodes>`,
      }
    },
  }
}

// The panel from the field reports: routes only between the nodes named here.
const PANEL_ROUTES = {
  Down: { saveA: 'saveB', saveB: 'toggle', toggle: 'saveC', saveC: 'apply', apply: 'clear1' },
  Up: {
    saveB: 'saveA',
    toggle: 'saveB',
    saveC: 'toggle',
    apply: 'saveC',
    clear1: 'apply',
    clear2: 'apply',
    clear3: 'apply',
    clear4: 'apply',
  },
  Right: { saveA: 'fieldA', saveB: 'fieldB', saveC: 'fieldC', clear1: 'clear2', clear2: 'clear3', clear3: 'clear4' },
  Left: { fieldA: 'saveA', fieldB: 'saveB', fieldC: 'saveC', clear2: 'clear1', clear3: 'clear2', clear4: 'clear3' },
}

const btn = (id, b) => ({ tag: 'Button', id, bounds: b })
// Flat layout: every node a direct child of the panel, bounds = translation.
const FLAT = {
  tag: 'Scene',
  id: 'root',
  bounds: [0, 0, 1920, 1080],
  children: [
    {
      tag: 'FlatPanel',
      id: 'panel',
      translation: [0, 0],
      bounds: [0, 0, 1920, 1080],
      children: [
        btn('saveA', [0, 0, 239, 96]),
        btn('fieldA', [220, 0, 500, 96]),
        btn('saveB', [0, 100, 238, 96]),
        btn('fieldB', [220, 100, 500, 96]),
        { tag: 'LabelList', id: 'toggle', bounds: [0, 200, 400, 150] },
        btn('saveC', [0, 380, 238, 96]),
        btn('fieldC', [220, 380, 500, 96]),
        btn('apply', [0, 480, 238, 96]),
        btn('clear1', [0, 580, 243, 96]),
        btn('clear2', [160, 580, 243, 96]),
        btn('clear3', [320, 580, 243, 96]),
        btn('clear4', [480, 580, 243, 96]),
      ],
    },
  ],
}
// Nested layout: bounds are in the PARENT's space, so each row/the content group carries a translation.
const row = (id, y, kids) => ({ tag: 'LayoutGroup', id, translation: [0, y], bounds: [0, y, 760, 96], children: kids })
const NESTED = {
  tag: 'Scene',
  id: 'root',
  bounds: [0, 0, 1920, 1080],
  children: [
    {
      tag: 'NestedPanel',
      id: 'panel',
      translation: [0, 0],
      bounds: [0, 0, 1920, 1080],
      children: [
        {
          tag: 'LayoutGroup',
          id: 'content',
          translation: [0, 480],
          bounds: [0, 88, 760, 904],
          children: [
            row('rowA', -392, [btn('saveA', [0, 0, 239, 96]), btn('fieldA', [259, 0, 500, 96])]),
            row('rowB', -276, [btn('saveB', [0, 0, 239, 96]), btn('fieldB', [259, 0, 500, 96])]),
            { tag: 'LabelList', id: 'toggle', bounds: [0, -160, 472, 204] },
            row('rowC', 54, [btn('saveC', [0, 0, 239, 96]), btn('fieldC', [259, 0, 500, 96])]),
            btn('apply', [0, 170, 239, 96]),
            row('clearRow', 286, [
              btn('clear1', [0, 0, 243, 96]),
              btn('clear2', [253, 0, 243, 96]),
              btn('clear3', [506, 0, 243, 96]),
              btn('clear4', [756, 0, 243, 96]),
            ]),
          ],
        },
      ],
    },
  ],
}

describe('screenBounds (ancestor translations)', () => {
  it('adds ancestor translations and leaves raw bounds untouched', () => {
    const dev = makePanelDevice({ spec: NESTED, routes: {}, start: 'saveA' })
    return dev.ecpGet().then(({ text }) => {
      const { roots } = parseTree(text)
      const all = flatten(roots)
      const toggle = all.find((n) => n.id === 'toggle')
      const geo = screenBounds(roots)
      expect(toggle.bounds).toEqual({ x: 0, y: -160, w: 472, h: 204 }) // raw, parent space
      expect(geo.get(toggle)).toEqual({ x: 0, y: 320, w: 472, h: 204 })
      expect(geo.get(all.find((n) => n.id === 'saveA'))).toEqual({ x: 0, y: 88, w: 239, h: 96 })
    })
  })
})

describe('focusTo with nested parents (bounds in parent space)', () => {
  it('steers Down twice from saveA to toggle', async () => {
    const d = makePanelDevice({ spec: NESTED, routes: PANEL_ROUTES, start: 'saveA', items: { toggle: 3 } })
    const r = await focusTo(d, { id: 'toggle' }, FAST)
    expect(r.presses).toBe(2)
    expect(d.state.keys).toEqual(['Down', 'Down'])
    expect(r.route).toEqual([
      { from: '#saveA', key: 'Down', to: '#saveB', source: 'geometry' },
      { from: '#saveB', key: 'Down', to: '#toggle', source: 'geometry' },
    ])
  })
  it('reaches clear4 in a nested panel without oscillating', async () => {
    const d = makePanelDevice({ spec: NESTED, routes: PANEL_ROUTES, start: 'saveA', items: { toggle: 3 } })
    await focusTo(d, { id: 'clear4' }, { ...FAST })
    expect(d.state.focus).toBe('clear4')
  })
})

describe('focusTo backtracking (panel-routed dead ends)', () => {
  const run = (extra = {}) => {
    const d = makePanelDevice({ spec: FLAT, routes: PANEL_ROUTES, start: 'saveA', items: { toggle: 3 }, ...extra })
    return { d, p: focusTo(d, { id: 'clear4' }, { ...FAST, maxPresses: 30 }) }
  }
  it('flat layout: reaches clear4 in 10 presses (the shortest), at most 14', async () => {
    const { d, p } = run()
    const r = await p
    expect(d.state.focus).toBe('clear4')
    expect(r.presses).toBeLessThanOrEqual(14)
    expect(r.presses).toBe(10)
    expect(d.state.presses).toBe(r.presses)
  })
  it('is deterministic: two runs press the same keys', async () => {
    const a = run(),
      b = run()
    await Promise.all([a.p, b.p])
    expect(a.d.state.keys).toEqual(b.d.state.keys)
  })
  it('re-plans from the real position after a wrong prediction and never repeats a press that did nothing', async () => {
    // Geometry says Down from saveA reaches saveB; this device sends it to toggle instead.
    const routes = { ...PANEL_ROUTES, Down: { ...PANEL_ROUTES.Down, saveA: 'toggle' } }
    const d = makePanelDevice({ spec: FLAT, routes, start: 'saveA', items: { toggle: 3 } })
    const r = await focusTo(d, { id: 'clear4' }, { ...FAST, maxPresses: 30 })
    expect(d.state.focus).toBe('clear4')
    expect(r.route[0]).toEqual({ from: '#saveA', key: 'Down', to: '#toggle', source: 'geometry' })
    expect(r.route[1].from).toBe('#toggle') // the next press is planned from where focus really is
    const counts = {}
    for (const e of d.state.log) counts[e] = (counts[e] || 0) + 1
    expect(Object.entries(counts).filter(([, n]) => n > 1)).toEqual([['toggle:Down', 3]])
    expect(r.presses).toBeLessThan(10)
  })
  it('explores an untried key, then retreats along recorded moves, when no route is known', async () => {
    // Only Down (s to n) and Up (n to s) exist at first; the goal is reached by Right from n, a move geometry
    // never predicts (the goal sits up and to the left of everything).
    const spec = {
      tag: 'Scene',
      id: 'root',
      bounds: [0, 0, 1920, 1080],
      children: [btn('goal', [0, 0, 100, 50]), btn('s', [500, 500, 100, 50]), btn('n', [500, 700, 100, 50])],
    }
    const routes = { Down: { s: 'n' }, Up: { n: 's' }, Right: { n: 'goal' } }
    const d = makePanelDevice({ spec, routes, start: 's' })
    const r = await focusTo(d, { id: 'goal' }, FAST)
    expect(d.state.focus).toBe('goal')
    expect(r.route.map((e) => `${e.from}:${e.key}:${e.source}`)).toEqual([
      '#s:Up:geometry', // predicted (the goal is above), nothing happens
      '#s:Left:geometry', // predicted (the goal is left), nothing happens
      '#s:Down:geometry', // a predicted way via n
      '#n:Left:geometry', // predicted too, nothing happens
      '#n:Up:explore', // no route: an untried key, which lands back on s
      '#s:Right:explore', // no route left: the one untried key at s
      '#s:Down:observed', // retreat along the recorded move to n, which has an untried key
      '#n:Right:explore',
    ])
    expect(r.route.at(-1).to).toBe('#goal')
    expect(d.state.keys).toEqual(r.route.map((e) => e.key))
  })
  it('keeps nodes that share an id apart (reusable rows)', async () => {
    const state = { idx: 0, keys: [] }
    const row = (i) =>
      `<Button name="row" text="${['One', 'Two', 'Three'][i]}" bounds="{0, ${i * 100}, 200, 60}"${state.idx === i ? ' focused="true"' : ''} />`
    const d = {
      async keypress(key) {
        state.keys.push(key)
        if (key === 'Down') state.idx = Math.min(2, state.idx + 1)
        return 200
      },
      async ecpGet() {
        return {
          status: 200,
          text: `<sgnodes><All_Nodes node-count="4"><Default name="" /><Scene name="root" bounds="{0, 0, 1920, 1080}">${[0, 1, 2].map(row).join('')}</Scene></All_Nodes><status>OK</status></sgnodes>`,
        }
      },
    }
    const r = await focusTo(d, { text: 'Three' }, FAST)
    expect(r.presses).toBe(2)
    expect(state.keys).toEqual(['Down', 'Down'])
  })
  it('keeps steering at the last scene-space rectangle when the target leaves the tree', async () => {
    const state = { idx: 0, keys: [] }
    const d = {
      async keypress(key) {
        state.keys.push(key)
        if (key === 'Down') state.idx++
        return 200
      },
      async ecpGet() {
        const cell = (i) =>
          `<Button name="c${i}" bounds="{0, ${i * 100}, 200, 60}"${state.idx === i ? ' focused="true"' : ''} />`
        const tgt = state.keys.length === 0 ? '<Button name="tgt" bounds="{0, 400, 200, 60}" />' : ''
        return {
          status: 200,
          text: `<sgnodes><All_Nodes node-count="4"><Default name="" /><Scene name="root" bounds="{0, 0, 1920, 1080}">${[0, 1, 2, 3].map(cell).join('')}${tgt}</Scene></All_Nodes><status>OK</status></sgnodes>`,
        }
      },
    }
    await expect(focusTo(d, { id: 'tgt' }, { ...FAST, maxPresses: 4 })).rejects.toThrow(/gave up after 4 presses/)
    expect(state.keys).toEqual(['Down', 'Down', 'Down', 'Down'])
  })
  it('reports an edge with the keys pressed when the target is unreachable', async () => {
    const d = makePanelDevice({ spec: FLAT, routes: { Down: { saveA: 'saveB' } }, start: 'saveA' })
    await expect(focusTo(d, { id: 'clear4' }, { ...FAST, maxPresses: 30 })).rejects.toMatchObject({
      code: 'FOCUS_FAILED',
      message: expect.stringMatching(/reached an edge .*no untried key left.*keys pressed: .*Down/),
    })
    expect(d.state.presses).toBeLessThan(30)
  })
  it('a budget too small for the planned route still presses, then stops at maxPresses', async () => {
    // The route is not made of known moves, so the budget is not refused up front: the walk runs.
    const d = makePanelDevice({ spec: FLAT, routes: PANEL_ROUTES, start: 'saveA', items: { toggle: 3 } })
    await expect(focusTo(d, { id: 'clear4' }, { ...FAST, maxPresses: 1 })).rejects.toThrow(/gave up after 1 presses/)
    expect(d.state.presses).toBe(1)
  })
  it('takes the cheaper route by presses when the one with fewer long shots does not fit the budget', async () => {
    // a has b, c, d stacked below it and the target far to the lower right. The in-beam route is four presses
    // (Down x3, Right); the app also routes Right from a straight to the target (a long shot, one press).
    const spec = {
      tag: 'Scene',
      id: 'root',
      bounds: [0, 0, 1920, 1080],
      children: [
        btn('a', [0, 0, 100, 50]),
        btn('b', [0, 200, 100, 50]),
        btn('c', [0, 400, 100, 50]),
        btn('d', [0, 600, 100, 50]),
        btn('t', [600, 600, 100, 50]),
      ],
    }
    const routes = { Right: { a: 't' }, Down: { a: 'b', b: 'c', c: 'd' } }
    for (const max of [1, 2]) {
      const d = makePanelDevice({ spec, routes, start: 'a' })
      const r = await focusTo(d, { id: 't' }, { ...FAST, maxPresses: max })
      expect(r.route).toEqual([{ from: '#a', key: 'Right', to: '#t', source: 'geometry' }])
      expect(d.state.keys).toEqual(['Right'])
    }
  })
  it('keeps the in-beam route when it exactly fits the budget (four presses, maxPresses 4)', async () => {
    const spec = {
      tag: 'Scene',
      id: 'root',
      bounds: [0, 0, 1920, 1080],
      children: [
        btn('a', [0, 0, 100, 50]),
        btn('b', [0, 200, 100, 50]),
        btn('c', [0, 400, 100, 50]),
        btn('d', [0, 600, 100, 50]),
        btn('t', [600, 600, 100, 50]),
      ],
    }
    const routes = { Down: { a: 'b', b: 'c', c: 'd' }, Right: { d: 't' } }
    const d = makePanelDevice({ spec, routes, start: 'a' })
    await focusTo(d, { id: 't' }, { ...FAST, maxPresses: 4 })
    expect(d.state.keys).toEqual(['Down', 'Down', 'Down', 'Right'])
  })
  it('does not refuse a budget the walk can meet after a wrong prediction (target scrolled out)', async () => {
    // From c0 the target is four presses away, but the first Down skips a cell and the rest is two presses.
    const state = { idx: 0, keys: [] }
    const d = {
      async keypress(key) {
        state.keys.push(key)
        if (key === 'Down') state.idx += state.keys.length === 1 ? 2 : 1
        return 200
      },
      async ecpGet() {
        const cell = (i) =>
          `<Button name="c${i}" bounds="{0, ${i * 100}, 200, 60}"${state.idx === i ? ' focused="true"' : ''} />`
        const shown = state.keys.length === 0 || state.idx >= 4
        const tgt = shown
          ? `<Button name="tgt" bounds="{0, 400, 200, 60}"${state.idx === 4 ? ' focused="true"' : ''} />`
          : ''
        return {
          status: 200,
          text: `<sgnodes><All_Nodes node-count="4"><Default name="" /><Scene name="root" bounds="{0, 0, 1920, 1080}">${[0, 1, 2, 3].map(cell).join('')}${tgt}</Scene></All_Nodes><status>OK</status></sgnodes>`,
        }
      },
    }
    const r = await focusTo(d, { id: 'tgt' }, { ...FAST, maxPresses: 3 })
    expect(r.presses).toBe(3)
    expect(state.keys).toEqual(['Down', 'Down', 'Down'])
  })
  it('counts explore and retreat presses against maxPresses', async () => {
    const spec = {
      tag: 'Scene',
      id: 'root',
      bounds: [0, 0, 1920, 1080],
      children: [btn('goal', [0, 0, 100, 50]), btn('s', [500, 500, 100, 50]), btn('n', [500, 700, 100, 50])],
    }
    const routes = { Down: { s: 'n' }, Up: { n: 's' }, Right: { n: 'goal' } }
    const d = makePanelDevice({ spec, routes, start: 's' })
    await expect(focusTo(d, { id: 'goal' }, { ...FAST, maxPresses: 6 })).rejects.toThrow(/gave up after 6 presses/)
    expect(d.state.presses).toBe(6)
  })
  it('reports the screen the walk started on', async () => {
    const d = makePanelDevice({ spec: FLAT, routes: PANEL_ROUTES, start: 'saveA', items: { toggle: 3 } })
    const r = await focusTo(d, { id: 'clear4' }, FAST)
    expect(r.route).toHaveLength(r.presses)
    expect(r.screen).toMatchObject({ label: 'panel', key: expect.stringMatching(/^S:[0-9a-f]{12}$/) })
  })
  it('does not fail fast on a budget that suffices: apply in the flat layout with 6 and 7 presses', async () => {
    for (const max of [6, 7]) {
      const d = makePanelDevice({ spec: FLAT, routes: PANEL_ROUTES, start: 'saveA', items: { toggle: 3 } })
      const r = await focusTo(d, { id: 'apply' }, { ...FAST, maxPresses: max })
      expect(r.presses).toBe(6)
    }
  })
  it('does not fail fast on the smallest budget that works: flat clear4 with 10', async () => {
    const d = makePanelDevice({ spec: FLAT, routes: PANEL_ROUTES, start: 'saveA', items: { toggle: 3 } })
    const r = await focusTo(d, { id: 'clear4' }, { ...FAST, maxPresses: 10 })
    expect(r.presses).toBe(10)
  })
  it('a budget one short of the real cost stops the walk without exceeding it', async () => {
    const d = makePanelDevice({ spec: FLAT, routes: PANEL_ROUTES, start: 'saveA', items: { toggle: 3 } })
    await expect(focusTo(d, { id: 'clear4' }, { ...FAST, maxPresses: 9 })).rejects.toThrow(/gave up after 9 presses/)
    expect(d.state.presses).toBe(9)
  })
})

// The panel from the field reports, from saveA with geometry alone: press counts of the 01/02 navigator on the
// same fake (old) against the planner (new). From these save-A starts the planner never needs more than the old
// navigator (other starts can take one more press).
describe('focusTo press counts on the panel fake (from saveA)', () => {
  const OLD = {
    FLAT: { toggle: 2, clear4: 20, apply: 6, clear1: 7, clear2: 9, fieldC: 10 },
    NESTED: { toggle: 2, clear4: 24, apply: 6, clear1: 7, clear2: 12, fieldC: 10 },
  }
  const NEW = {
    FLAT: { toggle: 2, clear4: 10, apply: 6, clear1: 7, clear2: 8, fieldC: 6 },
    NESTED: { toggle: 2, clear4: 13, apply: 6, clear1: 7, clear2: 8, fieldC: 6 },
  }
  for (const [name, spec] of [
    ['FLAT', FLAT],
    ['NESTED', NESTED],
  ]) {
    for (const target of Object.keys(OLD[name])) {
      it(`${name} layout, ${target}: ${NEW[name][target]} presses (old navigator ${OLD[name][target]})`, async () => {
        const d = makePanelDevice({ spec, routes: PANEL_ROUTES, start: 'saveA', items: { toggle: 3 } })
        const r = await focusTo(d, { id: target }, FAST)
        expect(d.state.focus).toBe(target)
        expect(r.presses).toBe(NEW[name][target])
        expect(r.presses).toBeLessThanOrEqual(OLD[name][target])
      })
    }
  }
})

describe('focusTo budget and ghost steering', () => {
  it('reports a press that leaves the screen on the last allowed press, and does not undo it', async () => {
    const d = makeExitDevice()
    await expect(focusTo(d, { id: 'b' }, { ...FAST, maxPresses: 1 })).rejects.toThrow(
      /gave up after 1 presses.*left screen .*not returned/,
    )
    expect(d.state.keys).toEqual(['Right'])
  })
  it('counts the opposite press against maxPresses', async () => {
    const d = makeExitDevice()
    await expect(focusTo(d, { id: 't' }, { ...FAST, maxPresses: 2 })).rejects.toThrow(/gave up after 2 presses/)
    expect(d.state.keys).toEqual(['Right', 'Left'])
  })
  it('plans toward the last known rectangle while the target is out of the tree, then lands on it', async () => {
    // The first Down jumps two cells (a wrong prediction) and the target leaves the tree; it is back once
    // focus reaches the end of the list. The moves made while it was gone are planned, not explore guesses.
    const state = { idx: 0, keys: [] }
    const d = {
      async keypress(key) {
        state.keys.push(key)
        if (key === 'Down') state.idx += state.keys.length === 1 ? 2 : 1
        return 200
      },
      async ecpGet() {
        const cell = (i) =>
          `<Button name="c${i}" bounds="{0, ${i * 100}, 200, 60}"${state.idx === i ? ' focused="true"' : ''} />`
        const shown = state.keys.length === 0 || state.idx >= 4
        const tgt = shown
          ? `<Button name="tgt" bounds="{0, 400, 200, 60}"${state.idx === 4 ? ' focused="true"' : ''} />`
          : ''
        return {
          status: 200,
          text: `<sgnodes><All_Nodes node-count="4"><Default name="" /><Scene name="root" bounds="{0, 0, 1920, 1080}">${[0, 1, 2, 3].map(cell).join('')}${tgt}</Scene></All_Nodes><status>OK</status></sgnodes>`,
        }
      },
    }
    const r = await focusTo(d, { id: 'tgt' }, FAST)
    expect(r.route.map((e) => `${e.from}:${e.key}->${e.to}:${e.source}`)).toEqual([
      '#c0:Down->#c2:geometry',
      '#c2:Down->#c3:geometry',
      '#c3:Down->#tgt:geometry',
    ])
  })
  it('nudges Down once when nothing is focused, then plans from the cursor it finds', async () => {
    const state = { focus: null, keys: [] }
    const d = {
      async keypress(key) {
        state.keys.push(key)
        if (state.focus === null) state.focus = 'a'
        else if (key === 'Down' && state.focus === 'a') state.focus = 'b'
        return 200
      },
      async ecpGet() {
        const n = (id, y) =>
          `<Button name="${id}" bounds="{0, ${y}, 200, 60}"${state.focus === id ? ' focused="true"' : ''} />`
        return {
          status: 200,
          text: `<sgnodes><All_Nodes node-count="3"><Default name="" /><Scene name="root" bounds="{0, 0, 1920, 1080}">${n('a', 0)}${n('b', 200)}</Scene></All_Nodes><status>OK</status></sgnodes>`,
        }
      },
    }
    const r = await focusTo(d, { id: 'b' }, FAST)
    expect(state.keys).toEqual(['Down', 'Down'])
    expect(r.route).toEqual([
      { from: null, key: 'Down', to: '#a', source: 'explore' },
      { from: '#a', key: 'Down', to: '#b', source: 'geometry' },
    ])
  })
})

// ---- leaving the screen and coming back --------------------------------------------------------------------
// Screen one: a (Right leaves the screen), b, c below a, target t. Screen two: one node, Left returns to a.
function makeExitDevice({ back = true } = {}) {
  const state = { screen: 'one', focus: 'a', keys: [] }
  const box = (id, b) =>
    `<Button name="${id}" bounds="{${b.join(', ')}}"${state.focus === id ? ' focused="true"' : ''} />`
  const tree = () =>
    state.screen === 'one'
      ? [
          box('a', [0, 0, 100, 50]),
          box('b', [300, 0, 100, 50]),
          box('t', [600, 0, 100, 50]),
          box('c', [0, 300, 100, 50]),
        ].join('')
      : box('other', [0, 0, 200, 100])
  return {
    state,
    async keypress(key) {
      state.keys.push(key)
      if (state.screen === 'one' && state.focus === 'a' && key === 'Right') {
        state.screen = 'two'
        state.focus = 'other'
      } else if (state.screen === 'two' && key === 'Left' && back) {
        state.screen = 'one'
        state.focus = 'a'
      } else if (state.screen === 'one' && state.focus === 'a' && key === 'Down') state.focus = 'c'
      else if (state.screen === 'one' && state.focus === 'c' && key === 'Right') state.focus = 't'
      return 200
    },
    async ecpGet() {
      return {
        status: 200,
        text: `<sgnodes><All_Nodes node-count="5"><Default name="" /><Scene name="root" bounds="{0, 0, 1920, 1080}">${tree()}</Scene></All_Nodes><status>OK</status></sgnodes>`,
      }
    },
  }
}

describe('focusTo leaving the screen', () => {
  it('presses the opposite key once, then plans around the exit', async () => {
    const d = makeExitDevice()
    const r = await focusTo(d, { id: 't' }, FAST)
    expect(d.state.focus).toBe('t')
    expect(d.state.keys).toEqual(['Right', 'Left', 'Down', 'Right'])
    expect(r.route.map((e) => `${e.from}:${e.key}:${e.source}`)).toEqual([
      '#a:Right:geometry',
      '#other:Left:reverse',
      '#a:Down:geometry',
      '#c:Right:geometry',
    ])
  })
  it('fails with the exit message when the opposite key does not bring the screen back', async () => {
    const d = makeExitDevice({ back: false })
    await expect(focusTo(d, { id: 't' }, FAST)).rejects.toMatchObject({
      code: 'FOCUS_FAILED',
      message: expect.stringMatching(/pressing Right on #a left the screen and Left did not bring it back/),
    })
    expect(d.state.keys).toEqual(['Right', 'Left'])
  })
})

describe('focus step detail', () => {
  const route = (...sources) => sources.map((source) => ({ source }))
  it('names the screen and counts presses by kind of move', () => {
    expect(
      focusRouteDetail(10, route(...Array(8).fill('geometry'), 'explore', 'explore'), { label: 'settings-menu' }),
    ).toBe('10 presses on screen "settings-menu": geometry 8, explore 2')
  })
  it('lists the kinds of move in a fixed order however they were mixed', () => {
    expect(
      focusRouteDetail(6, route('reverse', 'explore', 'geometry', 'observed', 'geometry', 'explore'), { label: 's' }),
    ).toBe('6 presses on screen "s": observed 1, reverse 1, geometry 2, explore 2')
  })
  it('omits the screen when it has no label and keeps the singular and zero forms', () => {
    expect(focusRouteDetail(1, route('observed'), { key: 'S:0', label: null })).toBe('1 press: observed 1')
    expect(focusRouteDetail(0, [], { label: 'x' })).toBe('0 presses')
  })
  it('describes a real planned walk', async () => {
    const d = makePanelDevice({ spec: NESTED, routes: PANEL_ROUTES, start: 'saveA', items: { toggle: 3 } })
    const { presses, route: r, screen } = await focusTo(d, { id: 'toggle' }, FAST)
    expect(focusRouteDetail(presses, r, screen)).toBe('2 presses on screen "panel": geometry 2')
  })
})

describe('routeBound (the up-front budget check)', () => {
  const edge = (over) => ({
    from: '#a',
    key: 'Down',
    to: '#b',
    source: 'geometry',
    presses: 1,
    cap: 1,
    drain: false,
    ...over,
  })
  it('counts a drain of unknown depth as one press and is not exact', () => {
    expect(routeBound([edge({ drain: true, presses: 4, cap: 8 })])).toEqual({ presses: 1, known: false })
  })
  it('is exact when every edge is known: a known drain keeps its full count', () => {
    const route = [
      edge({ source: 'observed', drain: true, presses: 3, cap: 3 }),
      edge({ source: 'map', from: '#b', to: '#c', presses: 1 }),
    ]
    expect(routeBound(route)).toEqual({ presses: 4, known: true })
  })
  it('one geometry edge makes the bound inexact', () => {
    expect(routeBound([edge({ source: 'observed' }), edge({ source: 'geometry' })]).known).toBe(false)
  })
})

describe('focusTo with run-wide facts (panel fake)', () => {
  const panel = (start) => makePanelDevice({ spec: FLAT, routes: PANEL_ROUTES, start, items: { toggle: 3 } })
  const withFacts = (partition, unitId) => ({ ...FAST, facts: { partition, unitId } })
  const sources = (r) => [...new Set(r.route.map((e) => e.source))]

  it('a later flow skips a press an earlier flow learned was wasted, and still verifies every press', async () => {
    const part = new RouteFacts().partition('192.0.2.1', 'dev')
    const first = panel('fieldA')
    const r1 = await focusTo(first, { id: 'clear4' }, withFacts(part, 'flow-a'))
    expect(r1.presses).toBe(12)
    expect(sources(r1)).toEqual(['geometry'])

    const second = panel('fieldA')
    const r2 = await focusTo(second, { id: 'clear4' }, withFacts(part, 'flow-b'))
    expect(second.state.focus).toBe('clear4')
    expect(r2.presses).toBe(11)
    expect(second.state.keys[0]).toBe('Left')
    expect(sources(r2)).toEqual(['hint']) // seen once, by another flow
    expect(r2.route.every((e) => e.to)).toBe(true) // every press ended in a settled read

    const third = panel('fieldA')
    const r3 = await focusTo(third, { id: 'clear4' }, withFacts(part, 'flow-c'))
    expect(r3.presses).toBe(11)
    expect(sources(r3)).toEqual(['observed']) // confirmed by two flows
    expect(focusRouteDetail(r3.presses, r3.route, r3.screen)).toBe('11 presses on screen "panel": observed 11')
  })

  it('a fact the device contradicts becomes unstable, is not used as observed and the walk still arrives', async () => {
    const part = new RouteFacts().partition('192.0.2.1', 'dev')
    const learn = panel('saveA')
    const learned = await focusTo(learn, { id: 'saveB' }, withFacts(part, 'flow-a'))
    const screenKey = learned.screen.key
    // Another flow recorded that Down from saveA reaches apply; the device actually goes to saveB.
    part.record('flow-x', screenKey, '#saveA', 'Down', '#apply')
    expect(part.lookup('flow-b', screenKey, '#saveA', 'Down')).toMatchObject({ to: '#apply', rank: 'unstable' })

    const d = panel('saveA')
    const r = await focusTo(d, { id: 'saveB' }, withFacts(part, 'flow-b'))
    expect(d.state.focus).toBe('saveB')
    expect(r.route[0]).toMatchObject({ from: '#saveA', key: 'Down', to: '#saveB' })
    expect(r.route[0].source).not.toBe('observed')
    expect(r.route[0].source).not.toBe('hint')
    expect(part.lookup('flow-b', screenKey, '#saveA', 'Down').rank).toBe('unstable') // never confirmed again
  })

  it('a wrong hint is checked by the settled read, re-planned from the real position and recorded', async () => {
    const part = new RouteFacts().partition('192.0.2.1', 'dev')
    const key = (await focusTo(panel('saveA'), { id: 'saveB' }, FAST)).screen.key
    part.record('flow-a', key, '#saveA', 'Down', '#saveC') // a wrong hint: the device goes to saveB
    const d = panel('saveA')
    const r = await focusTo(d, { id: 'saveC' }, withFacts(part, 'flow-b'))
    expect(d.state.focus).toBe('saveC')
    expect(r.route[0]).toMatchObject({ from: '#saveA', key: 'Down', to: '#saveB', source: 'hint' })
    expect(r.route.length).toBeGreaterThan(1)
    expect(part.lookup('flow-b', key, '#saveA', 'Down')).toMatchObject({ to: '#saveB', rank: 'unstable' })
  })

  it('with a single focus step a walk is the same as with an empty store', async () => {
    for (const [start, target] of [
      ['saveA', 'clear4'],
      ['fieldA', 'clear4'],
      ['clear3', 'fieldB'],
    ]) {
      const alone = panel(start)
      const ra = await focusTo(alone, { id: target }, FAST)
      const stored = panel(start)
      const rb = await focusTo(stored, { id: target }, withFacts(new RouteFacts().partition('h', 'a'), 'only'))
      expect(stored.state.keys).toEqual(alone.state.keys)
      expect(rb.route.map((e) => e.source)).toEqual(ra.route.map((e) => e.source))
    }
  })

  it('later focus steps of one flow reuse what its own presses learned (deliberate)', async () => {
    const steps = [{ id: 'clear4' }, { id: 'fieldA' }, { id: 'clear4' }]
    const walk = async (opts) => {
      const d = panel('fieldA')
      let total = 0
      for (const selector of steps) total += (await focusTo(d, selector, opts)).presses
      return total
    }
    expect(await walk(FAST)).toBe(30)
    expect(await walk(withFacts(new RouteFacts().partition('192.0.2.1', 'dev'), 'one-flow'))).toBe(29)
  })

  describe('stored drain counts', () => {
    const tall = (start) => makePanelDevice({ spec: FLAT, routes: PANEL_ROUTES, start, items: { toggle: 6 } })
    const learnDrain = async (part) => {
      const learn = tall('saveB')
      const r = await focusTo(learn, { id: 'apply' }, withFacts(part, 'f1')) // saveB -> toggle (drain 5) -> saveC -> apply
      return r.screen.key
    }
    const attempt = async (part, unitId, maxPresses) => {
      const d = tall('toggle')
      d.state.item = 5 // the list cursor is already on the last item
      const opts = part ? { ...withFacts(part, unitId), maxPresses } : { ...FAST, maxPresses }
      try {
        return { ok: true, presses: (await focusTo(d, { id: 'saveC' }, opts)).presses }
      } catch (e) {
        return { ok: false, code: e.code }
      }
    }

    it('a stored drain count never makes a tight walk fail that passes without the store', async () => {
      const part = new RouteFacts().partition('192.0.2.1', 'dev')
      const key = await learnDrain(part)
      expect(part.snapshot().find((f) => f.id === `${key}|#toggle|Down`)?.drainMax).toBeGreaterThanOrEqual(5)
      const bare = await attempt(null, null, 4)
      expect(bare.ok).toBe(true)
      expect(await attempt(part, 'f1', 4)).toEqual(bare) // same unit
      expect(await attempt(part, 'f2', 4)).toEqual(bare) // another flow, hint
      expect(await attempt(part, 'f3', 4)).toEqual(bare) // confirmed, observed
    })

    it('has the same pass or fail as no store at every tight budget', async () => {
      for (const budget of [1, 2, 3, 4, 6]) {
        const part = new RouteFacts().partition('192.0.2.1', 'dev')
        await learnDrain(part)
        await attempt(part, 'f2', 30)
        const bare = await attempt(null, null, budget)
        expect((await attempt(part, 'f3', budget)).ok).toBe(bare.ok)
      }
    })
  })

  it('a left-and-undone screen exit is a fact: the next flow skips it', async () => {
    const part = new RouteFacts().partition('192.0.2.1', 'dev')
    const first = makeExitDevice()
    await focusTo(first, { id: 't' }, withFacts(part, 'flow-a'))
    expect(first.state.keys).toEqual(['Right', 'Left', 'Down', 'Right'])
    const second = makeExitDevice()
    const r = await focusTo(second, { id: 't' }, withFacts(part, 'flow-b'))
    expect(second.state.keys).toEqual(['Down', 'Right'])
    expect(r.route.map((e) => e.source)).toEqual(['hint', 'hint'])
  })

  it('facts do not cross hosts or apps', async () => {
    const facts = new RouteFacts()
    const a = facts.partition('192.0.2.1', 'dev')
    const r1 = await focusTo(panel('fieldA'), { id: 'clear4' }, withFacts(a, 'flow-a'))
    const otherHost = facts.partition('192.0.2.2', 'dev')
    const otherApp = facts.partition('192.0.2.1', 'demo-app')
    for (const part of [otherHost, otherApp]) {
      expect(part.size).toBe(0)
      const d = panel('fieldA')
      const r = await focusTo(d, { id: 'clear4' }, withFacts(part, 'flow-b'))
      expect(r.presses).toBe(r1.presses) // learned nothing from the first partition
      expect(sources(r)).toEqual(['geometry'])
    }
    expect(a.size).toBeGreaterThan(0)
    expect(facts.partition('192.0.2.1', 'dev')).toBe(a)
  })
})
