import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { buildTree } = require('./fixtures/fake-roku/bodies.js')
const load = () => import('../lib/studio/web/src/lib/hierarchyrows.js')

// The large-tree-6k scenario's node model, as the flat DFS list Studio's tree store holds.
function flat6k() {
  const root = buildTree('large-6k', 'agent')
  const nodes = []
  const walk = (n, depth, path) => {
    nodes.push({ path, depth, subtype: n.type, id: n.attrs.name })
    n.children.forEach((c, i) => walk(c, depth + 1, `${path}/${i}`))
  }
  walk(root, 0, '0')
  return nodes
}

describe('hierarchy rows', () => {
  it('renders at most a window of rows plus overscan for the 6k tree', async () => {
    const { kidFlags, flattenVisible, windowRange, ROW_H, OVERSCAN } = await load()
    const nodes = flat6k()
    expect(nodes.length).toBe(6000)
    const rows = flattenVisible(nodes, kidFlags(nodes), {})
    const viewH = 600
    const { start, end } = windowRange({ scrollTop: 0, viewportH: viewH, total: rows.length })
    expect(start).toBe(0)
    expect(end - start).toBeLessThanOrEqual(Math.ceil(viewH / ROW_H) + 2 * OVERSCAN)
    expect(end - start).toBeLessThan(nodes.length / 50)
  })

  it('starts subtrees at the collapse depth collapsed, hiding their descendants', async () => {
    const { kidFlags, flattenVisible, COLLAPSE_DEPTH } = await load()
    const nodes = flat6k()
    const rows = flattenVisible(nodes, kidFlags(nodes), {})
    expect(rows.length).toBeLessThan(nodes.length)
    expect(Math.max(...rows.map((r) => r.depth))).toBe(COLLAPSE_DEPTH)
    const closed = rows.filter((r) => r.kids && r.depth === COLLAPSE_DEPTH)
    expect(closed.length).toBeGreaterThan(0)
    expect(closed.every((r) => r.collapsed)).toBe(true)
  })

  it('clicking a collapsed branch reveals its children', async () => {
    const { kidFlags, flattenVisible, isCollapsed } = await load()
    const nodes = flat6k()
    const hasKids = kidFlags(nodes)
    const before = flattenVisible(nodes, hasKids, {})
    const target = before.find((r) => r.collapsed)
    expect(isCollapsed(target.node, {})).toBe(true)
    const after = flattenVisible(nodes, hasKids, { [target.node.path]: false })
    expect(after.length - before.length).toBeGreaterThan(0)
    const at = after.findIndex((r) => r.node.path === target.node.path)
    expect(after[at + 1].node.path.startsWith(`${target.node.path}/`)).toBe(true)
    expect(after[at + 1].depth).toBe(target.depth + 1)
  })

  it('scrolling moves the window while the rendered count stays bounded', async () => {
    const { kidFlags, flattenVisible, windowRange, ROW_H } = await load()
    const nodes = flat6k()
    const rows = flattenVisible(nodes, kidFlags(nodes), {})
    const a = windowRange({ scrollTop: 0, viewportH: 600, total: rows.length })
    const b = windowRange({ scrollTop: 500 * ROW_H, viewportH: 600, total: rows.length })
    expect(b.start).toBeGreaterThan(a.start)
    expect(b.end - b.start).toBeLessThanOrEqual(a.end - a.start + 6)
    const bottom = windowRange({ scrollTop: 1e9, viewportH: 600, total: rows.length })
    expect(bottom.end).toBe(rows.length)
    expect(bottom.end - bottom.start).toBeLessThanOrEqual(a.end - a.start)
  })

  it('expands every ancestor of a path and keeps a node without kids a leaf', async () => {
    const { expandAncestors, kidFlags } = await load()
    expect(expandAncestors('0/3/2', { x: true })).toEqual({ x: true, '0': false, '0/3': false })
    expect(kidFlags([{ depth: 0 }, { depth: 1 }, { depth: 1 }])).toEqual([true, false, false])
  })
})
