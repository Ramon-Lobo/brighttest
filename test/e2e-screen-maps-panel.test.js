import { describe, it, expect } from 'vitest'
import { focusTo } from '../lib/e2e/navigate.js'

// A flat panel whose routing table (not the node positions) decides where focus goes: Save/field rows, a 3-item
// toggle list, an Apply button and a row of Clear buttons. Buttons are 60 px tall and the panel sits inside the
// scene at an offset, so geometry alone cannot predict every move. Served as sgnodes XML so the real parser,
// settle loop and route planner run.
const FAST = { settle: { intervalMs: 0, stableReads: 2, timeoutMs: 200 } }
const ROUTES = {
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
// [x, y, width] inside the panel; every button is 60 px tall. The panel is offset by (100, 200) in the scene.
const BUTTONS = {
  saveA: [0, 0, 200],
  fieldA: [220, 0, 500],
  saveB: [0, 100, 200],
  fieldB: [220, 100, 500],
  saveC: [0, 380, 200],
  fieldC: [220, 380, 500],
  apply: [0, 480, 200],
  clear1: [0, 580, 150],
  clear2: [160, 580, 150],
  clear3: [320, 580, 150],
  clear4: [480, 580, 150],
}

function makePanel() {
  const state = { focus: 'saveA', item: 0, keys: [] }
  const button = (id) => {
    const [x, y, w] = BUTTONS[id]
    const f = state.focus === id ? ' focused="true"' : ''
    return `<Button name="${id}" bounds="{${x + 100}, ${y + 200}, ${w}, 60}"${f} />`
  }
  return {
    state,
    async keypress(key) {
      state.keys.push(key)
      if (state.focus === 'toggle') {
        if (key === 'Down' && state.item < 2) return (state.item++, 200)
        if (key === 'Up' && state.item > 0) return (state.item--, 200)
      }
      const to = ROUTES[key] && ROUTES[key][state.focus]
      if (to) {
        if (to === 'toggle') state.item = key === 'Down' ? 0 : 2
        state.focus = to
      }
      return 200
    },
    async ecpGet() {
      const f = state.focus === 'toggle' ? ' focused="true"' : ''
      const list = `<LabelList name="toggle" bounds="{100, 400, 400, 150}"${f} />`
      const body =
        ['saveA', 'fieldA', 'saveB', 'fieldB'].map(button).join('') +
        list +
        ['saveC', 'fieldC', 'apply', 'clear1', 'clear2', 'clear3', 'clear4'].map(button).join('')
      return {
        status: 200,
        text:
          `<sgnodes><All_Nodes node-count="9"><Default name="" />` +
          `<Scene name="root" bounds="{0, 0, 1920, 1080}"><Group name="stage" bounds="{0, 0, 1920, 1080}">${body}</Group></Scene>` +
          `</All_Nodes><status>OK</status></sgnodes>`,
      }
    },
  }
}

const move = (from, key, to) => ({ from, key, to })
const PARTIAL_EDGES = [
  move('saveA', 'Down', 'saveB'),
  move('saveA', 'Right', 'fieldA'),
  move('saveB', 'Up', 'saveA'),
  move('saveB', 'Down', 'toggle'),
  move('saveB', 'Right', 'fieldB'),
  move('toggle', 'Down', 'saveC'),
  move('toggle', 'Up', 'saveB'),
  move('saveC', 'Up', 'toggle'),
  move('saveC', 'Down', 'apply'),
  move('saveC', 'Right', 'fieldC'),
  move('apply', 'Up', 'saveC'),
  move('apply', 'Down', 'clear1'),
  move('clear1', 'Up', 'apply'),
  move('clear1', 'Right', 'clear2'),
  move('clear2', 'Left', 'clear1'),
  move('clear2', 'Right', 'clear3'),
  move('clear3', 'Left', 'clear2'),
  move('clear3', 'Right', 'clear4'),
  move('clear4', 'Left', 'clear3'),
]
const panelMap = (extra = {}) => ({
  name: 'panel',
  file: '/project/flows/screens/panel.screen.json',
  label: 'flows/screens/panel.screen.json',
  map: {
    schema: 'brighttest-screen/v1',
    name: 'panel',
    match: { present: ['saveA', 'toggle', 'clear1', 'apply'] },
    composites: { toggle: { inner: { Down: 2, Up: 2 } } },
    edges: PARTIAL_EDGES,
    ...extra,
  },
})
const tally = (r) => r.route.reduce((n, e) => ({ ...n, [e.source]: (n[e.source] || 0) + 1 }), {})

describe('screen map routing on a flat panel', () => {
  it('a partial map lets the geometry guess for an unlisted move win on presses', async () => {
    const d = makePanel()
    const r = await focusTo(d, { id: 'clear4' }, { ...FAST, screens: [panelMap()] })
    // fieldC has no listed Down edge, so the geometry guess for it competes with the map. The route detours
    // through fieldC: the guessed Down does not move focus and a reverse edge brings it back (13 presses against
    // 10 for the all-map route). Listing that Down as blocked, or marking the map complete, removes the detour.
    expect(r.presses).toBe(13)
    expect(tally(r)).toEqual({ map: 11, geometry: 1, reverse: 1 })
    expect(d.state.keys.join(',')).toBe('Down,Down,Down,Down,Down,Right,Down,Left,Down,Down,Right,Right,Right')
    expect(d.state.focus).toBe('clear4')
  })

  it('a partial map plus a blocked move from that node routes by the map alone', async () => {
    const d = makePanel()
    const blocked = panelMap({ edges: [...PARTIAL_EDGES, move('fieldC', 'Down', null)] })
    const r = await focusTo(d, { id: 'clear4' }, { ...FAST, screens: [blocked] })
    expect(r.presses).toBe(10)
    expect(tally(r)).toEqual({ map: 10 })
    expect(d.state.focus).toBe('clear4')
  })

  it('a complete map never bets on geometry', async () => {
    const d = makePanel()
    const r = await focusTo(d, { id: 'clear4' }, { ...FAST, screens: [panelMap({ complete: true })] })
    expect(r.presses).toBe(10)
    expect(tally(r)).toEqual({ map: 10 })
    expect(d.state.focus).toBe('clear4')
  })
})
