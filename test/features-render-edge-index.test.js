import { describe, it, expect, beforeAll } from 'vitest'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { buildGraph } = require('../lib/features/graph')
const { suggest } = require('../lib/features/cluster')
const { buildSkeleton } = require('../lib/features/digest')
const render = require('../lib/features/render')
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const APP = path.join(ROOT, 'examples', 'feature-tree-app')
const FIXED = {
  version: '0.0.0-test',
  ci: { systems: [], nodeVersions: [], nodeOk: null, selfHosted: false, runsBrighttest: false },
  assess: { path: 'brownfield', blockers: [] },
}

describe('report edge index', () => {
  let graph
  let skeleton
  beforeAll(async () => {
    graph = await buildGraph(APP)
    skeleton = buildSkeleton(graph, suggest(graph))
  })

  it('walks the edge list once per report, however many features there are', () => {
    expect(skeleton.features.length).toBeGreaterThan(1)
    let walks = 0
    class SpyEdges extends Array {
      [Symbol.iterator]() {
        walks++
        return super[Symbol.iterator]()
      }
    }
    const spied = { ...graph, edges: SpyEdges.from(graph.edges) }
    walks = 0
    const out = render.renderReport(skeleton, spied, FIXED)
    expect(walks).toBe(1)
    // the rendered output is the same as with a plain array
    expect(out.html).toBe(render.renderReport(skeleton, graph, FIXED).html)
  })
})
