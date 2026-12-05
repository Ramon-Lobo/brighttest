import { describe, it, expect } from 'vitest'
import { focusTo } from '../lib/e2e/navigate.js'
import { parseTree } from '../lib/e2e/sgnodes.js'
import { indexTree } from '../lib/e2e/focus-graph.js'
import { recognize, validateMap, labelPath } from '../lib/e2e/screen-maps.js'
import { RouteFacts } from '../lib/e2e/route-facts.js'
import { buildJunit } from '../lib/e2e/junit.js'

// A fake device driven by a table of screens. Each screen lists its nodes (id, x, y, subtype, size) and what a key
// does from a node: a node id, null (no move) or { screen, focus }. Unlisted Down/Up keys step through the nodes in
// order; unlisted other keys do not move. Trees are served as sgnodes XML, so the real parser and settle loop run.
const FAST = { settle: { intervalMs: 0, stableReads: 2, timeoutMs: 200 } }

function makeDevice(screens, start) {
  const state = { screen: start.screen, focus: start.focus, presses: [] }
  const cur = () => screens[state.screen]
  const xml = () => {
    const s = cur()
    const kids = s.nodes
      .map((n) => {
        const f = n.id === state.focus ? ' focused="true"' : ''
        const items = (n.children || [])
          .map((c) => `<Label name="${c.id}" bounds="{${n.x ?? 100}, ${c.y}, 200, 40}" />`)
          .join('')
        return `<${n.subtype || 'Button'} name="${n.id}" bounds="{${n.x ?? 100}, ${n.y}, ${n.w ?? 200}, ${n.h ?? 60}}"${f}>${items}</${n.subtype || 'Button'}>`
      })
      .join('')
    const group = s.group
      ? `<Group name="${s.group}" bounds="{0, 0, 1920, 1080}"${s.nodes.some((n) => n.id === state.focus) ? ' focused="true"' : ''}>${kids}</Group>`
      : kids
    return (
      `<sgnodes><All_Nodes node-count="9"><Default name="" />` +
      `<NavScene name="root" bounds="{0, 0, 1920, 1080}">${group}</NavScene></All_Nodes><status>OK</status></sgnodes>`
    )
  }
  return {
    state,
    async keypress(key) {
      state.presses.push(key)
      const s = cur()
      const rule = s.moves && Object.prototype.hasOwnProperty.call(s.moves, `${state.focus}|${key}`)
      if (rule) {
        const to = s.moves[`${state.focus}|${key}`]
        if (to && typeof to === 'object') {
          state.screen = to.screen
          state.focus = to.focus
        } else if (to) state.focus = to
        return 200
      }
      const i = s.nodes.findIndex((n) => n.id === state.focus)
      if (key === 'Down' && i < s.nodes.length - 1) state.focus = s.nodes[i + 1].id
      if (key === 'Up' && i > 0) state.focus = s.nodes[i - 1].id
      return 200
    },
    async ecpGet() {
      return { status: 200, text: xml() }
    },
  }
}

const col = (...ids) => ids.map((id, i) => ({ id, y: 100 + i * 100 }))
const entry = (map) => ({
  name: map.name,
  file: `/project/flows/screens/${map.name}.screen.json`,
  label: `flows/screens/${map.name}.screen.json`,
  map: { schema: 'brighttest-screen/v1', edges: [], ...map },
})
const settings = (extra = {}) => entry({ name: 'settings-menu', match: { present: ['a', 'b', 'c', 'd'] }, ...extra })
const sources = (r) => r.route.map((e) => e.source)

describe('map files used here are valid', () => {
  it('validates the fixture shape', () => {
    const doc = {
      schema: 'brighttest-screen/v1',
      name: 'settings-menu',
      match: { present: ['a'] },
      edges: [{ from: 'a', key: 'Down', to: 'b' }],
    }
    expect(validateMap(doc, { fileBase: 'settings-menu' }).ok).toBe(true)
  })
})

describe('recognition', () => {
  const read = async (screen, focus) => {
    const d = makeDevice({ s: screen }, { screen: 's', focus })
    return indexTree(parseTree((await d.ecpGet()).text).roots)
  }
  const screen = { group: 'panel', nodes: col('a', 'b', 'c', 'd') }

  it('matches when every present ref is visible and no absent ref is', async () => {
    const index = await read(screen, 'a')
    const m1 = entry({ name: 'one', match: { present: ['a', 'b'] } })
    const m2 = entry({ name: 'two', match: { present: ['a'], absent: ['d'] } })
    const m3 = entry({ name: 'three', match: { present: ['a', 'zzz'] } })
    const r = recognize([m3, m2, m1], index)
    expect(r.entry.name).toBe('one')
    expect(r.others).toEqual([])
    expect(recognize([m3, m2], index).entry).toBeNull()
  })

  it('honours focusWithin on the focus chain', async () => {
    const index = await read(screen, 'a')
    const inside = entry({ name: 'inside', match: { present: ['a'], focusWithin: 'panel' } })
    const outside = entry({ name: 'outside', match: { present: ['a'], focusWithin: 'b' } })
    expect(recognize([outside], index).entry).toBeNull()
    expect(recognize([outside, inside], index).entry.name).toBe('inside')
  })

  it('takes the first match in list order and names the others', async () => {
    const index = await read(screen, 'a')
    const x = entry({ name: 'x', match: { present: ['a'] } })
    const y = entry({ name: 'y', match: { present: ['b'] } })
    const first = recognize([y, x], index)
    expect(first.entry.name).toBe('y')
    expect(first.others.map((e) => e.name)).toEqual(['x'])
    expect(recognize([x, y], index).entry.name).toBe('x')
  })

  it('resolves an alias with an index and text', async () => {
    const withText = {
      nodes: [
        { id: 'k', y: 100 },
        { id: 'k', y: 200 },
        { id: 'z', y: 300 },
      ],
    }
    const index = await read(withText, 'z')
    const e = entry({ name: 'dup', nodes: { second: { id: 'k', index: 1 } }, match: { present: ['second', 'z'] } })
    expect(recognize([e], index).entry.name).toBe('dup')
  })

  it('an ambiguous id ref fails and points at nodes aliases', async () => {
    const dup = {
      nodes: [
        { id: 'k', y: 100 },
        { id: 'k', y: 200 },
      ],
    }
    const index = await read(dup, 'k')
    const e = entry({ name: 'dup', match: { present: ['k'] } })
    expect(() => recognize([e], index)).toThrow(/matches 2 visible nodes.*"nodes"/)
    try {
      recognize([e], index)
    } catch (err) {
      expect(err.code).toBe('FOCUS_FAILED')
      expect(err.message).toContain('/match/present/0')
    }
  })
})

describe('focusTo with maps', () => {
  const flat = () => ({ nodes: col('a', 'b', 'c', 'd') })

  it('a map-less run is unchanged (empty screens list)', async () => {
    const d = makeDevice({ s: flat() }, { screen: 's', focus: 'a' })
    const r = await focusTo(d, { id: 'd' }, { ...FAST, screens: [] })
    expect(r.presses).toBe(3)
    expect(new Set(sources(r))).toEqual(new Set(['geometry']))
  })

  it('uses a map edge above geometry and labels the screen with the map name', async () => {
    const screens = { s: { ...flat(), moves: { 'a|Down': 'd' } } }
    const d = makeDevice(screens, { screen: 's', focus: 'a' })
    const m = settings({ edges: [{ from: 'a', key: 'Down', to: 'd' }] })
    const r = await focusTo(d, { id: 'd' }, { ...FAST, screens: [m] })
    expect(r.presses).toBe(1)
    expect(sources(r)).toEqual(['map'])
    expect(r.screen.label).toBe('settings-menu')
  })

  it('accepts any node of a `to` list and re-plans from where focus landed', async () => {
    const screens = { s: { ...flat(), moves: { 'a|Down': 'c' } } }
    const d = makeDevice(screens, { screen: 's', focus: 'a' })
    const m = settings({ edges: [{ from: 'a', key: 'Down', to: ['b', 'c'] }] })
    const r = await focusTo(d, { id: 'd' }, { ...FAST, screens: [m] })
    expect(r.presses).toBe(2)
    expect(d.state.focus).toBe('d')
  })

  it('a conditional edge applies only when its `when` holds', async () => {
    const screens = { s: { ...flat(), moves: { 'a|Down': 'd' } } }
    const m = settings({
      edges: [
        { from: 'a', key: 'Down', to: 'b' },
        { from: 'a', key: 'Down', to: 'd', when: { present: ['c'] } },
      ],
    })
    const d = makeDevice(screens, { screen: 's', focus: 'a' })
    const r = await focusTo(d, { id: 'd' }, { ...FAST, screens: [m] })
    expect(sources(r)).toEqual(['map'])
    expect(r.presses).toBe(1)
  })

  it('a press that opens another mapped screen switches maps', async () => {
    const screens = {
      s1: { nodes: col('a', 'b', 't'), moves: { 'a|Down': { screen: 's2', focus: 'b' } } },
      s2: {
        nodes: [...col('a', 'b', 't'), { id: 'panel2', y: 800 }],
        moves: { 'b|Down': null, 'b|Right': 't' },
      },
    }
    const m1 = entry({
      name: 'first',
      match: { present: ['a'], absent: ['panel2'] },
      edges: [],
    })
    const m2 = entry({
      name: 'second',
      match: { present: ['panel2'] },
      edges: [
        { from: 'b', key: 'Right', to: 't' },
        { from: 'b', key: 'Down', to: null },
      ],
    })
    const d = makeDevice(screens, { screen: 's1', focus: 'a' })
    const r = await focusTo(d, { id: 't' }, { ...FAST, screens: [m1, m2] })
    expect(d.state.presses).toEqual(['Down', 'Right'])
    expect(sources(r)).toEqual(['geometry', 'map'])
    expect(r.screen.label).toBe('first')
  })

  it('a complete map never presses keys it does not list', async () => {
    const screens = { s: flat() }
    const m = settings({ complete: true, edges: [{ from: 'a', key: 'Down', to: 'b' }] })
    const d = makeDevice(screens, { screen: 's', focus: 'a' })
    await expect(focusTo(d, { id: 'd' }, { ...FAST, screens: [m] })).rejects.toThrow(
      /no route to {id: "d"} from #a on screen "settings-menu": its map is complete/,
    )
    expect(d.state.presses).toEqual([])
  })

  it('names the recognised and other matching maps on failure', async () => {
    const d = makeDevice({ s: flat() }, { screen: 's', focus: 'a' })
    const m1 = settings({ edges: [] })
    const m2 = entry({ name: 'other-menu', match: { present: ['a'] } })
    await expect(focusTo(d, { id: 'd' }, { ...FAST, maxPresses: 1, screens: [m1, m2] })).rejects.toThrow(
      /gave up after 1 presses.*\[screen map "settings-menu"; also matched: other-menu\]/,
    )
  })

  it('an ambiguous ref in a map edge fails the step', async () => {
    const dup = {
      nodes: [
        { id: 'k', y: 100 },
        { id: 'k', y: 200 },
        { id: 'z', y: 300 },
      ],
    }
    const d = makeDevice({ s: dup }, { screen: 's', focus: 'k' })
    const m = entry({ name: 'dup', match: { present: ['z'] }, edges: [{ from: 'k', key: 'Down', to: 'z' }] })
    await expect(focusTo(d, { id: 'z' }, { ...FAST, screens: [m] })).rejects.toThrow(/matches 2 visible nodes/)
  })
})

describe('drift', () => {
  const drift = async (screens, start, map, target = 'd', opts = {}) => {
    const d = makeDevice(screens, start)
    const err = await focusTo(d, { id: target }, { ...FAST, screens: [].concat(map), ...opts }).catch((e) => e)
    return { err, d }
  }
  const lines = (e) => e.message.split('\n')

  it('a different node than the map says', async () => {
    const screens = { s: { nodes: col('a', 'b', 'c', 'd'), moves: { 'a|Down': 'c' } } }
    const m = settings({
      edges: [
        { from: 'c', key: 'Down', to: 'd' },
        { from: 'a', key: 'Down', to: 'b' },
      ],
    })
    const { err } = await drift(screens, { screen: 's', focus: 'a' }, m)
    expect(err.code).toBe('ROUTE_DRIFT')
    expect(err.retryable).toBe(false)
    expect(lines(err)).toEqual([
      'ROUTE_DRIFT: focus: screen map drift in flows/screens/settings-menu.screen.json /edges/1 (screen "settings-menu"):',
      '#a + Down should focus #b, but focus moved to #c (press 1 of the route to {id: "d"}).',
      'Update the entry, re-learn the screen (e2e screens learn --update), or remove it.',
    ])
    expect(err.message.startsWith('ROUTE_DRIFT: focus: screen map drift in ')).toBe(true)
    const xml = buildJunit([{ suite: 's', name: 'n', status: 'failed', code: err.code, message: err.message }])
    expect(xml).toContain('type="ROUTE_DRIFT"')
  })

  it('no move where the map has a node', async () => {
    const screens = { s: { nodes: col('a', 'b', 'c', 'd'), moves: { 'a|Down': null } } }
    const m = settings({ edges: [{ from: 'a', key: 'Down', to: 'b' }] })
    const { err } = await drift(screens, { screen: 's', focus: 'a' }, m)
    expect(err.code).toBe('ROUTE_DRIFT')
    expect(lines(err)[1]).toBe('#a + Down should focus #b, but focus did not move (press 1 of the route to {id: "d"}).')
  })

  it('a move where the map has null', async () => {
    const screens = { s: { nodes: col('a', 'b', 'c', 'd') } }
    const m = settings({ edges: [{ from: 'a', key: 'Down', to: null }] })
    const { err } = await drift(screens, { screen: 's', focus: 'a' }, m)
    expect(err.code).toBe('ROUTE_DRIFT')
    expect(err.message).toContain('/edges/0')
    expect(lines(err)[1]).toContain('#a + Down should not move focus, but focus moved to #b')
  })

  it('leaving the screen where the map has a node', async () => {
    const screens = {
      s: { nodes: col('a', 'b', 'c', 'd'), moves: { 'a|Down': { screen: 'other', focus: 'q' } } },
      other: { nodes: col('q') },
    }
    const m = settings({ edges: [{ from: 'a', key: 'Down', to: 'b' }] })
    const { err } = await drift(screens, { screen: 's', focus: 'a' }, m)
    expect(err.code).toBe('ROUTE_DRIFT')
    expect(lines(err)[1]).toContain('should focus #b, but focus left the screen')
  })

  it('staying where the map has an exit', async () => {
    const wide = [
      { id: 'a', x: 100, y: 100 },
      { id: 'b', x: 100, y: 200 },
      { id: 'c', x: 100, y: 300 },
      { id: 'd', x: 900, y: 100 },
    ]
    const screens = { s: { nodes: wide, moves: { 'a|Right': null } } }
    const m = settings({ edges: [{ from: 'a', key: 'Right', to: { screen: 'side-nav' } }] })
    const { err } = await drift(screens, { screen: 's', focus: 'a' }, m)
    expect(err.code).toBe('ROUTE_DRIFT')
    expect(lines(err)[1]).toContain('#a + Right should leave the screen for "side-nav", but focus did not move')
  })

  it('opening another mapped screen than the exit names', async () => {
    const wide = [
      { id: 'a', x: 100, y: 100 },
      { id: 'b', x: 100, y: 200 },
      { id: 'c', x: 100, y: 300 },
      { id: 'd', x: 900, y: 100 },
    ]
    const screens = {
      s: { nodes: wide, moves: { 'a|Right': { screen: 'o', focus: 'q' } } },
      o: { nodes: col('q') },
    }
    const m = settings({ edges: [{ from: 'a', key: 'Right', to: { screen: 'side-nav' } }] })
    const o = entry({ name: 'other-menu', match: { present: ['q'] } })
    const { err } = await drift(screens, { screen: 's', focus: 'a' }, [m, o])
    expect(err.code).toBe('ROUTE_DRIFT')
    expect(lines(err)[1]).toContain('should open screen "side-nav", but opened screen "other-menu"')
  })

  it('an exit to a screen that is not mapped is accepted', async () => {
    const wide = [
      { id: 'a', x: 100, y: 100 },
      { id: 'b', x: 100, y: 200 },
      { id: 'c', x: 100, y: 300 },
      { id: 'd', x: 900, y: 100 },
    ]
    const screens = {
      s: { nodes: wide, moves: { 'a|Right': { screen: 'o', focus: 'q' } } },
      o: { nodes: col('q') },
    }
    const m = settings({ edges: [{ from: 'a', key: 'Right', to: { screen: 'side-nav' } }] })
    const { err } = await drift(screens, { screen: 's', focus: 'a' }, [m])
    expect(err.code).not.toBe('ROUTE_DRIFT')
  })

  const listNodes = [
    { id: 'lst', subtype: 'MarkupList', y: 100, h: 200 },
    { id: 'after', y: 500 },
  ]

  it('a drain beyond inner + 1', async () => {
    const screens = { s: { nodes: listNodes, moves: { 'lst|Down': null } } }
    const m = entry({
      name: 'lists',
      match: { present: ['lst', 'after'] },
      composites: { lst: { inner: { Down: 1 } } },
      edges: [{ from: 'lst', key: 'Down', to: 'after' }],
    })
    const { err } = await drift(screens, { screen: 's', focus: 'lst' }, m, 'after')
    expect(err.code).toBe('ROUTE_DRIFT')
    expect(err.message).toContain('/composites/lst')
    expect(lines(err)[1]).toContain(
      '#lst + Down should leave #lst within 2 presses (inner 1), but focus was still on it after 2',
    )
  })

  it('a drain within the map is not drift', async () => {
    const screens = {
      s: { nodes: listNodes, moves: { 'lst|Down': 'lst' } },
    }
    let n = 0
    const d = makeDevice(screens, { screen: 's', focus: 'lst' })
    const press = d.keypress
    d.keypress = async (k) => {
      n++
      if (n === 2) screens.s.moves['lst|Down'] = 'after'
      return press(k)
    }
    const m = entry({
      name: 'lists',
      match: { present: ['lst', 'after'] },
      composites: { lst: { inner: { Down: 1 } } },
      edges: [{ from: 'lst', key: 'Down', to: 'after' }],
    })
    const r = await focusTo(d, { id: 'after' }, { ...FAST, screens: [m] })
    expect(r.presses).toBe(2)
  })

  it('leaving a composite on a wrap key', async () => {
    const screens = { s: { nodes: listNodes, moves: { 'lst|Down': 'after' } } }
    const m = entry({
      name: 'lists',
      match: { present: ['lst', 'after'] },
      composites: { lst: { inner: { Down: 1 }, wrap: ['Down'] } },
      edges: [],
    })
    const { err } = await drift(screens, { screen: 's', focus: 'lst' }, m, 'after')
    expect(err.code).toBe('ROUTE_DRIFT')
    expect(err.message).toContain('/composites/lst')
    expect(lines(err)[1]).toContain('wraps on Down')
  })

  it('a run that matches its map raises nothing', async () => {
    const screens = { s: { nodes: col('a', 'b', 'c', 'd') } }
    const m = settings({
      edges: [
        { from: 'a', key: 'Down', to: 'b' },
        { from: 'b', key: 'Down', to: 'c' },
        { from: 'c', key: 'Down', to: 'd' },
        { from: 'd', key: 'Down', to: null },
      ],
    })
    const d = makeDevice(screens, { screen: 's', focus: 'a' })
    const r = await focusTo(d, { id: 'd' }, { ...FAST, screens: [m] })
    expect(r.presses).toBe(3)
    expect(sources(r)).toEqual(['map', 'map', 'map'])
  })

  it('names an alias, not an id, when the map uses one', async () => {
    const screens = { s: { nodes: col('a', 'b', 'c', 'd'), moves: { 'a|Down': 'c' } } }
    const m = settings({
      nodes: { second: { id: 'b' } },
      edges: [{ from: 'a', key: 'Down', to: 'second' }],
    })
    const { err } = await drift(screens, { screen: 's', focus: 'a' }, m)
    expect(lines(err)[1]).toContain('should focus second, but focus moved to #c')
  })
})

// A device that shows a press only after `reads` more tree reads, like a slow settle.
function lagged(d, reads) {
  const press = d.keypress
  let held = null
  d.keypress = async (k) => {
    const before = { screen: d.state.screen, focus: d.state.focus }
    const r = await press(k)
    const after = { screen: d.state.screen, focus: d.state.focus }
    if (after.screen !== before.screen || after.focus !== before.focus) {
      Object.assign(d.state, before)
      held = { after, left: reads }
    }
    return r
  }
  const get = d.ecpGet
  d.ecpGet = async () => {
    if (held && held.left-- <= 0) {
      Object.assign(d.state, held.after)
      held = null
    }
    return get()
  }
  return d
}

describe('map review fixes', () => {
  const side = [
    { id: 'a', x: 600, y: 100 },
    { id: 'b', x: 600, y: 200 },
    { id: 'c', x: 600, y: 300 },
  ]

  it('an exit onto an overlay that leaves the old map visible is not drift', async () => {
    const screens = {
      s: {
        nodes: [...side, { id: 'nav1', x: 0, y: 100, w: 200 }],
        moves: { 'a|Left': { screen: 'o', focus: 'nav1' } },
      },
      o: { nodes: [...side, { id: 'navOpen', x: 0, y: 0, w: 300, h: 900 }, { id: 'nav1', x: 0, y: 100, w: 200 }] },
    }
    const m = entry({
      name: 'settings-menu',
      match: { present: ['a', 'b', 'c'] },
      edges: [{ from: 'a', key: 'Left', to: { screen: 'side-nav' } }],
    })
    const nav = entry({ name: 'side-nav', match: { present: ['navOpen'] } })
    for (const list of [
      [m, nav],
      [nav, m],
    ]) {
      const d = makeDevice(screens, { screen: 's', focus: 'a' })
      const r = await focusTo(d, { id: 'nav1' }, { ...FAST, screens: list })
      expect(d.state.focus).toBe('nav1')
      expect(r.route[r.route.length - 1]).toMatchObject({ from: '#a', key: 'Left', to: '#nav1' })
    }
  })

  describe('exit edges while the old map still matches', () => {
    const nav1 = { id: 'nav1', x: 0, y: 100, w: 200 }
    const exitMap = (to) =>
      entry({
        name: 'settings-menu',
        match: { present: ['a', 'b', 'c'] },
        edges: [{ from: 'a', key: 'Left', to }],
      })
    const sideNav = entry({ name: 'side-nav', match: { present: ['navOpen'] } })
    const run = async (screens, maps) => {
      const d = makeDevice(screens, { screen: 's', focus: 'a' })
      return focusTo(d, { id: 'nav1' }, { ...FAST, screens: maps }).catch((e) => e)
    }
    // Focus moves to nav1 on the same screen: nothing opened.
    const same = { s: { nodes: [...side, nav1], moves: { 'a|Left': 'nav1' } } }
    // A detail panel shows (the screen key changes) but it is not the named screen.
    const panel = {
      s: { nodes: [...side, nav1], moves: { 'a|Left': { screen: 'o', focus: 'nav1' } } },
      o: { nodes: [...side, nav1, { id: 'detail', x: 1000, y: 100 }] },
    }

    it('a named exit that only moves focus on the same screen is drift', async () => {
      const err = await run(same, [exitMap({ screen: 'side-nav' }), sideNav])
      expect(err.code).toBe('ROUTE_DRIFT')
      expect(err.message).toContain('#a + Left should leave the screen for "side-nav", but focus moved to #nav1')
    })

    it('an exit with no name that only moves focus on the same screen is drift', async () => {
      const err = await run(same, [exitMap({ screen: null })])
      expect(err.code).toBe('ROUTE_DRIFT')
    })

    it('an exit with no name is accepted when the screen key changed', async () => {
      const err = await run(panel, [exitMap({ screen: null })])
      expect(err.code).toBeUndefined()
      expect(err.route[err.route.length - 1]).toMatchObject({ from: '#a', key: 'Left', to: '#nav1' })
    })

    it('a named exit whose map the flow does not carry is accepted when the screen key changed', async () => {
      const err = await run(panel, [exitMap({ screen: 'side-nav' })])
      expect(err.code).toBeUndefined()
      expect(err.route[err.route.length - 1]).toMatchObject({ from: '#a', key: 'Left', to: '#nav1' })
    })

    it('a named exit whose map the flow does not carry is drift when nothing changed', async () => {
      const err = await run(same, [exitMap({ screen: 'side-nav' })])
      expect(err.code).toBe('ROUTE_DRIFT')
    })

    it('a panel that is not the named screen is drift while the old map still matches', async () => {
      const err = await run(panel, [exitMap({ screen: 'side-nav' }), sideNav])
      expect(err.code).toBe('ROUTE_DRIFT')
    })
  })

  it('a slow settle read is not drift, with or without maps', async () => {
    const screens = { s: { nodes: col('a', 'b', 'c', 'd') } }
    const m = settings({
      edges: [
        { from: 'a', key: 'Down', to: 'b' },
        { from: 'b', key: 'Down', to: 'c' },
        { from: 'c', key: 'Down', to: 'd' },
      ],
    })
    for (const list of [[], [m]]) {
      const d = lagged(makeDevice(screens, { screen: 's', focus: 'a' }), 2)
      const r = await focusTo(d, { id: 'd' }, { ...FAST, screens: list })
      expect(d.state.focus).toBe('d')
      if (list.length) expect(r.presses).toBe(3)
    }
  })

  it('a real drift still raises after the confirming read', async () => {
    const screens = { s: { nodes: col('a', 'b', 'c', 'd'), moves: { 'a|Down': 'c' } } }
    const m = settings({ edges: [{ from: 'a', key: 'Down', to: 'b' }] })
    const d = lagged(makeDevice(screens, { screen: 's', focus: 'a' }), 2)
    const err = await focusTo(d, { id: 'd' }, { ...FAST, screens: [m] }).catch((e) => e)
    expect(err.code).toBe('ROUTE_DRIFT')
  })

  it('an unconditional edge applies when the `when` of another does not hold', async () => {
    const screens = { s: { nodes: col('a', 'b', 'c', 'd') } }
    const m = settings({
      edges: [
        { from: 'a', key: 'Down', to: 'b' },
        { from: 'a', key: 'Down', to: 'd', when: { present: ['zzz'] } },
        { from: 'a', key: 'Up', to: null, when: { absent: ['b'] } },
      ],
    })
    const d = makeDevice(screens, { screen: 's', focus: 'a' })
    const r = await focusTo(d, { id: 'b' }, { ...FAST, screens: [m] })
    expect(r.presses).toBe(1)
    expect(sources(r)).toEqual(['map'])
  })

  it('a node only the map names is a candidate for its edges', async () => {
    const nodes = [...col('a', 'b', 'c', 'd'), { id: 'g', subtype: 'Group', x: 900, y: 100 }]
    const screens = { s: { nodes, moves: { 'a|Down': 'g', 'g|Down': 'd' } } }
    const m = settings({
      edges: [
        { from: 'a', key: 'Down', to: 'g' },
        { from: 'g', key: 'Down', to: 'd' },
      ],
    })
    const d = makeDevice(screens, { screen: 's', focus: 'a' })
    const r = await focusTo(d, { id: 'd' }, { ...FAST, screens: [m] })
    expect(sources(r)).toEqual(['map', 'map'])
    expect(d.state.focus).toBe('d')
  })

  const listNodes = [
    { id: 'lst', subtype: 'MarkupList', y: 100, h: 200, children: [{ id: 'item1', y: 100 }] },
    { id: 'after', y: 500 },
  ]
  const lists = (edges) =>
    entry({
      name: 'lists',
      match: { present: ['lst', 'after'] },
      composites: { lst: { inner: { Down: 1 } } },
      edges,
    })

  it('a composite from the map sets the drain length of its edge', async () => {
    const m = lists([{ from: 'lst', key: 'Down', to: 'after' }])
    const start = () =>
      makeDevice({ s: { nodes: listNodes, moves: { 'lst|Down': 'lst' } } }, { screen: 's', focus: 'lst' })
    const short = await focusTo(start(), { id: 'after' }, { ...FAST, screens: [m], maxPresses: 1 }).catch((e) => e)
    expect(short.message).toContain('needs 2 press(es)')
    const d = start()
    let n = 0
    const press = d.keypress
    d.keypress = async (k) => {
      n++
      await press(k)
      if (n === 2) d.state.focus = 'after'
      return 200
    }
    const r = await focusTo(d, { id: 'after' }, { ...FAST, screens: [m] })
    expect(r.presses).toBe(2)
    expect(r.route.map((e) => e.drain)).toEqual([true, true])
  })

  it('a ref to an item inside a list stands for the list', async () => {
    const screens = { s: { nodes: listNodes, moves: { 'lst|Down': 'after' } } }
    const m = lists([{ from: 'item1', key: 'Down', to: 'after' }])
    const d = makeDevice(screens, { screen: 's', focus: 'lst' })
    const r = await focusTo(d, { id: 'after' }, { ...FAST, screens: [m] })
    expect(sources(r)).toEqual(['map'])
  })

  it('landing on another node of a `to` list than the plan used records its drain', async () => {
    const nodes = [...listNodes, { id: 'other', y: 700 }, { id: 'tail', y: 900 }]
    const screens = { s: { nodes, moves: { 'lst|Down': 'other' } } }
    const m = entry({
      name: 'lists',
      match: { present: ['lst', 'after'] },
      composites: { lst: { inner: { Down: 0 } } },
      edges: [{ from: 'lst', key: 'Down', to: ['after', 'other'] }],
    })
    const part = new RouteFacts().partition('192.0.2.1', 'dev')
    const d = makeDevice(screens, { screen: 's', focus: 'lst' })
    await focusTo(d, { id: 'tail' }, { ...FAST, screens: [m], facts: { partition: part, unitId: 'u' } })
    const f = part.snapshot().find((x) => x.id.endsWith('|Down') && x.to === '#other')
    expect(f).toBeTruthy()
    expect(f.drainMax).toBe(0)
  })

  it('a `to` list plans to the first listed node that is on screen', async () => {
    const screens = {
      s: { nodes: [...col('a', 'b', 'c', 'd'), { id: 'off', x: 3000, y: 100 }], moves: { 'a|Down': 'd' } },
    }
    const m = entry({
      name: 'full',
      match: { present: ['a'] },
      complete: true,
      edges: [{ from: 'a', key: 'Down', to: ['off', 'd'] }],
    })
    const d = makeDevice(screens, { screen: 's', focus: 'a' })
    const r = await focusTo(d, { id: 'd' }, { ...FAST, screens: [m] })
    expect(r.presses).toBe(1)
    expect(sources(r)).toEqual(['map'])
  })
})

describe('file labels print with forward slashes', () => {
  it('labelPath converts relative and Windows-style absolute labels', () => {
    expect(labelPath('flows\\screens\\a.screen.json')).toBe('flows/screens/a.screen.json')
    expect(labelPath('C:\\proj\\flows\\a.screen.json')).toBe('C:/proj/flows/a.screen.json')
    expect(labelPath('flows/screens/a.screen.json')).toBe('flows/screens/a.screen.json')
    expect(labelPath('/abs/outside/a.screen.json')).toBe('/abs/outside/a.screen.json')
  })

  const back = (map) => ({ ...entry(map), label: `flows\\screens\\${map.name}.screen.json` })

  it('in a drift message', async () => {
    const screens = { s: { nodes: col('a', 'b', 'c', 'd'), moves: { 'a|Down': 'c' } } }
    const m = back({
      name: 'settings-menu',
      match: { present: ['a', 'b', 'c', 'd'] },
      edges: [{ from: 'a', key: 'Down', to: 'b' }],
    })
    const err = await focusTo(
      makeDevice(screens, { screen: 's', focus: 'a' }),
      { id: 'd' },
      { ...FAST, screens: [m] },
    ).catch((e) => e)
    expect(err.code).toBe('ROUTE_DRIFT')
    expect(err.message).toContain('screen map drift in flows/screens/settings-menu.screen.json /edges/0')
    expect(err.message).not.toContain('\\')
  })

  it('in an ambiguous ref message', async () => {
    const dup = {
      nodes: [
        { id: 'k', y: 100 },
        { id: 'k', y: 200 },
      ],
    }
    const m = back({ name: 'dup', match: { present: ['k'] } })
    const index = indexTree(parseTree((await makeDevice({ s: dup }, { screen: 's', focus: 'k' }).ecpGet()).text).roots)
    const err = (() => {
      try {
        recognize([m], index)
      } catch (e) {
        return e
      }
    })()
    expect(err.message).toContain('in flows/screens/dup.screen.json /match/present/0')
  })
})
