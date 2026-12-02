'use strict'
const sg = require('./sgnodes')
const sel = require('./select')

// Focus navigator — the "click X" of a D-pad world. Roku has no tap: to act on a node you move focus to
// it with arrow presses, then Select. This is a bounded, deterministic closed loop:
//   read focus + target geometry → press toward the target → settle → re-read → repeat,
// backing off to the orthogonal axis at an edge and giving up (with a clear error) after maxPresses.
//
// It reasons over the parsed sgnodes tree (bounds/translation/focused), so it works on any app whose
// focus is observable there — no app cooperation beyond having focusable nodes.

const TOL = 4 // px: centers within this on an axis are treated as aligned (don't press that axis)

// Composite focus: a keyboard reports ONE focused node (same id, same bounds) while its inner cursor moves
// between keys, so a press that "didn't move" focus may still have moved the cursor. For these subtypes a
// non-moving press is not read as an edge until MAX_STATIC_PRESSES consecutive ones on that axis. 6 covers
// the row/column depth of a standard on-screen keyboard (4-5 rows) plus one; kept small so a true edge
// still fails fast. Ordinary nodes keep the immediate-edge behaviour.
const MAX_STATIC_PRESSES = 6
// Lists are included: a LabelList (or grid) reports ONE focused node while its item cursor moves, so a press
// along the list looks like "focus did not move" until the cursor leaves the list.
const COMPOSITE_SUBTYPES = new Set([
  'Keyboard',
  'MiniKeyboard',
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
// These lists only scroll vertically, so Left/Right from them are real edges at once.
const VERTICAL_ONLY_SUBTYPES = new Set(['LabelList', 'MarkupList', 'CheckList', 'RadioButtonList'])
const isComposite = (n, key) =>
  !!n && COMPOSITE_SUBTYPES.has(n.subtype) && (!VERTICAL_ONLY_SUBTYPES.has(n.subtype) || key === 'Up' || key === 'Down')

const center = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 })
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y)

// The focused node we should steer FROM: the deepest focused node that has geometry. Scenes report the
// Scene itself as focused too (full-screen bounds); the deepest focused-with-bounds is the real cursor.
function focusedNode(roots) {
  const focused = sg.flatten(roots).filter((n) => n.focused && n.bounds)
  return focused.length ? focused[focused.length - 1] : null
}

// True (returns the matched node) if a node matching `selector` — or any descendant of it — holds focus.
function targetFocused(roots, selector) {
  for (const m of sel.matchAll(roots, selector)) {
    if (subtreeFocused(m)) return m
  }
  return null
}
function subtreeFocused(node) {
  return node.focused || node.children.some(subtreeFocused)
}

// Same focus cursor between two reads? Compare by id when present, else by subtype + position.
function sameNode(a, b) {
  if (!a || !b) return false
  if (a.id && b.id) return a.id === b.id
  const ca = center(a.bounds),
    cb = center(b.bounds)
  return a.subtype === b.subtype && Math.abs(ca.x - cb.x) < 1 && Math.abs(ca.y - cb.y) < 1
}

function fail(msg, extra = {}) {
  const e = new Error(msg)
  e.code = 'FOCUS_FAILED'
  Object.assign(e, extra)
  return e
}

// The four arrow keys in a fixed order: the tie-break for equally good candidates, so a run is deterministic.
const KEYS = ['Down', 'Right', 'Up', 'Left']
const VEC = { Down: [0, 1], Right: [1, 0], Up: [0, -1], Left: [-1, 0] }
const OPPOSITE = { Down: 'Up', Up: 'Down', Left: 'Right', Right: 'Left' }

// Stable identity of a focus position across reads: the node id (or subtype) plus its rounded screen-space
// centre, so reusable-component rows that share an id stay distinct.
function keyOf(node, geo) {
  const c = center(geo.get(node) || node.bounds)
  return `${node.id || node.subtype}@${Math.round(c.x)},${Math.round(c.y)}`
}

// Keys to try from a node, best first: the keys that point at the target (larger delta first), then the way
// focus arrived reversed (the cheapest way out of a dead end), then the rest by how well they point at it.
function rankKeys(dx, dy, arrivedBy) {
  const wanted = []
  const preferH = Math.abs(dx) >= Math.abs(dy)
  const h = Math.abs(dx) > TOL ? (dx > 0 ? 'Right' : 'Left') : null
  const v = Math.abs(dy) > TOL ? (dy > 0 ? 'Down' : 'Up') : null
  for (const k of preferH ? [h, v] : [v, h]) if (k) wanted.push(k)
  const rest = KEYS.filter((k) => !wanted.includes(k))
  const score = (k) => dx * VEC[k][0] + dy * VEC[k][1]
  rest.sort((a, b) => score(b) - score(a) || KEYS.indexOf(a) - KEYS.indexOf(b))
  const back = arrivedBy && OPPOSITE[arrivedBy]
  if (back && rest.includes(back)) (rest.splice(rest.indexOf(back), 1), rest.unshift(back))
  return { wanted, order: [...wanted, ...rest] }
}

// Shortest known path (by observed transitions) from `from` to a different visited node that still has an
// untried key. Returns the first key to press, or null when there is none.
function retreatKey(visited, from) {
  const seen = new Set([from])
  let queue = visited.get(from).tried.size ? [...visited.get(from).tried].map(([k, to]) => ({ to, first: k })) : []
  queue = queue.filter((q) => q.to)
  while (queue.length) {
    const next = []
    for (const { to, first } of queue) {
      if (seen.has(to)) continue
      seen.add(to)
      const e = visited.get(to)
      if (!e) continue
      if (KEYS.some((k) => !e.tried.has(k))) return first
      for (const [, t2] of e.tried) if (t2) next.push({ to: t2, first })
    }
    queue = next
  }
  return null
}

// Drive focus onto the first node matching `selector`. Returns { presses }. Throws FOCUS_FAILED with a
// diagnostic message (current focus, presses used) when it can't get there.
//
// Search: from each focus position the navigator presses the keys that point at the target first. It
// records every (position, key) it has tried and where that led. At a dead end (every pointing key was
// tried and did nothing, or led somewhere already left) it tries the remaining keys, starting with the way
// it came, and when a position has none left it retreats along the recorded moves to the nearest visited
// position that has an untried key. A (position, key) pair is not explored twice (retreats replay recorded moves), and the whole walk is
// capped by maxPresses.
async function focusTo(device, selector, { maxPresses = 30, settle } = {}) {
  const describe = sel.describe(selector)
  let tree = await sg.waitForSettle(device, settle)
  if (targetFocused(tree.roots, selector)) return { presses: 0 }

  const target = sel.matchOne(tree.roots, selector)
  if (!target) throw fail(`focus: ${describe} not found on screen`, { selector })
  if (!target.bounds) throw fail(`focus: ${describe} has no bounds — can't navigate to it`, { selector })

  let targetRect = sg.screenBounds(tree.roots).get(target) || target.bounds // last known scene-space rectangle
  let lastDeadEnd = null
  const visited = new Map() // position key → { tried: Map(key → position key | null), arrivedBy }
  const trail = []
  let presses = 0
  let lastDist = Infinity
  let stuck = 0
  const staticPresses = {} // consecutive non-moving presses per key (composite focus only)

  while (presses < maxPresses) {
    const cur = focusedNode(tree.roots)
    if (!cur) {
      // Nothing focused: nudge once to establish a cursor, then reassess.
      await device.keypress('Down')
      presses++
      tree = await sg.waitForSettle(device, settle)
      if (targetFocused(tree.roots, selector)) return { presses }
      if (!focusedNode(tree.roots)) throw fail('focus: nothing is focusable on screen', { selector })
      continue
    }
    const geo = sg.screenBounds(tree.roots)
    // Re-resolve the target each iteration — a scrolling list can move it under the cursor. If it is gone
    // from the tree, keep steering at the last scene-space rectangle it had.
    const found = sel.matchOne(tree.roots, selector)
    if (found && geo.get(found)) targetRect = geo.get(found)
    const c = center(geo.get(cur) || cur.bounds),
      t = center(targetRect)
    const dx = t.x - c.x,
      dy = t.y - c.y

    const curKey = keyOf(cur, geo)
    if (!visited.has(curKey)) visited.set(curKey, { tried: new Map(), arrivedBy: null })
    const entry = visited.get(curKey)
    const { wanted, order } = rankKeys(dx, dy, entry.arrivedBy)

    let key = order.find((k) => !entry.tried.has(k))
    let retreating = false
    if (!key) {
      key = retreatKey(visited, curKey)
      retreating = true
    }
    if (!key) {
      const where = `${cur.subtype}#${cur.id || '?'}`
      const path = trail.length ? `; keys pressed: ${trail.join(', ')}` : ''
      if (!wanted.length) {
        throw fail(
          `focus: ${describe} is aligned with focus but never received it after ${presses} press(es) ` +
            `(focused: ${where}; no untried key left on any visited node${path})`,
          { selector },
        )
      }
      throw fail(
        `focus: reached an edge without focusing ${describe} after ${presses} press(es) ` +
          `(focused: ${where}; no untried key left on any visited node${path})`,
        { selector },
      )
    }

    await device.keypress(key)
    presses++
    trail.push(key)
    tree = await sg.waitForSettle(device, settle)
    if (targetFocused(tree.roots, selector)) return { presses }

    const next = focusedNode(tree.roots)
    const nextGeo = next ? sg.screenBounds(tree.roots) : null
    const nextKey = next ? keyOf(next, nextGeo) : null
    if (!next || nextKey === curKey) {
      // Focus didn't move. A composite may have moved its inner cursor: press on, up to the cap.
      if (!retreating && wanted.includes(key) && isComposite(cur, key)) {
        staticPresses[key] = (staticPresses[key] || 0) + 1
        if (staticPresses[key] < MAX_STATIC_PRESSES) continue
      }
      staticPresses[key] = 0
      entry.tried.set(key, null)
      lastDeadEnd = `${cur.subtype}#${cur.id || '?'}`
      continue
    }

    // Focus moved: record the transition.
    staticPresses[key] = 0
    entry.tried.set(key, nextKey)
    if (!visited.has(nextKey)) visited.set(nextKey, { tried: new Map(), arrivedBy: key })

    // Convergence: only presses that point at the target count; exploring or retreating resets the guard.
    if (retreating || !wanted.includes(key)) {
      lastDist = Infinity
      stuck = 0
      continue
    }
    const nt = sel.matchOne(tree.roots, selector)
    const nd = distance(center(nextGeo.get(next) || next.bounds), center((nt && nextGeo.get(nt)) || targetRect))
    stuck = nd >= lastDist ? stuck + 1 : 0
    lastDist = nd
    if (stuck >= 3) {
      throw fail(
        `focus: not converging on ${describe} (distance stopped decreasing) after ${presses} press(es) ` +
          `(focused: ${next.subtype}#${next.id || '?'})`,
        { selector },
      )
    }
  }
  throw fail(
    `focus: gave up after ${maxPresses} presses without focusing ${describe}` +
      ` (keys pressed: ${trail.join(', ')}${lastDeadEnd ? `; last dead end: ${lastDeadEnd}` : ''})`,
    { selector },
  )
}

module.exports = { focusTo, focusedNode, targetFocused, subtreeFocused, sameNode, center, distance }
