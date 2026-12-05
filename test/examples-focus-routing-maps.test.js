import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { parseTree } from '../lib/e2e/sgnodes.js'
import { indexTree } from '../lib/e2e/focus-graph.js'
import { recognize, loadLibrary } from '../lib/e2e/screen-maps.js'
import { loadFlow, collectFlowFiles } from '../lib/e2e/flow.js'

// The screen maps and flows shipped with examples/focus-routing-app load offline, every edge ref names a line of the
// component source that defines it, and each fixture screen is recognised by exactly one map.
const APP = path.join(import.meta.dirname, '..', 'examples', 'focus-routing-app')
const SCREENS = path.join(APP, 'flows', 'screens')
const lib = loadLibrary(['flows/screens'], { root: APP })

const COMPONENT = {
  'flat-panel': 'FlatPanel',
  'nested-panel': 'NestedPanel',
  lists: 'ListsScreen',
  keyboard: 'KeyboardScreen',
  memory: 'MemoryScreen',
}

describe('focus-routing-app screen maps', () => {
  it('loads the whole library without findings', () => {
    expect(lib.findings).toEqual([])
    expect(lib.warnings || []).toEqual([])
    expect(lib.maps.map((m) => m.name)).toEqual(
      expect.arrayContaining(['flat-panel', 'nested-panel', 'lists', 'keyboard', 'memory']),
    )
  })

  it('gives every edge a ref to a source line that defines it', () => {
    for (const { map } of lib.maps) {
      for (const e of map.edges) {
        expect(e.ref, `${map.name} ${e.from} ${e.key}`).toMatch(/^components\/[A-Za-z]+\.brs:\d+$/)
        const [file, line] = e.ref.split(':')
        const text = fs.readFileSync(path.join(APP, file), 'utf8').split('\n')[Number(line) - 1]
        expect(text, `${map.name} ${e.from} ${e.key}`).toBeTruthy()
        if (e.to !== null && typeof e.to !== 'object') {
          // a non-null edge is a table entry
          expect(text).toContain(`${e.from}: "${e.to}"`)
        }
        if (Array.isArray(e.to)) expect(text).toContain(`${e.from}: "@row"`)
      }
    }
  })

  it('marks the panel and memory maps complete and the lists and keyboard maps partial', () => {
    const by = Object.fromEntries(lib.maps.map((m) => [m.name, m.map]))
    for (const n of ['flat-panel', 'nested-panel', 'memory']) expect(by[n].complete).toBe(true)
    for (const n of ['lists', 'keyboard']) expect(by[n].complete).toBeFalsy()
  })

  it('recognises each fixture screen by exactly one map', () => {
    for (const [name, comp] of Object.entries(COMPONENT)) {
      const xml = fs.readFileSync(path.join(APP, 'components', `${comp}.xml`), 'utf8')
      const nodes = [...xml.matchAll(/<(\w+)\s+id="(\w+)"/g)]
        .filter(([, tag]) => !['field', 'script'].includes(tag))
        .map(
          ([, tag, id]) => `<${tag === 'LayoutGroup' ? 'LayoutGroup' : tag} name="${id}" bounds="{0, 0, 100, 60}" />`,
        )
        .join('')
      const tree = `<sgnodes><All_Nodes node-count="9"><Default name="" /><Scene name="root" bounds="{0, 0, 1920, 1080}">${nodes}</Scene></All_Nodes><status>OK</status></sgnodes>`
      const r = recognize(lib.maps, indexTree(parseTree(tree).roots))
      expect(r.entry && r.entry.name, name).toBe(name)
      expect(r.others, name).toEqual([])
    }
  })

  it('loads every flow of the example', () => {
    const files = collectFlowFiles([path.join(APP, 'flows')])
    expect(files.length).toBeGreaterThanOrEqual(13)
    for (const f of files) expect(() => loadFlow(f), f).not.toThrow()
    expect(fs.existsSync(SCREENS)).toBe(true)
  })
})
