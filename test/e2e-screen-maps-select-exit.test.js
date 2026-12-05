import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { focusTo } from '../lib/e2e/navigate.js'
import { parseTree } from '../lib/e2e/sgnodes.js'
import { indexTree } from '../lib/e2e/focus-graph.js'
import { recognize, loadLibrary } from '../lib/e2e/screen-maps.js'

const FAST = { settle: { intervalMs: 0, stableReads: 2, timeoutMs: 200 } }
const IDS = ['a', 'b', 'c']

// Three buttons in a column; Down and Up step through them, any other key does nothing.
function makeColumn() {
  const state = { focus: 'a', keys: [] }
  return {
    state,
    async keypress(key) {
      state.keys.push(key)
      const i = IDS.indexOf(state.focus)
      if (key === 'Down' && i < IDS.length - 1) state.focus = IDS[i + 1]
      if (key === 'Up' && i > 0) state.focus = IDS[i - 1]
      return 200
    },
    async ecpGet() {
      const kids = IDS.map(
        (id, i) =>
          `<Button name="${id}" bounds="{100, ${100 + i * 100}, 200, 60}"${id === state.focus ? ' focused="true"' : ''} />`,
      ).join('')
      return {
        status: 200,
        text: `<sgnodes><All_Nodes node-count="4"><Default name="" /><Scene name="root" bounds="{0, 0, 1920, 1080}">${kids}</Scene></All_Nodes><status>OK</status></sgnodes>`,
      }
    },
  }
}

const withSelectExit = (extra = []) => ({
  name: 'column',
  file: '/project/flows/screens/column.screen.json',
  label: 'flows/screens/column.screen.json',
  map: {
    schema: 'brighttest-screen/v1',
    name: 'column',
    match: { present: ['a', 'b', 'c'] },
    edges: [
      { from: 'a', key: 'Select', to: { screen: 'about-screen' } },
      { from: 'b', key: 'Select', to: { screen: 'about-screen' } },
      { from: 'c', key: 'Select', to: { screen: 'about-screen' } },
      ...extra,
    ],
  },
})

describe('screen maps with a Select exit', () => {
  let root
  afterEach(() => root && fs.rmSync(root, { recursive: true, force: true }))

  it('the on-screen planner never presses Select, with or without other edges', async () => {
    for (const extra of [[], [{ from: 'a', key: 'Down', to: 'b' }]]) {
      const d = makeColumn()
      const r = await focusTo(d, { id: 'c' }, { ...FAST, screens: [withSelectExit(extra)] })
      expect(r.screen.label).toBe('column') // the map was recognised, so its Select exits were in play
      expect(d.state.keys).toEqual(['Down', 'Down'])
      expect(d.state.keys).not.toContain('Select')
      expect(r.route.map((e) => e.key)).toEqual(['Down', 'Down'])
      expect(r.route.every((e) => ['Up', 'Down', 'Left', 'Right'].includes(e.key))).toBe(true)
    }
  })

  it('is recognised and loads from a library like any other map', async () => {
    const entry = withSelectExit()
    const index = indexTree(parseTree((await makeColumn().ecpGet()).text).roots)
    expect(recognize([entry], index).entry.name).toBe('column')
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-select-'))
    fs.mkdirSync(path.join(root, 'flows', 'screens'), { recursive: true })
    fs.writeFileSync(path.join(root, 'flows', 'screens', 'column.screen.json'), JSON.stringify(entry.map))
    const lib = loadLibrary(['flows/screens'], { root })
    expect(lib.findings).toEqual([])
    expect(lib.maps.map((m) => m.name)).toEqual(['column'])
  })
})
