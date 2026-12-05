'use strict'

// Screen graph: a pure model of the named exits between screen maps. No device, no I/O.
// An entry is a loaded map as screen-maps.loadLibrary returns it: { name, label, map }. Keys are reported as written;
// whether an exit may be used, and what its `when` means, is the caller's decision (see planScreens `usable`).

const DEFAULT_MAX_HOPS = 8

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k)

/**
 * Named exits per map: Map(name -> [{ to, from, key, when, pointer, label }]), in edge order. Every map has a key, in
 * list order, even with no exits. Edges whose `to` is not `{ screen: <name> }` (refs, lists, null, `{ screen: null }`)
 * are not exits. `pointer` is the edge's JSON pointer in its file.
 */
function exitGraph(entries) {
  const graph = new Map()
  for (const entry of entries || []) {
    const exits = []
    const edges = entry.map && Array.isArray(entry.map.edges) ? entry.map.edges : []
    edges.forEach((e, i) => {
      if (!isObj(e) || !isObj(e.to) || typeof e.to.screen !== 'string') return
      exits.push({
        to: e.to.screen,
        from: e.from,
        key: e.key,
        when: e.when,
        pointer: `/edges/${i}`,
        label: entry.label,
      })
    })
    graph.set(entry.name, exits)
  }
  return graph
}

// The id a selector asks for, when it is exactly { id: <string> }; else null.
function idOf(selector) {
  if (!isObj(selector)) return null
  const keys = Object.keys(selector)
  return keys.length === 1 && keys[0] === 'id' && typeof selector.id === 'string' ? selector.id : null
}

/** Node ids a map names, resolving `nodes` aliases (an alias that is not exactly { id } names no id by itself). */
function namedIds(map) {
  const nodes = isObj(map.nodes) ? map.nodes : {}
  const ids = new Set()
  const ref = (r) => {
    if (typeof r !== 'string') return
    if (has(nodes, r)) {
      const id = idOf(nodes[r])
      if (id !== null) ids.add(id)
    } else ids.add(r)
  }
  const m = isObj(map.match) ? map.match : {}
  for (const r of Array.isArray(m.present) ? m.present : []) ref(r)
  for (const r of Array.isArray(m.absent) ? m.absent : []) ref(r)
  if (m.focusWithin !== undefined) ref(m.focusWithin)
  for (const e of Array.isArray(map.edges) ? map.edges : []) {
    if (!isObj(e)) continue
    ref(e.from)
    if (Array.isArray(e.to)) e.to.forEach(ref)
    else ref(e.to)
  }
  if (isObj(map.composites)) for (const k of Object.keys(map.composites)) ref(k)
  for (const k of Object.keys(nodes)) {
    const id = idOf(nodes[k])
    if (id !== null) ids.add(id)
  }
  return ids
}

/**
 * The names of the maps that name an `{ id: X }` selector, in list order. A map names X through a node id in
 * `match.present`, `match.absent` or `focusWithin`, an edge `from`, a node `to`, a `composites` key, or a `nodes` alias
 * whose selector is `{ id: X }`. Any other selector returns [].
 */
function targetScreens(entries, selector) {
  const id = idOf(selector)
  if (id === null) return []
  return (entries || []).filter((e) => e.map && namedIds(e.map).has(id)).map((e) => e.name)
}

/**
 * The shortest route of named exits from screen `from` to screen `to`: [{ name, exit }] (`name` is the map the exit
 * leaves), [] when they are the same screen, null when there is none within `maxHops` exits. Ties between routes of
 * equal length: the route with fewer Select exits comes first, then edge order alone decides, compared exit by
 * exit from the first (map list order never does, because each hop leaves one map).
 * `usable(exit, name)` decides which exits may be taken (default: all); it is called once per exit to a screen in the
 * library, in list order (exits to unknown screens are skipped before it is asked).
 */
function planScreens(graph, from, to, { usable = () => true, maxHops = DEFAULT_MAX_HOPS } = {}) {
  if (from === to) return graph.has(from) ? [] : null
  if (!graph.has(from) || !graph.has(to)) return null
  const order = [...graph.keys()]
  const live = new Map() // name -> [{ exit, index }] usable exits to known screens
  const back = new Map() // name -> [name] screens with a live exit into it
  for (const name of order) {
    const list = []
    graph.get(name).forEach((exit, index) => {
      if (!graph.has(exit.to) || !usable(exit, name)) return
      list.push({ exit, index })
      if (!back.has(exit.to)) back.set(exit.to, [])
      back.get(exit.to).push(name)
    })
    live.set(name, list)
  }
  // distance to `to`, searched backwards so every screen on a shortest route has its remaining hop count
  const dist = new Map([[to, 0]])
  let layer = [to]
  for (let d = 1; d <= maxHops && layer.length && !dist.has(from); d++) {
    const next = []
    for (const name of layer)
      for (const src of back.get(name) || []) {
        if (dist.has(src)) continue
        dist.set(src, d)
        next.push(src)
      }
    layer = next
  }
  if (!dist.has(from)) return null
  // fewest Select exits among the shortest routes from each screen (a Select exit counts 1)
  const selects = new Map([[to, 0]])
  for (const [name] of [...dist].sort((a, b) => a[1] - b[1])) {
    if (name === to) continue
    let best = Infinity
    for (const x of live.get(name)) {
      if (dist.get(x.exit.to) !== dist.get(name) - 1) continue
      best = Math.min(best, (x.exit.key === 'Select' ? 1 : 0) + selects.get(x.exit.to))
    }
    selects.set(name, best)
  }
  const route = []
  let at = from
  while (at !== to) {
    const left = dist.get(at)
    const pick = live
      .get(at)
      .find(
        (x) =>
          dist.get(x.exit.to) === left - 1 &&
          (x.exit.key === 'Select' ? 1 : 0) + selects.get(x.exit.to) === selects.get(at),
      )
    route.push({ name: at, exit: pick.exit })
    at = pick.exit.to
  }
  return route
}

module.exports = { exitGraph, targetScreens, planScreens, DEFAULT_MAX_HOPS }
