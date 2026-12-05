import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { focusTo } from '../lib/e2e/navigate.js'

const require = createRequire(import.meta.url)
const sm = require('../lib/e2e/screen-maps')

// Ground truth for the settings panel of examples/focus-routing-app, read from the component source:
// FlatPanel.xml and NestedPanel.xml (the twelve focusable nodes), PanelKeys.brs (the four routing tables in
// init, and onKeyEvent, which moves focus only when a table has an entry for the focused node) and Routing.brs
// (the table lookup). "toggle" is a 3-item list that keeps Up and Down for its own items and hands them to the
// panel only at its first and last item, so its panel edges are Down to saveC and Up to saveB. The default
// variant is modelled: the drift field (Down from saveB skips the toggle) is off.
const SRC = 'components/PanelKeys.brs'
const TABLES = {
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
const TABLE_LINE = { Down: 9, Up: 10, Right: 11, Left: 12 }
const NODES = [
  'saveA',
  'fieldA',
  'saveB',
  'fieldB',
  'toggle',
  'saveC',
  'fieldC',
  'apply',
  'clear1',
  'clear2',
  'clear3',
  'clear4',
]
const KEYS = ['Up', 'Down', 'Left', 'Right']
const REACHABLE = KEYS.flatMap((key) => Object.entries(TABLES[key]).map(([from, to]) => ({ from, key, to })))
const BLOCKED = KEYS.flatMap((key) => NODES.filter((from) => !TABLES[key][from]).map((from) => ({ from, key })))

// What the skill teaches: arrow edges only, every one with a ref to the defining line, complete once every exit is listed.
const writtenMap = () => ({
  schema: 'brighttest-screen/v1',
  name: 'settings-menu',
  description: 'Settings panel with a toggle list',
  provenance: { author: 'agent', createdFrom: SRC, date: '2026-12-04' },
  match: { present: ['saveA', 'toggle', 'apply', 'clear1'] },
  composites: { toggle: { inner: { Down: 2, Up: 2 } } },
  complete: true,
  edges: REACHABLE.map((e) => ({ ...e, ref: `${SRC}:${TABLE_LINE[e.key]}` })),
})

// A capture draft as `e2e screens learn` writes it: observed counts, no refs, no aliases, not complete.
const draftMap = () => ({
  schema: 'brighttest-screen/v1',
  name: 'settings-menu',
  provenance: { author: 'capture', tool: 'learn' },
  match: { present: ['saveA', 'toggle', 'apply', 'clear1'] },
  composites: { toggle: { inner: { Down: 2, Up: 2 } } },
  complete: false,
  edges: REACHABLE.map((e) => ({ ...e, observed: 1 })),
})
// The reviewer's allowed changes: a ref per edge, an alias, and complete.
const reviewed = (draft) => ({
  ...draft,
  nodes: { settingsList: { id: 'toggle', subtype: 'LabelList' } },
  match: { present: ['saveA', 'settingsList', 'apply', 'clear1'] },
  complete: true,
  edges: draft.edges.map((e) => ({ ...e, ref: `${SRC}:${TABLE_LINE[e.key]}` })),
})

function resolve(map, id) {
  return (map.nodes && map.nodes[id] && map.nodes[id].id) || id
}
const read = (file) => fs.readFileSync(path.resolve(__dirname, '..', 'examples', 'focus-routing-app', file), 'utf8')

// The eval checks: `screens check` in-process, a ref on every edge that names the line defining it, and no edge
// outside the ground truth (a null edge must be a blocked key).
function evaluate(map) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-eval-'))
  try {
    fs.writeFileSync(path.join(dir, `${map.name}.screen.json`), JSON.stringify(map, null, 2))
    const check = sm.checkPaths([dir], { cwd: dir })
    const edges = map.edges || []
    const noRef = edges.filter((e) => !e.ref)
    const badRef = edges.filter((e) => {
      if (!e.ref) return false
      const [file, line] = e.ref.split(':')
      const text = fs.existsSync(path.resolve(__dirname, '..', 'examples', 'focus-routing-app', file))
        ? read(file).split('\n')[Number(line) - 1] || ''
        : ''
      return e.to && typeof e.to === 'string'
        ? !text.includes(`${resolve(map, e.from)}: "${resolve(map, e.to)}"`)
        : false
    })
    const outside = edges.filter((e) => {
      const from = resolve(map, e.from)
      if (e.to === null) return !BLOCKED.some((b) => b.from === from && b.key === e.key)
      return typeof e.to !== 'string' || TABLES[e.key][from] !== resolve(map, e.to)
    })
    return {
      check,
      noRef,
      badRef,
      outside,
      ok: !check.errors.length && !noRef.length && !badRef.length && !outside.length,
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

describe('ground truth table', () => {
  it('lists 25 reachable edges and 23 blocked keys, and agrees with the component source', () => {
    expect(REACHABLE).toHaveLength(25)
    expect(BLOCKED).toHaveLength(23)
    expect(REACHABLE.length + BLOCKED.length).toBe(NODES.length * KEYS.length)
    const src = read(SRC)
    for (const e of REACHABLE) expect(src.split('\n')[TABLE_LINE[e.key] - 1]).toContain(`${e.from}: "${e.to}"`)
    for (const id of NODES) expect(read('components/FlatPanel.xml')).toContain(`id="${id}"`)
  })
})

describe('skill-shaped map against the ground truth', () => {
  it('passes check, has a ref on every edge, and lists nothing outside the table', () => {
    const r = evaluate(writtenMap())
    expect(r.check.errors).toEqual([])
    expect(r.check.maps).toBe(1)
    expect(r.noRef).toEqual([])
    expect(r.badRef).toEqual([])
    expect(r.outside).toEqual([])
    expect(r.ok).toBe(true)
  })

  it('fails when an edge is invented, moved or pointed at the wrong line', () => {
    const base = writtenMap()
    const invented = evaluate({
      ...base,
      edges: [...base.edges, { from: 'saveA', key: 'Up', to: 'apply', ref: `${SRC}:10` }],
    })
    expect(invented.outside).toHaveLength(1)
    expect(invented.ok).toBe(false)
    const wrongTarget = evaluate({
      ...base,
      edges: base.edges.map((e) => (e.from === 'saveB' && e.key === 'Down' ? { ...e, to: 'saveC' } : e)),
    })
    expect(wrongTarget.outside).toHaveLength(1)
    expect(wrongTarget.ok).toBe(false)
    const blockedNull = evaluate({
      ...base,
      edges: [...base.edges, { from: 'fieldA', key: 'Down', to: null, ref: `${SRC}:9` }],
    })
    expect(blockedNull.ok).toBe(true)
    const nullOnReachable = evaluate({
      ...base,
      edges: base.edges.map((e) => (e.from === 'apply' && e.key === 'Down' ? { ...e, to: null } : e)),
    })
    expect(nullOnReachable.outside).toHaveLength(1)
    const badLine = evaluate({ ...base, edges: base.edges.map((e) => ({ ...e, ref: `${SRC}:1` })) })
    expect(badLine.badRef).toHaveLength(25)
    expect(badLine.ok).toBe(false)
  })

  it('fails check itself for a duplicate edge with a different target', () => {
    const base = writtenMap()
    const r = evaluate({
      ...base,
      edges: [...base.edges, { from: 'saveA', key: 'Down', to: 'apply', ref: `${SRC}:9` }],
    })
    expect(r.check.errors.length).toBeGreaterThan(0)
    expect(r.ok).toBe(false)
  })
})

// A fake panel behind the real sgnodes parser, settle loop and route planner. It moves only by the ground truth.
const FAST = { settle: { intervalMs: 0, stableReads: 2, timeoutMs: 200 } }
const BOX = {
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
    const [x, y, w] = BOX[id]
    return `<Button name="${id}" bounds="{${x + 100}, ${y + 200}, ${w}, 60}"${state.focus === id ? ' focused="true"' : ''} />`
  }
  return {
    state,
    async keypress(key) {
      state.keys.push(key)
      if (state.focus === 'toggle') {
        if (key === 'Down' && state.item < 2) return (state.item++, 200)
        if (key === 'Up' && state.item > 0) return (state.item--, 200)
      }
      const to = TABLES[key] && TABLES[key][state.focus]
      if (to) {
        if (to === 'toggle') state.item = key === 'Down' ? 0 : 2
        state.focus = to
      }
      return 200
    },
    async ecpGet() {
      const list = `<LabelList name="toggle" bounds="{100, 400, 400, 150}"${state.focus === 'toggle' ? ' focused="true"' : ''} />`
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
const entry = (map) => ({
  name: map.name,
  file: `/project/flows/screens/${map.name}.screen.json`,
  label: `flows/screens/${map.name}.screen.json`,
  map,
})

describe('planner with the written map', () => {
  it('reaches the last clear button in 10 presses, all from the map', async () => {
    const d = makePanel()
    const r = await focusTo(d, { id: 'clear4' }, { ...FAST, screens: [entry(writtenMap())] })
    expect(r.presses).toBe(10)
    expect(r.route.every((e) => e.source === 'map')).toBe(true)
    expect(d.state.focus).toBe('clear4')
    expect(d.state.keys.join(',')).toBe('Down,Down,Down,Down,Down,Down,Down,Right,Right,Right')
  })

  it('reviewed draft also routes in 10 presses', async () => {
    const d = makePanel()
    const r = await focusTo(d, { id: 'clear4' }, { ...FAST, screens: [entry(reviewed(draftMap()))] })
    expect(r.presses).toBe(10)
    expect(d.state.focus).toBe('clear4')
  })
})

describe('capture draft to reviewed map', () => {
  it('the draft is valid but warns it was not reviewed, and lacks refs', () => {
    const r = evaluate(draftMap())
    expect(r.check.errors).toEqual([])
    expect(r.check.warnings.map((w) => w.rule)).toEqual(['W3'])
    expect(r.noRef).toHaveLength(25)
    expect(r.ok).toBe(false)
  })

  it('adding only refs, an alias and complete makes it pass', () => {
    const draft = draftMap()
    const done = reviewed(draft)
    const strip = ({ nodes, complete, edges, match, ...rest }) => ({
      rest,
      edges: edges.map(({ ref, ...e }) => e),
      match: { ...match, present: match.present.map((p) => (nodes && nodes[p] ? nodes[p].id : p)) },
    })
    expect(strip(done)).toEqual(strip(draft))
    const r = evaluate(done)
    expect(r.check.errors).toEqual([])
    expect(r.check.warnings).toEqual([])
    expect(r.ok).toBe(true)
  })

  it('a draft with one ref missing still fails', () => {
    const done = reviewed(draftMap())
    const r = evaluate({
      ...done,
      edges: done.edges.map((e, i) => (i === 7 ? { from: e.from, key: e.key, to: e.to, observed: 1 } : e)),
    })
    expect(r.check.errors).toEqual([])
    expect(r.noRef).toHaveLength(1)
    expect(r.ok).toBe(false)
  })
})
