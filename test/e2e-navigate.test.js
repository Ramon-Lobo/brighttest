import { describe, it, expect } from 'vitest'
import { focusTo, center, distance, sameNode, subtreeFocused } from '../lib/e2e/navigate.js'
import { parseTree, screenBounds, flatten } from '../lib/e2e/sgnodes.js'
import { parseFlow } from '../lib/e2e/flow.js'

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
    const d = makeStaticDevice({ subtype: 'Keyboard', still: 15 }) // cap is per axis (6 v + 6 h = 12), so 15 static presses can never get through (6 + 6 + one on each other key = 14)
    await expect(focusTo(d, { id: 'runSearch' }, FAST)).rejects.toMatchObject({
      code: 'FOCUS_FAILED',
      message: expect.stringMatching(/reached an edge/),
    })
    expect(d.state.presses).toBeLessThanOrEqual(14)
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
    expect(d.state.presses).toBeLessThanOrEqual(14) // 6 + 6 on the pointing keys, one each on the other two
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
  it('backs out of the fieldB dead end and reaches clear4 within 30 presses', async () => {
    const { d, p } = run()
    const r = await p
    expect(d.state.focus).toBe('clear4')
    expect(r.presses).toBeLessThanOrEqual(22)
    expect(d.state.presses).toBe(r.presses)
  })
  it('is deterministic: two runs press the same keys', async () => {
    const a = run(),
      b = run()
    await Promise.all([a.p, b.p])
    expect(a.d.state.keys).toEqual(b.d.state.keys)
  })
  it('explores each (node, key) once; only list items and retreats repeat', async () => {
    const { d, p } = run()
    await p
    const counts = {}
    for (const e of d.state.log) counts[e] = (counts[e] || 0) + 1
    const repeats = Object.entries(counts).filter(([, n]) => n > 1)
    expect(repeats).toEqual([['toggle:Down', 3]]) // the 3-item list: two item moves, then the exit
    expect(d.state.keys.length).toBeLessThanOrEqual(22)
  })
  it('retreats to an earlier node when the dead end is two hops deep', async () => {
    // a → x → y → z. z and y have no way onward; the only untried key (Down) is back on x, reachable from z by Up.
    const spec = {
      tag: 'Scene',
      id: 'root',
      bounds: [0, 0, 1920, 1080],
      children: [
        btn('a', [0, 0, 100, 50]),
        btn('x', [300, 0, 100, 50]),
        btn('y', [600, 0, 100, 50]),
        btn('z', [900, 0, 100, 50]),
        btn('goal', [900, 600, 100, 50]),
      ],
    }
    const routes = { Right: { a: 'x', x: 'y', y: 'z' }, Left: { z: 'y' }, Up: { z: 'x' }, Down: { x: 'goal' } }
    const d = makePanelDevice({ spec, routes, start: 'a' })
    const r = await focusTo(d, { id: 'goal' }, FAST)
    expect(d.state.focus).toBe('goal')
    // y is visited twice; the second time every key is tried (Down, Right, Left, Up), so the navigator replays y:Right to z (a retreat),
    // then z:Up reaches x, where the untried Down is.
    expect(d.state.log).toEqual([
      'a:Right',
      'x:Right',
      'y:Down', // the larger delta points Down, so it is tried first (blocked)
      'y:Right',
      'z:Down',
      'z:Left',
      'y:Left',
      'y:Up',
      'y:Right', // retreat: replays the recorded move to z
      'z:Right',
      'z:Up',
      'x:Down',
    ])
    expect(r.presses).toBe(12)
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
      message: expect.stringMatching(/reached an edge .*keys pressed: Down/),
    })
    expect(d.state.presses).toBeLessThan(30)
  })
  it('respects maxPresses with the existing message', async () => {
    const d = makePanelDevice({ spec: FLAT, routes: PANEL_ROUTES, start: 'saveA', items: { toggle: 3 } })
    await expect(focusTo(d, { id: 'clear4' }, { ...FAST, maxPresses: 5 })).rejects.toThrow(
      /gave up after 5 presses.*keys pressed: Down, Right, Down, Right, Left; last dead end: Button#fieldB/,
    )
  })
})
