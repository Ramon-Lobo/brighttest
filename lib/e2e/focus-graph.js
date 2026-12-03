'use strict'
const crypto = require('crypto')
const sg = require('./sgnodes')
const screenMaps = require('./screen-maps')

// Focus graph — a pure model of "which node can focus reach from here with which key". No device, no I/O:
// it reads a parsed sgnodes tree (plus scene-space rectangles from sg.screenBounds) and answers
//   - which nodes can hold focus (candidates) and what each is called (identity),
//   - which screen this is (screenKey), independent of where focus is,
//   - which node a key press is predicted to reach (geometry),
//   - the cheapest route between two nodes over predicted and known edges (planRoute).
// The executor (navigate.js) presses, verifies and re-plans; this module never presses anything.

// Arrow keys in the fixed order that breaks ties between equally good routes, so a run is deterministic.
const KEYS = ['Down', 'Right', 'Up', 'Left']
const VEC = { Down: [0, 1], Right: [1, 0], Up: [0, -1], Left: [-1, 0] }
const OPPOSITE = { Down: 'Up', Up: 'Down', Left: 'Right', Right: 'Left' }

const TOL = 4 // px: a candidate must lie further than this beyond the focused centre along the key
const MAX_STATIC_PRESSES = 8 // drain cap when nothing is known about a composite (a mini keyboard needs 7 Downs)
const DEFAULT_DRAIN = 3 // assumed inner presses before a composite releases focus, when unknown

const FOCUS_WIDGETS = new Set([
  'Button',
  'CheckBox',
  'RadioButton',
  'Keyboard',
  'MiniKeyboard',
  'DynamicKeyboard',
  'DynamicMiniKeyboard',
  'DynamicPinPad',
  'PinPad',
  'VKBGrid',
  'LabelList',
  'MarkupList',
  'CheckList',
  'RadioButtonList',
  'MarkupGrid',
  'RowList',
  'PosterGrid',
  'ZoomRowList',
])
// One focused node while an inner cursor moves: its descendants are not candidates unless seen focused.
const COMPOSITE_SUBTYPES = new Set([
  'Keyboard',
  'MiniKeyboard',
  'VKBGrid',
  'DynamicKeyboard',
  'DynamicMiniKeyboard',
  'DynamicPinPad',
  'PinPad',
  'LabelList',
  'MarkupList',
  'CheckList',
  'RadioButtonList',
  'MarkupGrid',
  'RowList',
  'PosterGrid',
  'ZoomRowList',
])
// These lists only scroll vertically: Left/Right from them are real edges at once.
const VERTICAL_ONLY_SUBTYPES = new Set(['LabelList', 'MarkupList', 'CheckList', 'RadioButtonList'])

// Where an edge came from, best first. Lower rank wins for the same (from, key).
const SOURCE_RANK = { observed: 1, map: 2, reverse: 3, hint: 4, geometry: 5 }
const KNOWN_SOURCES = new Set(['observed', 'map'])

// A usable inner/drain count: a non-negative integer (anything else falls back to the default).
const validCount = (n) => Number.isInteger(n) && n >= 0
const isCompositeSubtype = (subtype) => COMPOSITE_SUBTYPES.has(subtype)
// True when pressing `key` moves the inner cursor of a composite of this subtype (so the edge is a drain).
const isInnerAxis = (subtype, key) =>
  isCompositeSubtype(subtype) && (!VERTICAL_ONLY_SUBTYPES.has(subtype) || key === 'Up' || key === 'Down')

// ---- tree index: identity, visibility, scene-space rectangles --------------------------------------

// Walk the tree once. Returns { records, byNode, scene } where each record is
// { node, parent, order, visible, rect, identity, inComposite }.
function indexTree(roots) {
  const geo = sg.screenBounds(roots)
  const idCount = new Map()
  for (const n of sg.flatten(roots)) if (n.id) idCount.set(n.id, (idCount.get(n.id) || 0) + 1)

  const records = []
  const byNode = new Map()
  let scene = null
  ;(function walk(nodes, parent) {
    const seen = new Map() // subtype -> siblings of that subtype so far
    for (const node of nodes) {
      const n = seen.get(node.subtype) || 0
      seen.set(node.subtype, n + 1)
      const identity =
        node.id && idCount.get(node.id) === 1
          ? `#${node.id}`
          : `${parent ? `${parent.identity}/` : ''}${node.subtype}[${n}]`
      const rec = {
        node,
        parent,
        order: records.length,
        visible: (!parent || parent.visible) && node.visible !== false && node.opacity !== 0,
        rect: geo.get(node) || null,
        identity,
        inComposite: !!parent && (parent.inComposite || isCompositeSubtype(parent.node.subtype)),
      }
      records.push(rec)
      byNode.set(node, rec)
      if (!scene && /Scene$/.test(node.subtype) && rec.rect) scene = rec
      if (node.children.length) walk(node.children, rec)
    }
  })(roots, null)
  return { records, byNode, scene }
}

const isAncestor = (a, b) => {
  for (let p = b.parent; p; p = p.parent) if (p === a) return true
  return false
}

const intersects = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

// The focused record to steer from: the deepest focused node that has geometry (a Scene reports itself
// focused too, with full-screen bounds; the deepest one is the real cursor). When that node sits inside a
// composite (list, grid, keyboard) the composite holds focus and its inner cursor moves, so steer from the
// outermost composite ancestor: drains then apply to it.
function focusedRecord(index) {
  let found = null
  for (const rec of index.records) if (rec.node.focused && rec.rect) found = rec
  if (found) {
    let outer = null
    for (let p = found.parent; p; p = p.parent) if (isCompositeSubtype(p.node.subtype) && p.rect) outer = p
    if (outer) found = outer
  }
  return found
}

// ---- candidates ------------------------------------------------------------------------------------

// Nodes that can hold focus on this screen, in tree order.
//   opts.target    the node being navigated to (always a candidate)
//   opts.observed  Set of identities seen focused earlier in the run on this screen
//   opts.named     Set of identities a screen description names
// Returns [{ identity, node, rect, composite, order }].
function candidates(index, opts = {}) {
  const { target = null, observed = new Set(), named = new Set() } = opts
  const focused = focusedRecord(index)
  const out = []
  const seen = new Set()
  for (const rec of index.records) {
    const { node } = rec
    const isTarget = !!target && node === target
    const isFocused = !!focused && rec === focused
    if (!rec.visible || !rec.rect || !(rec.rect.w > 0 && rec.rect.h > 0)) {
      continue
    }
    if (!isTarget && index.scene && !intersects(rec.rect, index.scene.rect)) continue
    const wasObserved = observed.has(rec.identity)
    if (rec.inComposite && !isTarget && !isFocused && !wasObserved) continue
    const reason =
      node.focusable === true ||
      FOCUS_WIDGETS.has(node.subtype) ||
      isTarget ||
      isFocused ||
      wasObserved ||
      named.has(rec.identity)
    if (!reason || seen.has(rec.identity)) continue
    seen.add(rec.identity)
    out.push({
      identity: rec.identity,
      node,
      rect: rec.rect,
      composite: isCompositeSubtype(node.subtype),
      order: rec.order,
      rec,
    })
  }
  return out
}

// Goal set for a target: the target's identity plus every candidate inside it (a container is reached
// when focus lands on it or on something within it).
function goalSet(index, cands, target) {
  const goals = new Set()
  const rec = index.byNode.get(target)
  if (!rec) return goals
  goals.add(rec.identity)
  for (const c of cands) if (c.rec === rec || isAncestor(rec, c.rec)) goals.add(c.identity)
  return goals
}

// ---- screen key and label --------------------------------------------------------------------------

// History-independent key for the screen: a hash of the ids of every visible node that has an id and
// bounds. Focus position does not change it; opening or closing a panel does.
function screenKey(index) {
  const ids = new Set()
  for (const rec of index.records) if (rec.visible && rec.node.id && rec.node.bounds) ids.add(rec.node.id)
  const digest = crypto
    .createHash('sha1')
    .update([...ids].sort().join('\n'))
    .digest('hex')
  return `S:${digest.slice(0, 12)}`
}

// Human label for messages: the id of the outermost visible id'd ancestor of the focused node below the
// Scene (the focused node itself when it has no such ancestor), else null.
function screenLabel(index) {
  const focused = focusedRecord(index)
  if (!focused) return null
  const chain = []
  for (let r = focused; r; r = r.parent) chain.unshift(r)
  const sceneAt = chain.findIndex((r) => r === index.scene)
  for (const r of chain.slice(sceneAt + 1)) if (r.visible && r.node.id) return r.node.id
  return null
}

// ---- predicted edges -------------------------------------------------------------------------------

// A rect as an interval along key `key`'s direction, so every direction reads like "Right".
function along(rect, key) {
  if (key === 'Right') return [rect.x, rect.x + rect.w]
  if (key === 'Down') return [rect.y, rect.y + rect.h]
  if (key === 'Left') return [-(rect.x + rect.w), -rect.x]
  return [-(rect.y + rect.h), -rect.y]
}
function across(rect, key) {
  return key === 'Right' || key === 'Left' ? [rect.y, rect.y + rect.h] : [rect.x, rect.x + rect.w]
}

// The candidate a `key` press from `from` is predicted to reach, or null. Deterministic: in-beam
// candidates first, then Android FocusFinder's 13*major^2 + minor^2, then smaller minor, then tree order.
function predictTarget(from, key, cands) {
  const p = predictEdge(from, key, cands)
  return p ? p.b : null
}

// Like predictTarget, but also says whether the winner is in the key's beam (overlaps the focused rect on the
// orthogonal axis). An out-of-beam winner is a long shot: the planner counts those as guesses.
function predictEdge(from, key, cands) {
  const [aLo, aHi] = along(from.rect, key)
  const [oLo, oHi] = across(from.rect, key)
  let best = null
  for (const b of cands) {
    if (b === from || isAncestor(from.rec, b.rec) || isAncestor(b.rec, from.rec)) continue
    const [bLo, bHi] = along(b.rect, key)
    if ((bLo + bHi) / 2 <= (aLo + aHi) / 2 + TOL) continue
    if (bLo < aLo) continue
    const [pLo, pHi] = across(b.rect, key)
    const inBeam = pLo < oHi && oLo < pHi
    const major = Math.max(0, bLo - aHi)
    const minor = Math.abs((pLo + pHi) / 2 - (oLo + oHi) / 2)
    const score = 13 * major * major + minor * minor
    const cand = { b, inBeam, score, minor }
    if (
      !best ||
      (inBeam && !best.inBeam) ||
      (inBeam === best.inBeam &&
        (score < best.score ||
          (score === best.score && (minor < best.minor || (minor === best.minor && b.order < best.b.order)))))
    ) {
      best = cand
    }
  }
  return best ? { b: best.b, inBeam: best.inBeam } : null
}

// ---- edges: predicted + known ----------------------------------------------------------------------

// Build the edge list the planner searches.
//   cands       from candidates()
//   opts.known  [{ from, key, to, source, drain? }] facts: `to` is an identity, null (no move) or a string
//               'exit:<screen>' (leaves the screen). Sources: observed | map | hint.
//   opts.composites  { [identity]: { inner: { Key: n }, wrap: [Key] } }
//   opts.complete    true: a complete screen map is recognised; only observed and map edges are kept
//   A known edge may carry `alts` (identities): any of them is an expected result (a map's `to` list).
// Precedence per (from, key): observed > map > reverse of observed > hint > geometry. A known edge whose
// `to` is null or an exit shadows lower sources and is never planned. Returns [{ from, key, to, source,
// presses, cap, drain }] sorted by (from, key order). Unknown edges are absent.
function buildEdges(cands, opts = {}) {
  const { known = [], composites = {}, complete = false } = opts
  const byId = new Map(cands.map((c) => [c.identity, c]))
  const best = new Map() // `${from}|${key}` -> { from, key, to, source, drain }
  const offer = (e) => {
    const k = `${e.from}|${e.key}`
    const cur = best.get(k)
    if (!cur || SOURCE_RANK[e.source] < SOURCE_RANK[cur.source]) best.set(k, e)
    else if (SOURCE_RANK[e.source] === SOURCE_RANK[cur.source] && e.to === cur.to && validCount(e.drain)) {
      // Same fact seen again: keep the largest observed drain.
      if (!validCount(cur.drain) || e.drain > cur.drain) best.set(k, e)
    }
  }
  const knownIn = known.filter((e) => KEYS.includes(e.key) && SOURCE_RANK[e.source])
  for (const e of knownIn) offer(e)
  for (const e of knownIn) {
    if (e.source !== 'observed' || typeof e.to !== 'string' || e.to.startsWith('exit:') || e.to === e.from) continue
    const back = byId.get(e.to)
    if (back && isInnerAxis(back.node.subtype, OPPOSITE[e.key])) continue
    offer({ from: e.to, key: OPPOSITE[e.key], to: e.from, source: 'reverse' })
  }
  for (const a of cands) {
    for (const key of KEYS) {
      const p = predictEdge(a, key, cands)
      if (p) offer({ from: a.identity, key, to: p.b.identity, source: 'geometry', guess: p.inBeam ? 0 : 1 })
    }
  }

  const edges = []
  for (const e of best.values()) {
    if (typeof e.to !== 'string' || e.to.startsWith('exit:') || !byId.has(e.from) || !byId.has(e.to)) continue
    if (complete && !KNOWN_SOURCES.has(e.source)) continue
    const comp = composites[e.from]
    if (comp && Array.isArray(comp.wrap) && comp.wrap.includes(e.key)) continue
    const src = byId.get(e.from)
    const drain = isInnerAxis(src.node.subtype, e.key)
    let presses = 1
    let cap = 1
    if (drain) {
      const mapped = comp && comp.inner && validCount(comp.inner[e.key]) ? comp.inner[e.key] : null
      const inner = mapped !== null ? mapped : validCount(e.drain) ? e.drain : null
      presses = inner !== null ? inner + 1 : DEFAULT_DRAIN + 1
      cap = inner !== null ? inner + 1 : MAX_STATIC_PRESSES
    }
    const edge = { from: e.from, key: e.key, to: e.to, source: e.source, presses, cap, drain, guess: e.guess || 0 }
    if (e.alts) edge.alts = e.alts
    edges.push(edge)
  }
  const order = new Map(cands.map((c, i) => [c.identity, i]))
  edges.sort((x, y) => order.get(x.from) - order.get(y.from) || KEYS.indexOf(x.key) - KEYS.indexOf(y.key))
  return edges
}

// ---- screen maps -----------------------------------------------------------------------------------------------

// The outermost composite a record sits in (or itself): the node that holds focus while an inner cursor moves.
function ownerRec(rec) {
  let out = rec
  for (let p = rec.parent; p; p = p.parent) if (isCompositeSubtype(p.node.subtype) && p.rect) out = p
  return out
}

// A recognised map read against one tree: its edges with refs resolved to records, the identities it names (so they
// are candidates), and its composites by identity. `entry` is { name, file, label, map }. An ambiguous ref throws.
function mapView(entry, index) {
  const map = entry.map
  const one = (ref, pointer) => {
    const hits = screenMaps.resolveRef(map, ref, index)
    if (hits.length > 1) throw screenMaps.ambiguousRef(entry, ref, hits.length, pointer)
    return hits[0] ? ownerRec(hits[0]) : null
  }
  const seen = (r) => screenMaps.resolveRef(map, r, index).length > 0
  const holds = (when) => !when || ((when.present || []).every(seen) && !(when.absent || []).some(seen))
  const named = new Set()
  const picked = new Map() // `${from}|${key}` -> edge item; a conditional edge that holds beats an unconditional one
  map.edges.forEach((edge, i) => {
    if (!holds(edge.when)) return
    const from = one(edge.from, `/edges/${i}/from`)
    if (!from) return
    let to
    if (edge.to === null) to = { kind: 'blocked' }
    else if (!Array.isArray(edge.to) && typeof edge.to === 'object') to = { kind: 'exit', screen: edge.to.screen }
    else {
      const list = Array.isArray(edge.to)
      const refs = list ? edge.to : [edge.to]
      const recs = refs.map((r, j) => one(r, `/edges/${i}/to${list ? `/${j}` : ''}`)).filter(Boolean)
      to = { kind: 'node', refs, recs }
      for (const r of recs) named.add(r.identity)
    }
    named.add(from.identity)
    const item = { i, key: edge.key, from, to, edge, conditional: screenMaps.canonWhen(edge.when) !== null }
    const k = `${from.identity}|${edge.key}`
    const cur = picked.get(k)
    if (!cur || (item.conditional && !cur.conditional)) picked.set(k, item)
  })
  const composites = {}
  for (const ref of Object.keys(map.composites || {})) {
    const rec = one(ref, `/composites/${ref.replace(/~/g, '~0').replace(/\//g, '~1')}`)
    if (rec) {
      named.add(rec.identity)
      composites[rec.identity] = { inner: map.composites[ref].inner, wrap: map.composites[ref].wrap, ref }
    }
  }
  return { entry, edges: [...picked.values()], named, composites, complete: map.complete === true }
}

// The view's edges as `known` entries for buildEdges (source 'map'). An edge whose target is not on screen is left out.
// `cands` (optional): the planned `to` is the first listed node that is a candidate.
function mapKnown(view, cands = null) {
  const out = []
  for (const e of view.edges) {
    const base = { from: e.from.identity, key: e.key, source: 'map' }
    if (e.to.kind === 'blocked') out.push({ ...base, to: null })
    else if (e.to.kind === 'exit') out.push({ ...base, to: `exit:${e.to.screen || '?'}` })
    else if (e.to.recs.length) {
      const alts = e.to.recs.map((r) => r.identity)
      const on = cands ? alts.find((id) => cands.some((c) => c.identity === id)) : null
      out.push({ ...base, to: on || alts[0], ...(alts.length > 1 ? { alts } : {}) })
    }
  }
  return out
}

// What the map says a `key` press from the focused record does, or undefined when it lists nothing for it.
const expectation = (view, focusedRec, key) =>
  view.edges.find((e) => e.key === key && e.from.identity === focusedRec.identity)

// Does focus (identity `focusId`) sit on one of the nodes the refs name in this tree?
function refsFocused(entry, refs, index, focusId) {
  return refs.some((r) => screenMaps.resolveRef(entry.map, r, index).some((rec) => ownerRec(rec).identity === focusId))
}

// How a ref reads in a message: an alias as written, an id as #id.
const refLabel = (map, ref) => (map.nodes && Object.prototype.hasOwnProperty.call(map.nodes, ref) ? ref : `#${ref}`)

// ---- route planning --------------------------------------------------------------------------------

// Cheapest route over `edges` from `start` to any identity in `goals`. Cost tuple, compared in order:
// out-of-beam geometry guesses (so a route of in-beam and known moves wins over a shorter one that bets on long
// shots), presses, edges not observed or from a map, direction changes, then the pressed key sequence by KEYS
// order (`pressesFirst` drops the guesses component: the cheapest route by presses alone). Returns { presses, guesses, route: [edge], keys: [Key] } (keys has one entry per press) or null.
function planRoute({ start, goals, edges, pressesFirst = false }) {
  if (goals.has(start)) return { presses: 0, guesses: 0, route: [], keys: [] }
  const out = new Map()
  for (const e of edges) {
    if (!out.has(e.from)) out.set(e.from, [])
    out.get(e.from).push(e)
  }
  for (const list of out.values()) list.sort((a, b) => KEYS.indexOf(a.key) - KEYS.indexOf(b.key))

  const cmp = (a, b) => {
    if (!pressesFirst && a.guesses !== b.guesses) return a.guesses - b.guesses
    if (a.presses !== b.presses) return a.presses - b.presses
    if (a.unobserved !== b.unobserved) return a.unobserved - b.unobserved
    if (a.turns !== b.turns) return a.turns - b.turns
    const n = Math.min(a.keys.length, b.keys.length)
    for (let i = 0; i < n; i++) {
      const d = KEYS.indexOf(a.keys[i]) - KEYS.indexOf(b.keys[i])
      if (d) return d
    }
    return a.keys.length - b.keys.length
  }
  const stateKey = (node, last) => `${node}\u0000${last || ''}`

  const open = new Map()
  const done = new Set()
  open.set(stateKey(start, null), {
    node: start,
    last: null,
    guesses: 0,
    presses: 0,
    unobserved: 0,
    turns: 0,
    keys: [],
    route: [],
  })
  while (open.size) {
    let cur = null
    for (const [k, l] of open) {
      if (!cur || cmp(l, cur.l) < 0 || (cmp(l, cur.l) === 0 && k < cur.k)) cur = { k, l }
    }
    open.delete(cur.k)
    done.add(cur.k)
    const label = cur.l
    if (goals.has(label.node))
      return { presses: label.presses, guesses: label.guesses, route: label.route, keys: label.keys }
    for (const e of out.get(label.node) || []) {
      const k = stateKey(e.to, e.key)
      if (done.has(k)) continue
      const next = {
        node: e.to,
        last: e.key,
        guesses: label.guesses + (e.guess || 0),
        presses: label.presses + e.presses,
        unobserved: label.unobserved + (KNOWN_SOURCES.has(e.source) ? 0 : 1),
        turns: label.turns + (label.last && label.last !== e.key ? 1 : 0),
        keys: label.keys.concat(Array(e.presses).fill(e.key)),
        route: label.route.concat([e]),
      }
      const old = open.get(k)
      if (!old || cmp(next, old) < 0) open.set(k, next)
    }
  }
  return null
}

module.exports = {
  KEYS,
  OPPOSITE,
  VEC,
  MAX_STATIC_PRESSES,
  FOCUS_WIDGETS,
  COMPOSITE_SUBTYPES,
  isInnerAxis,
  indexTree,
  focusedRecord,
  candidates,
  goalSet,
  screenKey,
  screenLabel,
  predictTarget,
  predictEdge,
  buildEdges,
  planRoute,
  mapView,
  mapKnown,
  expectation,
  refsFocused,
  refLabel,
}
