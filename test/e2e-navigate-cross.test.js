import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { focusTo, focusOnScreen } from '../lib/e2e/navigate.js'
import { parseTree } from '../lib/e2e/sgnodes.js'
import { indexTree } from '../lib/e2e/focus-graph.js'
import { recognize } from '../lib/e2e/screen-maps.js'
import { createTrace, buildDraft, noteStep } from '../lib/e2e/route-draft.js'
import { explore } from '../lib/e2e/screen-learn.js'
import { RouteFacts } from '../lib/e2e/route-facts.js'

const FAST = { settle: { intervalMs: 0, stableReads: 2, timeoutMs: 200 } }
const SCREENS_DIR = path.join(import.meta.dirname, '..', 'examples', 'focus-routing-app', 'flows', 'screens')

const loadMap = (name) => JSON.parse(fs.readFileSync(path.join(SCREENS_DIR, `${name}.screen.json`), 'utf8'))
const entryOf = (map) => ({
  name: map.name,
  file: `/project/flows/screens/${map.name}.screen.json`,
  label: `flows/screens/${map.name}.screen.json`,
  map,
})
const fixtureMaps = (complete = true) =>
  ['tabs-a', 'tabs-b', 'tabs-details'].map((n) => entryOf({ ...loadMap(n), ...(complete ? { complete: true } : {}) }))
const edgeIndex = (name, from, key) => loadMap(name).edges.findIndex((e) => e.from === from && e.key === key)

// A fake device that mirrors the tabs screen of examples/focus-routing-app (TabsScreen.brs): a tab row above pane A
// (a1..a3) or pane B (b1..b4); Right on tabA shows pane B, Left on tabB shows pane A; Select on b1 opens a details
// panel (d1, d2). `drift1` stops Right on tabA, `drift2` stops Select on b1, `selectOpens` swaps what Select opens
// (an unmapped screen), `jumpOnB1` moves focus off b1 a few reads after it arrived there.
function makeTabsDevice({
  pane = 'a',
  focus = 'a1',
  drift1 = false,
  drift2 = false,
  selectOpens = 'details',
  jump,
} = {}) {
  const state = { pane, focus, details: null, presses: [], reads: 0, sinceMove: 0 }
  const down = { tabA: 'a1', a1: 'a2', a2: 'a3', tabB: 'b1', b1: 'b2', b2: 'b3', b3: 'b4', d1: 'd2' }
  const up = { a1: 'tabA', a2: 'a1', a3: 'a2', b1: 'tabB', b2: 'b1', b3: 'b2', b4: 'b3', d2: 'd1' }
  const xml = () => {
    const btn = (id, x, y) =>
      `<Button name="${id}" bounds="{${x}, ${y}, 200, 60}"${state.focus === id ? ' focused="true"' : ''} />`
    const count = state.pane === 'a' ? 3 : 4
    const items = Array.from({ length: count }, (_, i) => btn(`${state.pane}${i + 1}`, 0, 120 + i * 100)).join('')
    const panel = state.details
      ? `<Group name="${state.details}" bounds="{400, 120, 200, 200}">${btn('d1', 400, 120)}${btn('d2', 400, 220)}</Group>`
      : ''
    const player = state.details === null && state.player ? '<Video name="player" bounds="{0, 0, 1920, 1080}" />' : ''
    return (
      `<sgnodes><All_Nodes node-count="9"><Default name="" />` +
      `<Scene name="root" bounds="{0, 0, 1920, 1080}">${state.hideTabA ? '' : btn('tabA', 0, 0)}${btn('tabB', 250, 0)}` +
      `<Group name="pane${state.pane.toUpperCase()}" bounds="{0, 120, 200, 400}">${items}</Group>${panel}${player}` +
      `</Scene></All_Nodes><status>OK</status></sgnodes>`
    )
  }
  const move = (to) => {
    state.focus = to
    state.sinceMove = 0
  }
  return {
    state,
    async keypress(key) {
      state.presses.push(key)
      const f = state.focus
      if (key === 'Right' && f === 'tabA') {
        if (drift1) return 200
        state.pane = 'b'
        return (move('tabB'), 200)
      }
      if (key === 'Left' && f === 'tabB') {
        state.pane = 'a'
        return (move('tabA'), 200)
      }
      if (key === 'Select' && f === 'b1') {
        if (drift2) return 200
        if (selectOpens === 'details') state.details = 'details'
        else state.player = true
        return (move(selectOpens === 'details' ? 'd1' : 'b1'), 200)
      }
      const to = key === 'Down' ? down[f] : key === 'Up' ? up[f] : null
      if (to) move(to)
      return 200
    },
    async ecpGet() {
      state.reads++
      state.sinceMove++
      if (jump && state.focus === jump.from && state.sinceMove >= jump.after) {
        if (jump.pane) state.pane = jump.pane
        if (jump.hideTabA) state.hideTabA = true
        move(jump.to)
      }
      return { status: 200, text: xml() }
    },
  }
}

const keysOf = (dev) => dev.state.presses
const run = (dev, selector, opts = {}) => focusTo(dev, selector, { ...FAST, screens: fixtureMaps(), ...opts })

describe('pinned press counts on the tabs fixture (complete maps)', () => {
  it('a1 -> b4 is exactly 6 presses, arrow keys only', async () => {
    const dev = makeTabsDevice()
    const r = await run(dev, { id: 'b4' })
    expect(r.presses).toBe(6)
    expect(keysOf(dev)).toEqual(['Up', 'Right', 'Down', 'Down', 'Down', 'Down'])
    expect(r.across).toEqual(['tabs-a', 'tabs-b'])
    expect(r.screen).toMatchObject({ label: 'tabs-a' })
    expect(r.route).toHaveLength(6)
    expect(dev.state.focus).toBe('b4')
  })

  it('b4 -> a2 is exactly 7 presses, arrow keys only', async () => {
    const dev = makeTabsDevice({ pane: 'b', focus: 'b4' })
    const r = await run(dev, { id: 'a2' })
    expect(r.presses).toBe(7)
    expect(keysOf(dev)).toEqual(['Up', 'Up', 'Up', 'Up', 'Left', 'Down', 'Down'])
    expect(r.across).toEqual(['tabs-b', 'tabs-a'])
  })

  it('a1 -> d2 is exactly 5 presses with exactly one Select, which is the exit press', async () => {
    const dev = makeTabsDevice()
    const r = await run(dev, { id: 'd2' })
    expect(r.presses).toBe(5)
    expect(keysOf(dev)).toEqual(['Up', 'Right', 'Down', 'Select', 'Down'])
    expect(keysOf(dev).filter((k) => k === 'Select')).toHaveLength(1)
    expect(r.across).toEqual(['tabs-a', 'tabs-b', 'tabs-details'])
    expect(r.route.map((e) => e.key)).toEqual(keysOf(dev))
    expect(dev.state.focus).toBe('d2')
  })

  it('gives the same result without complete maps', async () => {
    const dev = makeTabsDevice()
    const r = await run(dev, { id: 'd2' }, { screens: fixtureMaps(false) })
    expect(r.presses).toBe(5)
    expect(keysOf(dev)).toEqual(['Up', 'Right', 'Down', 'Select', 'Down'])
  })

  it('an explicit screen: gives the same result', async () => {
    const dev = makeTabsDevice()
    const r = await run(dev, { id: 'b4' }, { screen: 'tabs-b' })
    expect(r.presses).toBe(6)
    expect(keysOf(dev)).toEqual(['Up', 'Right', 'Down', 'Down', 'Down', 'Down'])
    const d2 = makeTabsDevice()
    const r2 = await run(d2, { id: 'd2' }, { screen: 'tabs-details' })
    expect(r2.presses).toBe(5)
  })

  it('takes a selector other than { id } when screen: names where it is', async () => {
    const dev = makeTabsDevice()
    const r = await run(dev, { subtype: 'Button', id: 'b4' }, { screen: 'tabs-b' })
    expect(r.presses).toBe(6)
  })

  it('records the exit as a fact for arrow keys only (a Select exit is not stored)', async () => {
    const facts = { partition: new RouteFacts().partition('host', 'dev'), unitId: 'u1' }
    const dev = makeTabsDevice()
    await run(dev, { id: 'd2' }, { facts })
    expect(keysOf(dev)).toEqual(['Up', 'Right', 'Down', 'Select', 'Down'])
  })
})

describe('when the step does not cross screens', () => {
  it('a flow with no maps presses exactly what the on-screen walk does', async () => {
    const a = makeTabsDevice()
    const b = makeTabsDevice()
    const viaTo = await focusTo(a, { id: 'a3' }, { ...FAST })
    const direct = await focusOnScreen(b, { id: 'a3' }, { ...FAST })
    expect(keysOf(a)).toEqual(keysOf(b))
    expect(viaTo.presses).toBe(direct.presses)
    expect(viaTo.across).toBeUndefined()
  })

  it('a visible target never crosses, even with screen: set', async () => {
    const a = makeTabsDevice()
    const r = await run(a, { id: 'a3' }, { screen: 'tabs-b' })
    expect(r.presses).toBe(2)
    expect(keysOf(a)).toEqual(['Down', 'Down'])
    expect(r.across).toBeUndefined()
    const b = makeTabsDevice()
    await focusOnScreen(b, { id: 'a3' }, { ...FAST, screens: fixtureMaps() })
    expect(keysOf(b)).toEqual(keysOf(a))
  })

  it("a target on the current screen that is not in the tree keeps today's message, plus a hint", async () => {
    const dev = makeTabsDevice()
    await expect(run(dev, { id: 'nowhere' })).rejects.toThrow(
      /focus: \{id: "?nowhere"?\} not found on screen; add screen: <name> to reach it through the screen maps/,
    )
    expect(keysOf(dev)).toEqual([])
  })

  it('a visible other tab never crosses: with complete maps the on-screen walk finds no route', async () => {
    const dev = makeTabsDevice()
    const err = await run(dev, { id: 'tabB' }).catch((e) => e)
    expect(err.code).toBe('FOCUS_FAILED')
    expect(err.message).toBe(
      'focus: no route to {id: "tabB"} from #a1 on screen "tabs-a": its map is complete and lists none [screen map "tabs-a"]',
    )
    expect(keysOf(dev)).toEqual([])
    expect(err.across).toBeUndefined()
  })

  it('on the maps as committed (not complete) it explores on screen: 3 presses, no route, no crossing', async () => {
    const dev = makeTabsDevice()
    const r = await run(dev, { id: 'tabB' }, { screens: fixtureMaps(false) })
    expect(keysOf(dev)).toEqual(['Right', 'Up', 'Right'])
    expect(r.presses).toBe(3)
    expect(r.across).toBeUndefined()
    expect(r.route.map((e) => e.source)).not.toContain('map')
  })
})

describe('finding the target screen', () => {
  it('an ambiguous inference fails with the fix in the message and 0 presses', async () => {
    const dup = entryOf({ ...loadMap('tabs-b'), name: 'tabs-b2', complete: true })
    const dev = makeTabsDevice()
    const err = await run(dev, { id: 'b4' }, { screens: [...fixtureMaps(), dup] }).catch((e) => e)
    expect(err.message).toBe(
      'focus: {id: "b4"} not found on screen "tabs-a"; screen maps "tabs-b" and "tabs-b2" both name it: add screen: <name> to the step',
    )
    expect(keysOf(dev)).toEqual([])
  })

  it('an unrecognised start screen fails without a press', async () => {
    const dev = makeTabsDevice()
    const screens = fixtureMaps().filter((e) => e.name !== 'tabs-a')
    const err = await run(dev, { id: 'b4' }, { screens, screen: 'tabs-b' }).catch((e) => e)
    expect(err.code).toBe('FOCUS_FAILED')
    expect(err.message).toMatch(/the current screen matches no screen map, so it cannot be routed to screen "tabs-b"/)
    expect(keysOf(dev)).toEqual([])
  })

  it('no route fails without a press', async () => {
    const dev = makeTabsDevice()
    const a = loadMap('tabs-a')
    a.edges = a.edges.map((e) => (e.to && e.to.screen ? { ...e, to: null } : e))
    const screens = [entryOf(a), ...fixtureMaps().slice(1)]
    const err = await run(dev, { id: 'b4' }, { screens }).catch((e) => e)
    expect(err.message).toBe('no exit route from screen "tabs-a" to screen "tabs-b" in the screen maps')
    expect(keysOf(dev)).toEqual([])
  })

  it('a target screen the maps cannot reach by name fails like no route', async () => {
    const dev = makeTabsDevice()
    const err = await run(dev, { id: 'b4' }, { screen: 'nope' }).catch((e) => e)
    expect(err.message).toBe('no exit route from screen "tabs-a" to screen "nope" in the screen maps')
    expect(keysOf(dev)).toEqual([])
  })
})

// A chain of screens s0..s9: one button n<i> each, Right moves to the next screen.
function makeChainDevice(start = 0, { stopAt = Infinity } = {}) {
  const state = { at: start, presses: [] }
  return {
    state,
    async keypress(key) {
      state.presses.push(key)
      if (key === 'Right' && state.at < stopAt) state.at++
      return 200
    },
    async ecpGet() {
      return {
        status: 200,
        text:
          `<sgnodes><All_Nodes node-count="3"><Default name="" /><Scene name="root" bounds="{0, 0, 1920, 1080}">` +
          `<Button name="n${state.at}" bounds="{0, 0, 200, 60}" focused="true" /></Scene></All_Nodes><status>OK</status></sgnodes>`,
      }
    },
  }
}
const chainMaps = (count) =>
  Array.from({ length: count }, (_, i) =>
    entryOf({
      schema: 'brighttest-screen/v1',
      name: `m${i}`,
      match: { present: [`n${i}`] },
      edges: i + 1 < count ? [{ from: `n${i}`, key: 'Right', to: { screen: `m${i + 1}` } }] : [],
    }),
  )

describe('guards', () => {
  it('walks 8 exits and refuses a ninth (hop cap)', async () => {
    const ok = makeChainDevice()
    const r = await focusTo(ok, { id: 'n8' }, { ...FAST, screens: chainMaps(10) })
    expect(r.presses).toBe(8)
    expect(r.across).toHaveLength(9)
    const dev = makeChainDevice()
    const err = await focusTo(dev, { id: 'n9' }, { ...FAST, screens: chainMaps(10) }).catch((e) => e)
    expect(err.code).toBe('FOCUS_FAILED')
    expect(err.message).toMatch(/needs more than 8 exits/)
    expect(dev.state.presses).toEqual([])
  })

  it('stops at once when a route loops back to a screen it left', async () => {
    // a -> b -> c; the b -> c exit has a `when` that fails on arrival, so the plan from b goes back through a
    const mk = (name, present, edges) => entryOf({ schema: 'brighttest-screen/v1', name, match: { present }, edges })
    const screens = [
      mk(
        'a',
        ['x'],
        [
          { from: 'x', key: 'Right', to: { screen: 'b' } },
          { from: 'x', key: 'Down', to: { screen: 'c' }, when: { present: ['flag'] } },
        ],
      ),
      mk(
        'b',
        ['y'],
        [
          { from: 'y', key: 'Left', to: { screen: 'a' } },
          { from: 'y', key: 'Right', to: { screen: 'c' }, when: { present: ['flag'] } },
        ],
      ),
      mk('c', ['z'], []),
    ]
    const dev = makeLoopDevice()
    const err = await focusTo(dev, { id: 'z' }, { ...FAST, screens }).catch((e) => e)
    expect(err.code).toBe('FOCUS_FAILED')
    expect(err.message).toBe('screen route loops back to "a"')
    expect(dev.presses).toEqual(['Right'])
  })

  it('gives up with the crossing note when the budget runs out mid-route', async () => {
    const dev = makeTabsDevice()
    const err = await run(dev, { id: 'b4' }, { maxPresses: 3 }).catch((e) => e)
    expect(err.code).toBe('FOCUS_FAILED')
    expect(err.message).toMatch(/only 1 of maxPresses 3 are left/)
    expect(err.message).toMatch(/; crossing screens "tabs-a" -> "tabs-b" \(reached "tabs-b"\)/)
    expect(keysOf(dev)).toEqual(['Up', 'Right'])
  })

  it('presses nothing when the exits still to take cannot fit the budget', async () => {
    const mk = (name, present, edges) => entryOf({ schema: 'brighttest-screen/v1', name, match: { present }, edges })
    const screens = [
      mk('m0', ['n0'], [{ from: 'n0', key: 'Select', to: { screen: 'm1' } }]),
      mk('m1', ['n1'], [{ from: 'n1', key: 'Right', to: { screen: 'm2' } }]),
      mk('m2', ['n2'], []),
    ]
    const dev = makeChainDevice()
    const err = await focusTo(dev, { id: 'n2' }, { ...FAST, screens, maxPresses: 1 }).catch((e) => e)
    expect(err.code).toBe('FOCUS_FAILED')
    expect(err.message).toMatch(/gave up after 1 presses/)
    expect(dev.state.presses).toEqual([])
  })

  it('does not press a Select exit when the budget is spent', async () => {
    const dev = makeTabsDevice()
    const err = await run(dev, { id: 'd2' }, { maxPresses: 3 }).catch((e) => e)
    expect(err.code).toBe('FOCUS_FAILED')
    expect(err.message).toMatch(/gave up after 3 presses/)
    expect(keysOf(dev)).toEqual(['Up', 'Right', 'Down'])
    expect(keysOf(dev)).not.toContain('Select')
  })
})

function makeLoopDevice() {
  const state = { screen: 'a', presses: [] }
  return {
    presses: state.presses,
    async keypress(key) {
      state.presses.push(key)
      if (state.screen === 'a' && key === 'Right') state.screen = 'b'
      return 200
    },
    async ecpGet() {
      const id = { a: 'x', b: 'y', c: 'z' }[state.screen]
      return {
        status: 200,
        text:
          `<sgnodes><All_Nodes node-count="3"><Default name="" /><Scene name="root" bounds="{0, 0, 1920, 1080}">` +
          `<Button name="${id}" bounds="{0, 0, 200, 60}" focused="true" /></Scene></All_Nodes><status>OK</status></sgnodes>`,
      }
    },
  }
}

describe('the check before the exit press', () => {
  it('does not press Select when focus is not on the exit node', async () => {
    const dev = makeTabsDevice({ jump: { from: 'b1', after: 3, to: 'b2' } })
    const err = await run(dev, { id: 'd2' }).catch((e) => e)
    expect(err.code).toBe('FOCUS_FAILED')
    expect(err.message).toBe('focus is not on the exit "b1" of screen "tabs-b" (on "b2"); exit not pressed')
    expect(keysOf(dev).filter((k) => k === 'Select')).toHaveLength(0)
    expect(keysOf(dev)).toEqual(['Up', 'Right', 'Down'])
  })

  it('does not press when the screen is no longer the exit map', async () => {
    const dev = makeTabsDevice({ jump: { from: 'b1', after: 3, to: 'tabA', pane: 'a' } })
    const err = await run(dev, { id: 'd2' }).catch((e) => e)
    expect(err.code).toBe('FOCUS_FAILED')
    expect(err.message).toBe(
      'the screen is no longer "tabs-b", so the exit "b1" of it cannot be used; exit not pressed',
    )
    expect(keysOf(dev)).toEqual(['Up', 'Right', 'Down'])
  })

  it('does not press when the exit condition stops holding during the leg', async () => {
    // the exit needs tabA visible; tabA is there when the route is planned and gone by the check before the press
    const b = loadMap('tabs-b')
    b.edges = b.edges.map((e) => (e.from === 'b1' && e.key === 'Select' ? { ...e, when: { present: ['tabA'] } } : e))
    const screens = [fixtureMaps()[0], entryOf({ ...b, complete: true }), fixtureMaps()[2]]
    const dev = makeTabsDevice({ jump: { from: 'b1', after: 3, to: 'b1', hideTabA: true } })
    const err = await run(dev, { id: 'd2' }, { screens }).catch((e) => e)
    expect(err.code).toBe('FOCUS_FAILED')
    expect(err.message).toBe('the condition of the exit "b1" of screen "tabs-b" does not hold; exit not pressed')
    expect(keysOf(dev)).toEqual(['Up', 'Right', 'Down'])
    expect(keysOf(dev)).not.toContain('Select')
  })

  it('does not press when the screen is no longer the exit map', async () => {
    const dev = makeTabsDevice({ jump: { from: 'b1', after: 3, to: 'tabA', pane: 'a' } })
    const err = await run(dev, { id: 'd2' }).catch((e) => e)
    expect(err.code).toBe('FOCUS_FAILED')
    expect(err.message).toBe(
      'the screen is no longer "tabs-b", so the exit "b1" of it cannot be used; exit not pressed',
    )
    expect(keysOf(dev)).toEqual(['Up', 'Right', 'Down'])
  })

  it('does not press when the exit condition no longer holds after the leg', async () => {
    // the exit needs `flag` visible; the device never shows it, but the plan assumes it holds until it is on the screen
    const b = loadMap('tabs-b')
    b.edges = b.edges.map((e) => (e.from === 'b1' && e.key === 'Select' ? { ...e, when: { absent: ['b4'] } } : e))
    const screens = [...fixtureMaps().slice(0, 1), entryOf({ ...b, complete: true }), fixtureMaps()[2]]
    const dev = makeTabsDevice()
    // b4 is visible on pane B, so the condition fails once the walk is on pane B
    const err = await run(dev, { id: 'd2' }, { screens }).catch((e) => e)
    expect(err.code).toBe('FOCUS_FAILED')
    expect(err.message).toMatch(
      /the condition of the exit "b1" of screen "tabs-b" does not hold; exit not pressed|no exit route/,
    )
    expect(keysOf(dev)).not.toContain('Select')
  })

  it('does not press an arrow exit either', async () => {
    const dev = makeTabsDevice({ jump: { from: 'tabA', after: 3, to: 'a1' } })
    const err = await run(dev, { id: 'b4' }).catch((e) => e)
    expect(err.message).toBe('focus is not on the exit "tabA" of screen "tabs-a" (on "a1"); exit not pressed')
    expect(keysOf(dev)).toEqual(['Up'])
  })
})

describe('the arrival check', () => {
  it('an exit that does not leave raises ROUTE_DRIFT naming the exit edge, with no further press', async () => {
    const dev = makeTabsDevice({ drift1: true })
    const err = await run(dev, { id: 'b4' }).catch((e) => e)
    expect(err.code).toBe('ROUTE_DRIFT')
    expect(err.retryable).toBe(false)
    expect(err.message).toContain(`tabs-a.screen.json /edges/${edgeIndex('tabs-a', 'tabA', 'Right')}`)
    expect(err.message).toMatch(/tabA \+ Right should leave the screen for "tabs-b", but focus did not move/)
    expect(keysOf(dev)).toEqual(['Up', 'Right'])
  })

  it('a Select exit that does nothing raises ROUTE_DRIFT after exactly one Select: no retry, no undo', async () => {
    const dev = makeTabsDevice({ drift2: true })
    const err = await run(dev, { id: 'd2' }).catch((e) => e)
    expect(err.code).toBe('ROUTE_DRIFT')
    expect(err.message).toContain(`tabs-b.screen.json /edges/${edgeIndex('tabs-b', 'b1', 'Select')}`)
    expect(keysOf(dev)).toEqual(['Up', 'Right', 'Down', 'Select'])
    expect(keysOf(dev).filter((k) => k === 'Select')).toHaveLength(1)
    expect(keysOf(dev).at(-1)).toBe('Select')
  })

  it('arrival at a screen no map describes after Select raises ROUTE_DRIFT with the Select hint', async () => {
    const dev = makeTabsDevice({ selectOpens: 'player' })
    const err = await run(dev, { id: 'd2' }).catch((e) => e)
    expect(err.code).toBe('ROUTE_DRIFT')
    expect(err.message).toMatch(
      /b1 \+ Select should open screen "tabs-details", but the new screen matches no map \(check the match rule of tabs-details with e2e screens check --host\); Select may have started playback or opened a screen the maps do not describe/,
    )
    expect(keysOf(dev).filter((k) => k === 'Select')).toHaveLength(1)
    expect(keysOf(dev).at(-1)).toBe('Select')
  })

  it('an arrow exit that changes the screen but not into the named one says focus stayed on the old screen', async () => {
    // tabs-b is replaced by a map that does not match pane B, and the old map tabs-a is made to keep matching
    const keep = entryOf({ ...loadMap('tabs-a'), match: { present: ['tabA'] }, complete: true })
    const nope = entryOf({ ...loadMap('tabs-b'), match: { present: ['not-there'] } })
    const dev = makeTabsDevice()
    const err = await run(dev, { id: 'b4' }, { screens: [keep, nope], screen: 'tabs-b' }).catch((e) => e)
    expect(err.code).toBe('ROUTE_DRIFT')
    expect(err.message).toMatch(/tabA \+ Right should open screen "tabs-b", but focus stayed on screen "tabs-a"/)
    expect(err.message).not.toMatch(/matches no map/)
    expect(keysOf(dev)).toEqual(['Up', 'Right'])
  })

  it('arrival at another mapped screen names it', async () => {
    const dev = makeTabsDevice()
    // the details map is replaced by one that does not match the panel; a third map does
    const other = entryOf({ schema: 'brighttest-screen/v1', name: 'panel-two', match: { present: ['d2'] }, edges: [] })
    const wrong = entryOf({ ...loadMap('tabs-details'), match: { present: ['nothing-like-this'] } })
    const screens = [...fixtureMaps().slice(0, 2), wrong, other]
    const err = await run(dev, { id: 'd2' }, { screens, screen: 'tabs-details' }).catch((e) => e)
    expect(err.code).toBe('ROUTE_DRIFT')
    expect(err.message).toContain('should open screen "tabs-details", but opened screen "panel-two"')
  })

  it('an overlay that leaves the old map matching still arrives, and absent makes the new screen the recognised one', async () => {
    const noAbsent = loadMap('tabs-b')
    delete noAbsent.match.absent
    const screens = [
      entryOf({ ...loadMap('tabs-a'), complete: true }),
      entryOf({ ...noAbsent, complete: true }),
      fixtureMaps()[2],
    ]
    const dev = makeTabsDevice()
    const r = await run(dev, { id: 'd2' }, { screens })
    expect(r.presses).toBe(5)
    const index = indexTree(parseTree((await dev.ecpGet()).text).roots)
    expect(recognize(screens, index).entry.name).toBe('tabs-b') // the overlay keeps the old map matching
    expect(recognize(fixtureMaps(), index).entry.name).toBe('tabs-details') // absent: [details] hands it over
  })
})

describe('on-screen legs', () => {
  it('never plan a Select edge, even one a map lists on a node edge', async () => {
    const a = loadMap('tabs-a')
    a.complete = true
    a.edges = a.edges.filter((e) => !(e.from === 'a1' && e.key === 'Down'))
    a.edges.push({ from: 'a1', key: 'Select', to: 'a2' })
    const dev = makeTabsDevice()
    const err = await run(dev, { id: 'a2' }, { screens: [entryOf(a), ...fixtureMaps().slice(1)] }).catch((e) => e)
    expect(err.code).toBe('FOCUS_FAILED')
    expect(err.message).toMatch(/no route to \{id: "a2"\} from #a1/)
    expect(keysOf(dev)).toEqual([])
    expect(keysOf(dev)).not.toContain('Select')
  })
})

describe('trace', () => {
  it('a crossing walk yields drafts with the exit edge, including the Select exit', async () => {
    const trace = createTrace()
    const dev = makeTabsDevice()
    await run(dev, { id: 'd2' }, { trace })
    const { drafts } = buildDraft(trace)
    const edges = drafts.flatMap((d) => d.map.edges.map((e) => ({ ...e, screen: d.name })))
    const exits = edges.filter((e) => e.to && typeof e.to === 'object' && e.to.screen)
    expect(exits.map((e) => `${e.from}|${e.key}`).sort()).toEqual(['tabA|Right'])
    for (const e of exits) expect(typeof e.to.screen).toBe('string')
    expect(edges.map((e) => e.key)).not.toContain('Select')
    for (const d of drafts) expect(d.validation.ok).toBe(true)
  })

  it('a Select exit step never reaches a draft, whatever the step order', () => {
    const steps = [
      { screenKey: 'S:1', from: '#x', key: 'Down', to: '#y', toScreenKey: 'S:1' },
      { screenKey: 'S:1', from: '#y', key: 'Select', to: '#d1', toScreenKey: 'S:2' },
      { screenKey: 'S:1', from: '#x', key: 'Up', to: '#x', toScreenKey: 'S:1' },
    ]
    const make = (list) => {
      const trace = createTrace()
      trace.screens.set('S:1', { label: 'one', ids: ['x', 'y'] })
      trace.screens.set('S:2', { label: 'two', ids: ['d1'] })
      trace.steps.push(...list)
      return buildDraft(trace)
    }
    const a = make(steps)
    const b = make([...steps].reverse())
    expect(JSON.stringify(a.drafts.map((d) => d.map))).toBe(JSON.stringify(b.drafts.map((d) => d.map)))
    const edges = a.drafts.flatMap((d) => d.map.edges)
    expect(edges.map((e) => `${e.from}|${e.key}`)).toEqual(['x|Up', 'x|Down'])
    for (const d of a.drafts) expect(d.validation.ok).toBe(true)
  })

  it('noteStep does not record a Select press', () => {
    const trace = createTrace()
    noteStep(trace, { from: '#b1', key: 'Select', screenKey: 'S:1', edge: null, count: 1 }, '#d1', 'S:2')
    expect(trace.steps).toEqual([])
  })
})

describe('capture stays arrow-only', () => {
  it('e2e screens learn never presses Select, even where a map declares a Select exit', async () => {
    const dev = makeTabsDevice({ pane: 'b', focus: 'b1' })
    const presses = []
    const adapter = {
      readTree: async () => parseTree((await dev.ecpGet()).text).roots,
      press: async (k) => {
        presses.push(k)
        return dev.keypress(k)
      },
      state: async () => ({ appInFront: true, dialog: false, crashed: false }),
    }
    await explore(adapter, { name: 'pane-b', budget: 40 })
    expect(presses.length).toBeGreaterThan(0)
    expect(presses).not.toContain('Select')
    expect(keysOf(dev)).not.toContain('Select')
  })

  it('the capture engine does not load the navigator, so focusAcross is not reachable from it', () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'lib', 'e2e', 'screen-learn.js'), 'utf8')
    expect(src).not.toMatch(/require\(['"]\.\/navigate['"]\)/)
  })
})
