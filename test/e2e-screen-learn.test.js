import { describe, it, expect } from 'vitest'
import { plan, explore, guardAdapter } from '../lib/e2e/screen-learn.js'
import { validateMap } from '../lib/e2e/screen-maps.js'

const OPP = { Up: 'Down', Down: 'Up', Left: 'Right', Right: 'Left' }
const KEYS = ['Up', 'Down', 'Left', 'Right']

const node = (subtype, id, [x, y, w, h], extra = {}) => ({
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
})

// A fake device. `screens[name] = { nodes: [{ id, subtype? }], moves: { 'id|Key': 'otherId' | { screen, focus } } }`.
// `inner['screen:id|Key'] = n` makes that node swallow n presses of Key before the move applies.
function fakeDevice({ screens, at, inner = {}, staleOnce = false, state = {}, afterPress }) {
  let cur = { ...at }
  let run = { key: null, n: 0 }
  let stale = null
  const device = { presses: [], reads: 0, stateReads: 0, flags: { ...state } }
  // Nodes may sit inside nested groups: { id, group: ['outer', 'inner'] }.
  const tree = () => {
    const s = screens[cur.screen]
    const top = []
    const groups = new Map()
    const parentFor = (path) => {
      let list = top
      let key = ''
      for (const gid of path) {
        key += `/${gid}`
        if (!groups.has(key)) {
          const grp = node('Group', gid, [0, 0, 1920, 400])
          groups.set(key, grp)
          list.push(grp)
        }
        list = groups.get(key).children
      }
      return list
    }
    s.nodes.forEach((n, i) => {
      const focusable = typeof n.focusable === 'function' ? n.focusable(device) : n.focusable || null
      parentFor(n.group || []).push(
        node(n.subtype || 'Button', n.id, [100 + i * 150, 100, 100, 60], { focused: n.id === cur.focus, focusable }),
      )
    })
    return [node('MainScene', `${cur.screen}Scene`, [0, 0, 1920, 1080], { children: top })]
  }
  device.readTree = async () => {
    device.reads++
    if (stale && staleOnce) {
      const t = stale
      stale = null
      return t
    }
    return tree()
  }
  device.press = async (key) => {
    device.presses.push(key)
    if (staleOnce && !stale) stale = tree()
    run = run.key === key ? { key, n: run.n + 1 } : { key, n: 1 }
    const need = inner[`${cur.screen}:${cur.focus}|${key}`] || 0
    if (run.n <= need) return
    const to = screens[cur.screen].moves[`${cur.focus}|${key}`]
    if (to) cur = typeof to === 'string' ? { screen: cur.screen, focus: to } : { ...to }
    run = { key: null, n: 0 }
    if (afterPress) afterPress(device, cur)
  }
  device.state = async () => {
    device.stateReads++
    return { appInFront: true, dialog: false, crashed: false, ...device.flags }
  }
  device.at = () => ({ ...cur })
  return device
}

// main: a b c in a row. Left/Right link neighbours; Down from b leaves to "side"; side returns Up.
const rowScreens = () => ({
  main: {
    nodes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    moves: {
      'a|Right': 'b',
      'b|Left': 'a',
      'b|Right': 'c',
      'c|Left': 'b',
      'b|Down': { screen: 'side', focus: 's1' },
    },
  },
  side: { nodes: [{ id: 's1' }], moves: { 's1|Up': { screen: 'main', focus: 'b' } } },
})
const edgeKey = (e) => `${e.from}|${e.key}`
const toOf = (d, from, key) => d.edges.find((e) => e.from === from && e.key === key)

describe('guard and preflight', () => {
  it('rejects every non-arrow key at the adapter boundary', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    const g = guardAdapter(dev)
    for (const k of ['Select', 'Back', 'Home', 'Lit_a', 'Play', 'Rev', 'Fwd', 'Enter', 'up'])
      expect(() => g.press(k)).toThrow(/arrow keys only/)
    expect(dev.presses).toEqual([])
    await g.press('Left')
    expect(dev.presses).toEqual(['Left'])
  })

  it('rejects non-arrow keys in the keys option before any press', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    await expect(explore(dev, { name: 'x', keys: ['Down', 'Select'] })).rejects.toThrow(/not an arrow key/)
    expect(dev.presses).toEqual([])
  })

  it('refuses without pressing when the app is not in front, a dialog is up, or nothing is focused', async () => {
    const mk = (flags) => fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' }, state: flags })
    for (const [flags, reason] of [
      [{ appInFront: false }, 'app-not-in-front'],
      [{ dialog: true }, 'system-dialog'],
      [{}, 'nothing-focused'],
    ]) {
      const dev = mk(flags)
      if (reason === 'nothing-focused') dev.readTree = async () => [node('MainScene', 'root', [0, 0, 1920, 1080])]
      expect(await explore(dev, { name: 'x' })).toEqual({ refused: reason })
      expect(await plan(dev, { name: 'x' })).toEqual({ refused: reason })
      expect(dev.presses).toEqual([])
    }
  })

  it('takes the preflight result as an input when given', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    const r = await explore(dev, { name: 'x', preflight: { appInFront: false } })
    expect(r.refused).toBe('app-not-in-front')
    expect(dev.stateReads).toBe(0)
  })
})

describe('plan (dry run)', () => {
  it('reads once, presses nothing and predicts edges from geometry', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    const p = await plan(dev, { name: 'x', budget: 40 })
    expect(dev.presses).toEqual([])
    expect(p.focused).toBe('#a')
    expect(p.candidates).toEqual(['#a', '#b', '#c'])
    expect(p.match.present).toEqual(['a', 'b', 'c'])
    expect(p.keys).toEqual(KEYS)
    expect(p.budget).toBe(40)
    expect(p.predicted).toContainEqual({ from: 'a', key: 'Right', to: 'b' })
    expect(p.predicted).toContainEqual({ from: 'c', key: 'Left', to: 'b' })
  })
})

describe('explore', () => {
  it('finds every reachable edge, records blocked as null and an exit with its return', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    const r = await explore(dev, { name: 'row-screen' })
    expect(r.summary.stopReason).toBe('exhausted')
    expect(r.partial).toBe(false)
    expect(r.draft.complete).toBe(true)
    expect(r.draft.provenance.author).toBe('capture')
    expect(r.validation.ok).toBe(true)
    const e = r.draft.edges
    expect(toOf(r.draft, 'a', 'Right').to).toBe('b')
    expect(toOf(r.draft, 'a', 'Left').to).toBeNull()
    expect(toOf(r.draft, 'a', 'Up').to).toBeNull()
    expect(toOf(r.draft, 'b', 'Down').to).toEqual({ screen: null })
    expect(toOf(r.draft, 'c', 'Right').to).toBeNull()
    expect(e.length).toBe(12) // 3 nodes x 4 keys, nothing invented, nothing missing
    expect(r.summary.exits).toBe(1)
    expect(r.summary.neverReached).toEqual([])
    expect(r.summary.presses).toBe(dev.presses.length)
    expect(dev.at()).toEqual({ screen: 'main', focus: expect.any(String) })
  })

  // Marks the named groups as focusable, the way a tree can report a container that is never focused itself.
  const markGroups = (dev, ids, subtype) => {
    const read = dev.readTree
    dev.readTree = async () => {
      const t = await read()
      const walk = (list) => {
        for (const n of list) {
          if (ids.includes(n.id)) {
            n.focusable = true
            if (subtype) n.subtype = subtype
          }
          walk(n.children)
        }
      }
      walk(t[0].children)
      return t
    }
  }
  const pairScreens = (extra = {}) => ({
    main: {
      nodes: [
        { id: 'a', ...extra },
        { id: 'b', ...extra },
      ],
      moves: { 'a|Right': 'b', 'b|Left': 'a' },
    },
  })

  it('does not list a container as unreached and marks the draft complete when its children are reached', async () => {
    const screens = {
      main: {
        nodes: [
          { id: 'a', group: ['panel'] },
          { id: 'b', group: ['panel'] },
        ],
        moves: { 'a|Right': 'b', 'b|Left': 'a' },
      },
    }
    const dev = fakeDevice({ screens, at: { screen: 'main', focus: 'a' } })
    markGroups(dev, ['panel'])
    const r = await explore(dev, { name: 'x' })
    expect(r.summary.stopReason).toBe('exhausted')
    expect(r.summary.reached).toEqual(['#a', '#b'])
    expect(r.summary.neverReached).toEqual([])
    expect(r.draft.complete).toBe(true)
    expect(r.validation.ok).toBe(true)
  })

  it('keeps complete false and lists a focusable node that cannot be reached', async () => {
    const screens = {
      main: {
        nodes: [{ id: 'a', group: ['panel'] }, { id: 'b', group: ['panel'] }, { id: 'z' }],
        moves: { 'a|Right': 'b', 'b|Left': 'a' },
      },
    }
    const dev = fakeDevice({ screens, at: { screen: 'main', focus: 'a' } })
    markGroups(dev, ['panel'])
    const r = await explore(dev, { name: 'x' })
    expect(r.summary.stopReason).toBe('exhausted')
    expect(r.summary.neverReached).toEqual(['#z'])
    expect(r.draft.complete).toBe(false)
  })

  it('keeps complete false when only some arrows were tried', async () => {
    const screens = {
      main: { nodes: [{ id: 'a' }, { id: 'b' }], moves: { 'a|Down': 'b', 'b|Up': 'a' } },
    }
    const dev = fakeDevice({ screens, at: { screen: 'main', focus: 'a' } })
    const r = await explore(dev, { name: 'x', keys: ['Down'] })
    expect(r.summary.stopReason).toBe('exhausted')
    expect(r.summary.neverReached).toEqual([])
    expect(r.draft.complete).toBe(false)
    const row = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    const r2 = await explore(row, { name: 'x', keys: ['Right', 'Left'] })
    expect(r2.summary.stopReason).toBe('exhausted')
    expect(r2.draft.complete).toBe(false)
  })

  it('keeps complete false when the run stopped early with every node already reached', async () => {
    const budget = fakeDevice({ screens: pairScreens(), at: { screen: 'main', focus: 'a' } })
    const r = await explore(budget, { name: 'x', budget: 6 })
    expect(r.summary.reached).toEqual(['#a', '#b'])
    expect(r.summary.neverReached).toEqual([])
    expect(r.summary.stopReason).toBe('budget')
    expect(r.draft.complete).toBe(false)

    const aborted = fakeDevice({ screens: pairScreens(), at: { screen: 'main', focus: 'a' } })
    const ac = new AbortController()
    aborted.press = ((orig) => async (k) => {
      await orig(k)
      if (aborted.presses.length === 5) ac.abort()
    })(aborted.press)
    const r2 = await explore(aborted, { name: 'x', signal: ac.signal })
    expect(r2.summary.neverReached).toEqual([])
    expect(r2.summary.stopReason).toBe('aborted')
    expect(r2.draft.complete).toBe(false)

    const clocked = fakeDevice({ screens: pairScreens(), at: { screen: 'main', focus: 'a' } })
    let now = 0
    clocked.press = ((orig) => async (k) => {
      now += 60000
      return orig(k)
    })(clocked.press)
    const r3 = await explore(clocked, { name: 'x', wallMs: 4.5 * 60000, clock: () => now })
    expect(r3.summary.neverReached).toEqual([])
    expect(r3.summary.stopReason).toBe('wall-clock')
    expect(r3.draft.complete).toBe(false)
  })

  it('lists a lone focusable group that nothing sits under as unreached', async () => {
    const screens = {
      main: {
        nodes: [{ id: 'a' }, { id: 'g', subtype: 'Group', focusable: true }],
        moves: {},
      },
    }
    const dev = fakeDevice({ screens, at: { screen: 'main', focus: 'a' } })
    const r = await explore(dev, { name: 'x' })
    expect(r.summary.neverReached).toEqual(['#g'])
    expect(r.draft.complete).toBe(false)
  })

  it('treats a container two levels up as a container', async () => {
    const dev = fakeDevice({ screens: pairScreens({ group: ['outer', 'inner'] }), at: { screen: 'main', focus: 'a' } })
    markGroups(dev, ['outer'])
    const r = await explore(dev, { name: 'x' })
    expect(r.summary.neverReached).toEqual([])
    expect(r.draft.complete).toBe(true)
  })

  it('does not treat a button-type ancestor as a container', async () => {
    const dev = fakeDevice({ screens: pairScreens({ group: ['btn'] }), at: { screen: 'main', focus: 'a' } })
    markGroups(dev, ['btn'], 'Button')
    const r = await explore(dev, { name: 'x' })
    expect(r.summary.neverReached).toEqual(['#btn'])
    expect(r.draft.complete).toBe(false)
  })

  it('presses arrow keys only and honours the keys order and subset', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    const r = await explore(dev, { name: 'x', keys: ['Right', 'Left'] })
    expect(dev.presses.every((k) => KEYS.includes(k))).toBe(true)
    expect(dev.presses[0]).toBe('Right')
    expect(r.draft.edges.every((e) => e.key === 'Right' || e.key === 'Left')).toBe(true)
    expect(r.draft.edges.length).toBe(6)
  })

  it('does not press a Down edge into the other screen without trying to come back once', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'b' } })
    await explore(dev, { name: 'x', keys: ['Down'] })
    expect(dev.presses).toEqual(['Down', 'Up'])
  })

  it('stops with a partial draft when a left screen does not return', async () => {
    const screens = rowScreens()
    screens.side.moves = {} // nothing leads back
    const dev = fakeDevice({ screens, at: { screen: 'main', focus: 'b' } })
    const r = await explore(dev, { name: 'x', keys: ['Down', 'Left', 'Right'] })
    expect(r.summary.stopReason).toBe('return-failed')
    expect(r.partial).toBe(true)
    expect(r.draft.complete).toBe(false)
    expect(toOf(r.draft, 'b', 'Down').to).toEqual({ screen: null })
    expect(r.validation.ok).toBe(true)
    expect(dev.presses).toEqual(['Down', 'Up'])
  })

  it('stops with no-return when the opposite key lands on another node of the screen', async () => {
    const screens = rowScreens()
    screens.side.moves = { 's1|Up': { screen: 'main', focus: 'c' } }
    const dev = fakeDevice({ screens, at: { screen: 'main', focus: 'b' } })
    const r = await explore(dev, { name: 'x', keys: ['Down'] })
    expect(r.summary.stopReason).toBe('return-failed')
  })

  it('uses the recognised screen name for an exit when a recogniser is given', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'b' } })
    const r = await explore(dev, { name: 'x', keys: ['Down'], recognise: () => 'side-nav' })
    expect(toOf(r.draft, 'b', 'Down').to).toEqual({ screen: 'side-nav' })
    expect(r.validation.ok).toBe(true)
  })

  it('stops at the budget with a partial draft', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    const r = await explore(dev, { name: 'x', budget: 3 })
    expect(r.summary.stopReason).toBe('budget')
    expect(r.summary.presses).toBe(2) // one press stays reserved for a return
    expect(dev.presses.length).toBe(2)
    expect(r.partial).toBe(true)
    expect(r.draft.complete).toBe(false)
    expect(r.validation.ok).toBe(true)
  })

  it('stops on the wall clock using the injected clock', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    let now = 0
    dev.press = ((orig) => async (k) => {
      now += 60000
      return orig(k)
    })(dev.press)
    const r = await explore(dev, { name: 'x', wallMs: 5 * 60000, clock: () => now })
    expect(r.summary.stopReason).toBe('wall-clock')
    expect(dev.presses.length).toBe(5)
  })

  it('stops on an abort signal and returns a partial draft', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    const ac = new AbortController()
    dev.press = ((orig) => async (k) => {
      await orig(k)
      if (dev.presses.length === 2) ac.abort()
    })(dev.press)
    const r = await explore(dev, { name: 'x', signal: ac.signal })
    expect(r.summary.stopReason).toBe('aborted')
    expect(dev.presses.length).toBe(2)
    expect(r.partial).toBe(true)
  })

  it.each([
    ['app-left', { appInFront: false }],
    ['dialog', { dialog: true }],
    ['crash', { crashed: true }],
  ])('stops with %s after a press', async (reason, flags) => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    dev.press = ((orig) => async (k) => {
      await orig(k)
      if (dev.presses.length === 2) Object.assign(dev.flags, flags)
    })(dev.press)
    const r = await explore(dev, { name: 'x' })
    expect(r.summary.stopReason).toBe(reason)
    expect(dev.presses.length).toBe(2)
    expect(r.partial).toBe(true)
  })

  it('records a drain, capped, and wrap for an absorbing inner axis', async () => {
    const screens = {
      main: {
        nodes: [{ id: 'menu', subtype: 'LabelList' }, { id: 'ok' }],
        moves: { 'menu|Down': 'ok', 'ok|Up': 'menu' },
      },
    }
    const dev = fakeDevice({ screens, at: { screen: 'main', focus: 'menu' }, inner: { 'main:menu|Down': 3 } })
    const r = await explore(dev, { name: 'drain-screen', keys: ['Down', 'Up'], innerCap: 5 })
    expect(r.draft.composites.menu.inner).toEqual({ Down: 3 })
    expect(toOf(r.draft, 'menu', 'Down').to).toBe('ok')
    // Up from the list never moves focus: absorbing after innerCap + 1 presses
    expect(r.draft.composites.menu.wrap).toEqual(['Up'])
    expect(toOf(r.draft, 'menu', 'Up')).toBeUndefined()
    expect(dev.presses.filter((k) => k === 'Up').length).toBeLessThanOrEqual(6 + 1)
    expect(r.validation.ok).toBe(true)
  })

  it('caps a drain at innerCap', async () => {
    const screens = {
      main: { nodes: [{ id: 'list', subtype: 'MarkupList' }], moves: {} },
    }
    const dev = fakeDevice({ screens, at: { screen: 'main', focus: 'list' } })
    const r = await explore(dev, { name: 'x', keys: ['Down'], innerCap: 4 })
    expect(dev.presses).toEqual(['Down', 'Down', 'Down', 'Down', 'Down'])
    expect(r.draft.composites.list.wrap).toEqual(['Down'])
  })

  it('walks back over observed edges, including a drain, to try the remaining keys', async () => {
    const screens = {
      main: {
        nodes: [{ id: 'menu', subtype: 'LabelList' }, { id: 'ok' }],
        moves: { 'menu|Down': 'ok', 'ok|Up': 'menu' },
      },
    }
    const dev = fakeDevice({ screens, at: { screen: 'main', focus: 'menu' }, inner: { 'main:menu|Down': 2 } })
    const r = await explore(dev, { name: 'x', keys: ['Down', 'Left', 'Right', 'Up'], innerCap: 4 })
    expect(r.summary.stopReason).toBe('exhausted')
    expect(r.summary.neverReached).toEqual([])
    expect(toOf(r.draft, 'ok', 'Up').to).toBe('menu')
  })

  it('re-reads when a read is stale instead of trusting it', async () => {
    const dev = fakeDevice({
      screens: rowScreens(),
      at: { screen: 'main', focus: 'a' },
      staleOnce: true,
    })
    const r = await explore(dev, { name: 'x', keys: ['Right'] })
    expect(toOf(r.draft, 'a', 'Right').to).toBe('b') // a naive engine would record a blocked edge here
  })

  it('verifies each press with a read before the next press', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    const log = []
    const rt = dev.readTree
    const pr = dev.press
    dev.readTree = async () => (log.push('read'), rt())
    dev.press = async (k) => (log.push('press'), pr(k))
    await explore(dev, { name: 'x' })
    for (let i = 0; i < log.length; i++) if (log[i] === 'press') expect(log[i + 1]).toBe('read')
  })

  it('caps the match rule at 8 ids with widgets first', async () => {
    const nodes = []
    for (let i = 0; i < 6; i++) nodes.push({ id: `g${i}`, subtype: 'Group' })
    for (let i = 0; i < 5; i++) nodes.push({ id: `b${i}` })
    const screens = { main: { nodes, moves: {} } }
    const dev = fakeDevice({ screens, at: { screen: 'main', focus: 'b0' } })
    for (const n of nodes) if (n.subtype === 'Group') n.focusable = true
    const p = await plan(dev, { name: 'x' })
    expect(p.match.present.length).toBe(8)
    expect(p.match.present.slice(0, 5)).toEqual(['b0', 'b1', 'b2', 'b3', 'b4'])
  })
})

describe('hardening', () => {
  const chain = () => ({
    main: {
      nodes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'x' }],
      moves: { 'a|Right': 'b', 'b|Right': 'c', 'b|Left': 'a', 'c|Left': 'b', 'b|Down': 'x', 'x|Left': 'b' },
    },
    side: { nodes: [{ id: 's1' }], moves: { 's1|Left': { screen: 'main', focus: 'a' } } },
  })
  // a Right b, b Right c, c Left b, b Left a: a is exhausted after 7 presses while b still has Down untried.
  const KEYS3 = ['Right', 'Left', 'Down']
  const afterN = (n, fn) => (dev) => {
    if (dev.presses.length === n) fn()
  }

  it('ends with stop error and a partial draft when the adapter throws', async () => {
    for (const which of ['readTree', 'press']) {
      const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
      const orig = dev[which]
      let n = 0
      dev[which] = async (...a) => {
        if (++n === 4) throw new Error(`${which} broke`)
        return orig(...a)
      }
      const r = await explore(dev, { name: 'x' })
      expect(r.summary.stopReason).toBe('error')
      expect(r.summary.error).toBe(`${which} broke`)
      expect(r.partial).toBe(true)
      expect(r.draft.complete).toBe(false)
      expect(r.validation.ok).toBe(true)
    }
  })

  it('requires state in the adapter', () => {
    expect(() => guardAdapter({ readTree() {}, press() {} })).toThrow(/adapter.state/)
  })

  it('walks observed edges back to a node with untried keys, and counts the walk as observed', async () => {
    const dev = fakeDevice({ screens: chain(), at: { screen: 'main', focus: 'a' } })
    const r = await explore(dev, { name: 'x', keys: KEYS3 })
    expect(r.summary.stopReason).toBe('exhausted')
    expect(dev.presses.slice(0, 8)).toEqual(['Right', 'Right', 'Right', 'Left', 'Left', 'Left', 'Down', 'Right'])
    expect(toOf(r.draft, 'b', 'Down').to).toBe('x')
    expect(toOf(r.draft, 'a', 'Right').observed).toBe(2)
    expect(toOf(r.draft, 'c', 'Right').observed).toBe(1) // never walked
  })

  it('stops on budget during the walk', async () => {
    const dev = fakeDevice({ screens: chain(), at: { screen: 'main', focus: 'a' } })
    const r = await explore(dev, { name: 'x', keys: KEYS3, budget: 9 })
    expect(r.summary.stopReason).toBe('budget')
    // the walk press is sent, the exploring press after it is not
    expect(dev.presses.length).toBe(8) // the reserved press stays unspent: the way back needs one
    expect(r.summary.returnedToStart).toBe('no')
    expect(toOf(r.draft, 'b', 'Down')).toBeUndefined()
  })

  it('walks a drain edge with as many presses as it needs', async () => {
    const screens = chain()
    screens.main.nodes[0] = { id: 'a', subtype: 'MarkupGrid' }
    const dev = fakeDevice({ screens, at: { screen: 'main', focus: 'a' }, inner: { 'main:a|Right': 2 } })
    const r = await explore(dev, { name: 'x', keys: KEYS3, innerCap: 3 })
    expect(r.draft.composites.a.inner).toEqual({ Right: 2 })
    expect(dev.presses.join(',')).toContain('Down,Down,Down,Down,Right,Right,Right,Down') // the walk: a drain of 2 is 3 presses
    expect(toOf(r.draft, 'b', 'Down').to).toBe('x')
    expect(toOf(r.draft, 'a', 'Right').observed).toBe(2)
  })

  it('keeps the larger count when a drain edge needs more presses than recorded', async () => {
    const screens = chain()
    screens.main.nodes[0] = { id: 'a', subtype: 'MarkupGrid' }
    const inner = { 'main:a|Right': 1 }
    const dev = fakeDevice({
      screens,
      at: { screen: 'main', focus: 'a' },
      inner,
      afterPress: afterN(10, () => (inner['main:a|Right'] = 3)),
    })
    const r = await explore(dev, { name: 'x', keys: KEYS3, innerCap: 5 })
    expect(r.summary.contradicted).toEqual([])
    expect(r.draft.composites.a.inner.Right).toBe(3)
    expect(toOf(r.draft, 'b', 'Down').to).toBe('x')
  })

  it('drops an observed edge the app no longer follows and reports it', async () => {
    const screens = chain()
    const dev = fakeDevice({
      screens,
      at: { screen: 'main', focus: 'a' },
      afterPress: afterN(7, () => (screens.main.moves['a|Right'] = 'c')),
    })
    const r = await explore(dev, { name: 'x', keys: KEYS3 })
    expect(r.summary.contradicted).toEqual([{ from: 'a', key: 'Right', was: 'b' }])
    expect(toOf(r.draft, 'a', 'Right').to).toBe('c') // tried again, recorded as it is now
    expect(r.validation.ok).toBe(true)
  })

  it('handles a walk press that leaves the screen like an explore press', async () => {
    const screens = chain()
    const dev = fakeDevice({
      screens,
      at: { screen: 'main', focus: 'a' },
      afterPress: afterN(7, () => (screens.main.moves['a|Right'] = { screen: 'side', focus: 's1' })),
    })
    const r = await explore(dev, { name: 'x', keys: KEYS3 })
    expect(toOf(r.draft, 'a', 'Right').to).toEqual({ screen: null })
    expect(r.summary.contradicted).toEqual([{ from: 'a', key: 'Right', was: 'b' }])
    expect(dev.presses.slice(7, 9)).toEqual(['Right', 'Left']) // left, then the opposite key once
    expect(dev.at()).toEqual({ screen: 'main', focus: 'a' })
    expect(r.summary.stopReason).toBe('unreachable') // b is no longer reachable from a
  })

  it('stops with walk-left-screen when the return after a walk exit fails', async () => {
    const screens = chain()
    screens.side.moves = {}
    const dev = fakeDevice({
      screens,
      at: { screen: 'main', focus: 'a' },
      afterPress: afterN(7, () => (screens.main.moves['a|Right'] = { screen: 'side', focus: 's1' })),
    })
    const r = await explore(dev, { name: 'x', keys: KEYS3 })
    expect(r.summary.stopReason).toBe('walk-left-screen')
    expect(r.partial).toBe(true)
  })

  it('stops with focus-lost when focus disappears on the same screen', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    const orig = dev.readTree
    dev.readTree = async () => {
      const t = await orig()
      if (dev.presses.length >= 1) for (const n of t[0].children) n.focused = false
      return t
    }
    const r = await explore(dev, { name: 'x' })
    expect(r.summary.stopReason).toBe('focus-lost')
    expect(dev.presses.length).toBe(1) // no exit recorded, no return pressed
    expect(r.draft.edges).toEqual([]) // lost focus is neither a blocked edge nor an exit
  })

  it('reserves a press for the return: budget 1 presses nothing, budget 2 sends press and return', async () => {
    const one = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'b' } })
    const r1 = await explore(one, { name: 'x', keys: ['Down'], budget: 1 })
    expect(one.presses).toEqual([])
    expect(r1.summary.stopReason).toBe('budget')
    const two = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'b' } })
    const r2 = await explore(two, { name: 'x', keys: ['Down'], budget: 2 })
    expect(two.presses).toEqual(['Down', 'Up'])
    expect(two.at()).toEqual({ screen: 'main', focus: 'b' })
    expect(r2.summary.presses).toBe(2)
  })

  it('sends the return press even when abort or the wall clock fires right after the exit press', async () => {
    const ac = new AbortController()
    const a = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'b' } })
    a.press = ((o) => async (k) => {
      await o(k)
      ac.abort()
    })(a.press)
    const ra = await explore(a, { name: 'x', keys: ['Down'], signal: ac.signal })
    expect(a.presses).toEqual(['Down', 'Up'])
    expect(ra.summary.stopReason).toBe('aborted')
    expect(a.at()).toEqual({ screen: 'main', focus: 'b' })

    let now = 0
    const w = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'b' } })
    w.press = ((o) => async (k) => {
      now += 1000
      return o(k)
    })(w.press)
    const rw = await explore(w, { name: 'x', keys: ['Down'], wallMs: 1000, clock: () => now })
    expect(w.presses).toEqual(['Down', 'Up']) // the return is sent, then no further exploring press
    expect(rw.summary.stopReason).toBe('wall-clock')
  })

  it('stops exploring when the return press itself shows a dialog', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'b' } })
    dev.press = ((o) => async (k) => {
      await o(k)
      if (dev.presses.length === 2) dev.flags.dialog = true
    })(dev.press)
    const r = await explore(dev, { name: 'x', keys: ['Down', 'Left', 'Right'] })
    expect(r.summary.stopReason).toBe('dialog')
    expect(dev.presses).toEqual(['Down', 'Up'])
  })

  it('keeps the dialog stop when the return press shows a dialog and the return also failed', async () => {
    const screens = rowScreens()
    screens.side.moves = {}
    const dev = fakeDevice({ screens, at: { screen: 'main', focus: 'b' } })
    dev.press = ((o) => async (k) => {
      await o(k)
      if (dev.presses.length === 2) dev.flags.dialog = true
    })(dev.press)
    const r = await explore(dev, { name: 'x', keys: ['Down'] })
    expect(r.summary.stopReason).toBe('dialog')
  })

  it('does not press the return when the exit press shows a dialog', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'b' } })
    dev.press = ((o) => async (k) => {
      await o(k)
      dev.flags.dialog = true
    })(dev.press)
    const r = await explore(dev, { name: 'x', keys: ['Down'] })
    expect(dev.presses).toEqual(['Down'])
    expect(r.summary.stopReason).toBe('dialog')
  })

  it('validates budget, innerCap, wallMs and clamps innerCap', async () => {
    const mk = () => fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    for (const bad of [{ budget: NaN }, { budget: 0 }, { budget: -3 }, { budget: 1001 }, { budget: 1.5 }]) {
      await expect(explore(mk(), { name: 'x', ...bad })).rejects.toThrow(/budget/)
      await expect(plan(mk(), bad)).rejects.toThrow(/budget/)
    }
    for (const bad of [{ wallMs: NaN }, { wallMs: 0 }, { wallMs: -1 }, { wallMs: '5' }])
      await expect(explore(mk(), { name: 'x', ...bad })).rejects.toThrow(/wallMs/)
    await expect(explore(mk(), { name: 'x', innerCap: 0 })).rejects.toThrow(/innerCap/)
    await expect(explore(mk(), { name: 'Bad Name' })).rejects.toThrow(/name/)
    const list = { main: { nodes: [{ id: 'list', subtype: 'MarkupList' }], moves: {} } }
    const dev = fakeDevice({ screens: list, at: { screen: 'main', focus: 'list' } })
    const r = await explore(dev, { name: 'x', keys: ['Down'], innerCap: 5000, budget: 1000 })
    expect(dev.presses.length).toBe(200) // innerCap clamped to 199: 200 presses
    expect(r.validation.ok).toBe(true)
  })

  it('keeps the draft valid: recogniser results that are not slugs become null, unusable ids are dropped', async () => {
    for (const bad of [undefined, 'Not A Slug', 42, '']) {
      const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'b' } })
      const r = await explore(dev, { name: 'x', keys: ['Down'], recognise: () => bad })
      expect(toOf(r.draft, 'b', 'Down').to).toEqual({ screen: null })
      expect(r.validation.ok).toBe(true)
    }
    const long = 'z'.repeat(101)
    const screens = {
      main: {
        nodes: [{ id: 'a' }, { id: long }, { id: '__proto__' }],
        moves: { 'a|Right': long, [`${long}|Right`]: '__proto__', [`${long}|Left`]: 'a' },
      },
    }
    const dev = fakeDevice({ screens, at: { screen: 'main', focus: 'a' } })
    const r = await explore(dev, { name: 'x' })
    expect(JSON.stringify(r.draft)).not.toContain(long)
    expect(JSON.stringify(r.draft)).not.toContain('__proto__')
    expect(r.draft.match.present).toEqual(['a'])
    expect(r.validation.ok).toBe(true)
  })

  it('refuses as unnameable when no node has a usable id', async () => {
    const screens = { main: { nodes: [{ id: null }, { id: 'q'.repeat(101) }], moves: {} } }
    const dev = fakeDevice({ screens, at: { screen: 'main', focus: null } })
    const orig = dev.readTree
    dev.readTree = async () => {
      const t = await orig()
      t[0].children[0].focused = true
      return t
    }
    expect(await explore(dev, { name: 'x' })).toEqual({ refused: 'unnameable' })
    expect(await plan(dev, {})).toEqual({ refused: 'unnameable' })
    expect(dev.presses).toEqual([])
  })

  it('puts focusWithin at the nearest common ancestor of all reached candidates', async () => {
    const nodes = [
      { id: 'a', group: ['outer', 'inner'] },
      { id: 'b', group: ['outer', 'inner'] },
      { id: 'c', group: ['outer', 'other'] },
    ]
    const moves = { 'a|Right': 'b', 'b|Left': 'a', 'b|Right': 'c', 'c|Left': 'b' }
    // only a and b reached: the nearest shared ancestor is inner (not outer)
    const two = fakeDevice({ screens: { main: { nodes, moves } }, at: { screen: 'main', focus: 'a' } })
    const r = await explore(two, { name: 'x', keys: ['Left'], budget: 20 })
    expect(r.summary.reached).toEqual(['#a'])
    expect(r.draft.match.focusWithin).toBe('inner')
    // c is reached too: only outer is shared
    const all = fakeDevice({ screens: { main: { nodes, moves } }, at: { screen: 'main', focus: 'a' } })
    const r2 = await explore(all, { name: 'x' })
    expect(r2.draft.match.focusWithin).toBe('outer')
    // a dry run uses all candidates
    expect((await plan(two, {})).match.focusWithin).toBe('outer')
    // no id'd ancestor but the Scene: omitted
    const flat = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    expect((await explore(flat, { name: 'x' })).draft.match.focusWithin).toBeUndefined()
  })

  it('keeps only ids that were candidates in every read', async () => {
    const flaky = (d) => d.presses.length < 1
    const screens = {
      main: {
        nodes: [{ id: 'a' }, { id: 'b' }, { id: 'flaky', subtype: 'Group', focusable: flaky }],
        moves: { 'a|Right': 'b' },
      },
    }
    const dev = fakeDevice({ screens, at: { screen: 'main', focus: 'a' } })
    expect((await plan(dev, {})).match.present).toContain('flaky')
    const r = await explore(dev, { name: 'x', keys: ['Right'] })
    expect(r.draft.match.present).toEqual(['a', 'b'])
  })

  it('records observed counts for repeated confirmations', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    const r = await explore(dev, { name: 'x' })
    expect(r.draft.edges.every((e) => Number.isInteger(e.observed) && e.observed >= 1)).toBe(true)
  })
})

// ---- seeded simulation -----------------------------------------------------------------------------------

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

// Symmetric random graph: every move has its opposite back, so the whole component is explorable.
function randomGraph(seed) {
  const rand = rng(seed)
  const n = 3 + Math.floor(rand() * 7)
  const ids = Array.from({ length: n }, (_, i) => `n${i}`)
  const moves = {}
  for (const id of ids) {
    for (const k of [...KEYS].sort(() => rand() - 0.5)) {
      if (moves[`${id}|${k}`] || rand() > 0.55) continue
      const others = ids.filter((o) => o !== id && !moves[`${o}|${OPP[k]}`])
      if (!others.length) continue
      const o = others[Math.floor(rand() * others.length)]
      moves[`${id}|${k}`] = o
      moves[`${o}|${OPP[k]}`] = id
    }
  }
  const start = ids[Math.floor(rand() * n)]
  return { ids, moves, start }
}

function truth(g) {
  const seen = new Set([g.start])
  const todo = [g.start]
  while (todo.length) {
    const id = todo.pop()
    for (const k of KEYS) {
      const to = g.moves[`${id}|${k}`]
      if (to && !seen.has(to)) (seen.add(to), todo.push(to))
    }
  }
  const edges = {}
  for (const id of seen) for (const k of KEYS) edges[`${id}|${k}`] = g.moves[`${id}|${k}`] || null
  return { nodes: seen, edges }
}

describe('seeded simulation', () => {
  const seeds = Array.from({ length: 40 }, (_, i) => 1000 + i * 7)
  const run = async (seed, opts = {}) => {
    const g = randomGraph(seed)
    const dev = fakeDevice({
      screens: { main: { nodes: g.ids.map((id) => ({ id })), moves: g.moves } },
      at: { screen: 'main', focus: g.start },
    })
    const r = await explore(dev, { name: 'sim-screen', ...opts })
    return { g, dev, r }
  }

  it.each(seeds)('seed %i matches ground truth with a large budget', async (seed) => {
    const { g, dev, r } = await run(seed, { budget: 1000 })
    const t = truth(g)
    expect(r.summary.stopReason).toBe('exhausted')
    const got = Object.fromEntries(r.draft.edges.map((e) => [edgeKey(e), e.to]))
    expect(got).toEqual(t.edges)
    expect(new Set(r.summary.reached)).toEqual(new Set([...t.nodes].map((i) => `#${i}`)))
    expect(r.summary.neverReached.length).toBe(g.ids.length - t.nodes.size)
    expect(r.validation.ok).toBe(true)
    expect(validateMap(r.draft).ok).toBe(true)
    expect(dev.presses.every((k) => KEYS.includes(k))).toBe(true)
    expect(r.draft.complete).toBe(r.summary.neverReached.length === 0)
  })

  it.each(seeds)('seed %i is deterministic and respects a small budget', async (seed) => {
    const a = await run(seed, { budget: 7 })
    const b = await run(seed, { budget: 7 })
    expect(JSON.stringify(a.r.draft)).toBe(JSON.stringify(b.r.draft))
    expect(a.dev.presses).toEqual(b.dev.presses)
    expect(a.dev.presses.length).toBeLessThanOrEqual(7)
    expect(a.r.validation.ok).toBe(true)
  })
})

describe('return to the start node', () => {
  const chainScreens = () => ({
    main: {
      nodes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
      moves: { 'a|Right': 'b', 'b|Right': 'c', 'b|Left': 'a', 'c|Left': 'b' },
    },
  })
  const RL = ['Right', 'Left']

  it('walks focus back to the start node after an exhausted run and says so', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    const r = await explore(dev, { name: 'x' })
    expect(r.summary.stopReason).toBe('exhausted')
    expect(r.draft.complete).toBe(true)
    expect(dev.presses.length).toBe(17) // 15 exploring presses end on c, then Left, Left
    expect(dev.presses.slice(-2)).toEqual(['Left', 'Left'])
    expect(dev.at()).toEqual({ screen: 'main', focus: 'a' })
    expect(r.summary.returnedToStart).toBe('yes')
    expect(r.summary.returnNote).toBeUndefined()
    expect(r.summary.presses).toBe(17)
  })

  it('walks back from a start in the middle, over more than one edge', async () => {
    const dev = fakeDevice({ screens: chainScreens(), at: { screen: 'main', focus: 'b' } })
    const r = await explore(dev, { name: 'x', keys: RL })
    expect(dev.at().focus).toBe('b')
    expect(r.summary.returnedToStart).toBe('yes')
  })

  it('presses nothing extra when the run already ends on the start node', async () => {
    const screens = { main: { nodes: [{ id: 'a' }], moves: {} } }
    const dev = fakeDevice({ screens, at: { screen: 'main', focus: 'a' } })
    const r = await explore(dev, { name: 'x', keys: RL })
    expect(r.summary.returnedToStart).toBe('yes')
    expect(r.summary.presses).toBe(2)
  })

  it('keeps the last press of the budget in reserve, so a budget stop does not walk back', async () => {
    const dev = fakeDevice({ screens: chainScreens(), at: { screen: 'main', focus: 'b' } })
    const r = await explore(dev, { name: 'x', keys: RL, budget: 7 })
    expect(r.summary.stopReason).toBe('budget')
    expect(dev.presses.length).toBe(6)
    expect(dev.at().focus).toBe('a')
    expect(r.summary.returnedToStart).toBe('no')
    expect(r.summary.returnNote).toMatch(/not enough presses/)
  })

  const timeUpAfter = (dev, n) => () => (dev.presses.length >= n ? 1e9 : 0)

  it('walks back with exactly the presses the reserve allows, and not with one fewer', async () => {
    const yes = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    const ok = await explore(yes, { name: 'x', wallMs: 1000, budget: 18, clock: timeUpAfter(yes, 15) })
    expect(yes.presses.length).toBe(17)
    expect(ok.summary.returnedToStart).toBe('yes')
    const no = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    const short = await explore(no, { name: 'x', wallMs: 1000, budget: 17, clock: timeUpAfter(no, 15) })
    expect(no.presses.length).toBe(15)
    expect(short.summary.returnedToStart).toBe('no')
  })

  it('reports no, and keeps the stop reason, when the way back is broken', async () => {
    const screens = rowScreens()
    const dev = fakeDevice({ screens, at: { screen: 'main', focus: 'a' } })
    dev.press = ((orig) => async (k) => {
      if (dev.presses.length >= 15) delete screens.main.moves['b|Left'] // the walk back loses its last step
      await orig(k)
    })(dev.press)
    const r = await explore(dev, { name: 'x', wallMs: 1000, budget: 30, clock: timeUpAfter(dev, 15) })
    expect(r.summary.stopReason).toBe('wall-clock')
    expect(r.summary.returnedToStart).toBe('no')
    expect(r.summary.returnNote).toMatch(/did not move focus/)
    expect(r.summary.presses).toBe(17) // one dead press, not the whole budget
    expect(r.validation.ok).toBe(true)
  })

  it('stops pressing at once on Ctrl-C during the walk back, and reports aborted', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    const ac = new AbortController()
    dev.press = ((orig) => async (k) => {
      await orig(k)
      if (dev.presses.length === 16) ac.abort() // after the first press back
    })(dev.press)
    const r = await explore(dev, {
      name: 'x',
      wallMs: 1000,
      budget: 30,
      clock: timeUpAfter(dev, 15),
      signal: ac.signal,
    })
    expect(dev.presses.length).toBe(16)
    expect(r.summary.stopReason).toBe('aborted')
    expect(r.summary.returnedToStart).toBe('no')
    expect(r.summary.returnNote).toBe('aborted')
    expect(r.draft.complete).toBe(false)
    expect(r.partial).toBe(true)
  })

  it('sends the opposite key once when a press on the way back leaves the screen, and records no edge', async () => {
    const screens = rowScreens()
    screens.side.moves['s1|Right'] = { screen: 'main', focus: 'c' }
    const dev = fakeDevice({ screens, at: { screen: 'main', focus: 'a' } })
    dev.press = ((orig) => async (k) => {
      if (dev.presses.length >= 15) screens.main.moves['c|Left'] = { screen: 'side', focus: 's1' }
      await orig(k)
    })(dev.press)
    const r = await explore(dev, { name: 'x', wallMs: 1000, budget: 30, clock: timeUpAfter(dev, 15) })
    expect(dev.presses.slice(15)).toEqual(['Left', 'Right'])
    expect(dev.at()).toEqual({ screen: 'main', focus: 'c' })
    expect(r.summary.stopReason).toBe('wall-clock')
    expect(r.summary.returnedToStart).toBe('no')
    expect(r.summary.returnNote).toMatch(/left the screen/)
    expect(r.draft.edges.some((e) => e.from === 'c' && e.key === 'Left' && typeof e.to === 'object')).toBe(false)
    expect(r.summary.exits).toBe(1) // only the exit the exploring found
  })

  it('keeps complete: true on an exhausted run whose way back fails', async () => {
    const baseline = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    const whole = await explore(baseline, { name: 'x' })
    expect(whole.draft.complete).toBe(true)
    expect(baseline.presses.length).toBe(17) // 15 exploring presses end on c, 2 walk back to a
    const screens = rowScreens()
    const dev = fakeDevice({ screens, at: { screen: 'main', focus: 'a' } })
    dev.press = ((orig) => async (k) => {
      if (dev.presses.length >= 15) delete screens.main.moves['b|Left'] // the walk back loses its last step
      await orig(k)
    })(dev.press)
    const r = await explore(dev, { name: 'x' })
    expect(r.summary.stopReason).toBe('exhausted')
    expect(r.summary.returnedToStart).toBe('no')
    expect(r.summary.returnNote).toMatch(/did not move focus/)
    expect(r.summary.presses).toBe(17) // one dead press, not the whole budget
    expect(r.draft.complete).toBe(true)
    expect(r.partial).toBe(false)
    expect(r.summary.complete).toBe(true)
  })

  it('reports no without pressing when the budget cannot pay for the way back', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    // the wall clock runs out once the 15 exploring presses are done (focus is on c, two presses from a); one is left
    const clock = () => (dev.presses.length >= 15 ? 1e9 : 0)
    const r = await explore(dev, { name: 'x', wallMs: 1000, budget: 16, clock })
    expect(r.summary.stopReason).toBe('wall-clock')
    expect(dev.presses.length).toBe(15)
    expect(dev.at().focus).toBe('c')
    expect(r.summary.returnedToStart).toBe('no')
    expect(r.summary.returnNote).toMatch(/not enough presses/)
  })

  it('does not press the way back when one press is left and it takes two (another key order)', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    const clock = () => (dev.presses.length >= 15 ? 1e9 : 0)
    const r = await explore(dev, { name: 'x', keys: ['Right', 'Left', 'Up', 'Down'], wallMs: 1000, budget: 16, clock })
    expect(r.keyLog.length).toBe(15)
    expect(r.summary.returnedToStart).toBe('no')
  })

  it('walks back after a wall-clock stop when the budget allows', async () => {
    const dev = fakeDevice({ screens: rowScreens(), at: { screen: 'main', focus: 'a' } })
    const clock = () => (dev.presses.length >= 15 ? 1e9 : 0)
    const r = await explore(dev, { name: 'x', wallMs: 1000, budget: 20, clock })
    expect(r.summary.stopReason).toBe('wall-clock')
    expect(dev.presses.length).toBe(17)
    expect(r.summary.returnedToStart).toBe('yes')
  })

  it('stays inside the press budget', async () => {
    for (let budget = 2; budget <= 8; budget++) {
      const dev = fakeDevice({ screens: chainScreens(), at: { screen: 'main', focus: 'a' } })
      await explore(dev, { name: 'x', keys: RL, budget })
      expect(dev.presses.length).toBeLessThanOrEqual(budget)
    }
  })

  it.each([
    ['app-left', { appInFront: false }],
    ['dialog', { dialog: true }],
    ['crash', { crashed: true }],
  ])('skips the walk after a %s stop', async (reason, flags) => {
    const dev = fakeDevice({ screens: chainScreens(), at: { screen: 'main', focus: 'a' } })
    dev.press = ((orig) => async (k) => {
      await orig(k)
      if (dev.presses.length === 2) Object.assign(dev.flags, flags)
    })(dev.press)
    const r = await explore(dev, { name: 'x', keys: RL })
    expect(r.summary.stopReason).toBe(reason)
    expect(r.summary.returnedToStart).toBe('skipped')
    expect(r.summary.returnNote).toContain(reason)
    expect(dev.presses.length).toBe(2)
  })

  it('skips the walk after an abort', async () => {
    const dev = fakeDevice({ screens: chainScreens(), at: { screen: 'main', focus: 'a' } })
    const ac = new AbortController()
    dev.press = ((orig) => async (k) => {
      await orig(k)
      if (dev.presses.length === 2) ac.abort()
    })(dev.press)
    const r = await explore(dev, { name: 'x', keys: RL, signal: ac.signal })
    expect(r.summary.stopReason).toBe('aborted')
    expect(r.summary.returnedToStart).toBe('skipped')
    expect(dev.presses.length).toBe(2)
  })

  it('skips the walk after an adapter error', async () => {
    const dev = fakeDevice({ screens: chainScreens(), at: { screen: 'main', focus: 'a' } })
    const orig = dev.press
    dev.press = async (k) => {
      if (dev.presses.length === 1) throw new Error('boom')
      return orig(k)
    }
    const r = await explore(dev, { name: 'x', keys: RL })
    expect(r.summary.stopReason).toBe('error')
    expect(r.summary.returnedToStart).toBe('skipped')
  })

  it('never records or changes an edge while walking back', async () => {
    const dev = fakeDevice({ screens: chainScreens(), at: { screen: 'main', focus: 'a' } })
    const r = await explore(dev, { name: 'x', keys: RL })
    expect(toOf(r.draft, 'a', 'Right').observed).toBe(1)
    expect(toOf(r.draft, 'b', 'Left').observed).toBe(1)
    expect(r.summary.contradicted).toEqual([])
  })
})
