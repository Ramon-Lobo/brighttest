'use strict'
const sg = require('./sgnodes')
const sel = require('./select')
const fg = require('./focus-graph')
const screenMaps = require('./screen-maps')
const routeDraft = require('./route-draft')

// Focus navigator — the "click X" of a D-pad world. Roku has no tap: to act on a node you move focus to
// it with arrow presses, then Select. This is a bounded, deterministic closed loop:
//   read the settled tree → plan the cheapest route over the focus graph (focus-graph.js) → press ONE key →
//   settle → re-read → compare with the plan (match: continue; mismatch: record it and re-plan),
// exploring (untried key, else retreat along recorded moves) when no route is known, and giving up (with a
// clear error) when the route cannot fit in maxPresses. Every press is followed by a settled read.
//
// It reasons over the parsed sgnodes tree (bounds/translation/focused), so it works on any app whose
// focus is observable there — no app cooperation beyond having focusable nodes.

const TOL = 4 // px: centers within this on an axis are treated as aligned (don't press that axis)

// Lower bound on the presses a route takes: a drain of unknown depth (its cap differs from its estimate) counts as
// one press. `known` is true when every edge is observed or from a map, so the bound is exact.
function routeBound(route) {
  let presses = 0
  let known = true
  for (const e of route) {
    presses += optimistic(e).presses
    if (e.source !== 'observed' && e.source !== 'map') known = false
  }
  return { presses, known }
}
const optimistic = (e) => (e.drain && e.cap !== e.presses ? { ...e, presses: 1 } : e)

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

const esc = (s) => String(s).replace(/~/g, '~0').replace(/\//g, '~1')

// Screen map drift: does the press just verified contradict the recognised map? `d` is what was known when the key
// was pressed ({ entry, view, expect, from, fromLabel, key, innerAxis }); `now` is the tree read after it. Returns
// { pointer, text } describing the contradiction, or null when the result agrees with the map or the map is silent.
function driftOf(d, now) {
  const { entry, view, expect, key } = d
  const { index, curId, count, edge, nextName, screens = [], screenKey: newKey, prevKey } = now
  const map = entry.map
  const here = `${d.fromLabel} + ${key}`
  const still = screenMaps.matchesMap(entry, index)
  if (still && !curId) return null
  const stayed = still && curId === d.from
  const where = curId || 'nothing'
  const comp = view.composites[d.from]
  const inner = comp && comp.inner && Number.isInteger(comp.inner[key]) ? comp.inner[key] : null
  if (comp && Array.isArray(comp.wrap) && comp.wrap.includes(key) && !stayed) {
    return {
      pointer: `/composites/${esc(comp.ref)}`,
      text: `${here}: ${d.fromLabel} wraps on ${key}, so focus should stay in it, but ${still ? `focus moved to ${where}` : 'focus left the screen'}`,
    }
  }
  if (stayed && d.innerAxis) {
    // The inner cursor moves out of sight: only a drain longer than the map allows contradicts it.
    if (inner !== null && edge && edge.drain && count >= inner + 1) {
      return {
        pointer: `/composites/${esc(comp.ref)}`,
        text: `${here} should leave ${d.fromLabel} within ${inner + 1} presses (inner ${inner}), but focus was still on it after ${count}`,
      }
    }
    return null
  }
  if (!expect) return null
  const pointer = `/edges/${expect.i}`
  const to = expect.to
  const outcome = !still ? 'focus left the screen' : stayed ? 'focus did not move' : `focus moved to ${where}`
  if (to.kind === 'node') {
    if (still && fg.refsFocused(entry, to.refs, index, curId)) return null
    const names = to.refs.map((r) => fg.refLabel(map, r)).join(' or ')
    return { pointer, text: `${here} should focus ${names}, but ${outcome}` }
  }
  if (to.kind === 'blocked') return stayed ? null : { pointer, text: `${here} should not move focus, but ${outcome}` }
  // exit: focus leaves for another screen (a named one, when the new screen is mapped too). An overlay keeps the old
  // map's nodes visible, so the old map can still match: a named exit counts when that screen's map matches the new
  // tree; an exit with no name, or one whose map the flow does not carry, counts when the screen key changed. Otherwise a map that still matches is drift.
  if (still && !stayed) {
    const named = to.screen ? screens.find((e) => e.name === to.screen) : null
    if (named) {
      if (screenMaps.matchesMap(named, index)) return null
    } else if (newKey !== prevKey) return null // no name, or a map this flow does not carry
  }
  if (still)
    return { pointer, text: `${here} should leave the screen${to.screen ? ` for "${to.screen}"` : ''}, but ${outcome}` }
  if (to.screen && nextName && nextName !== to.screen) {
    return { pointer, text: `${here} should open screen "${to.screen}", but opened screen "${nextName}"` }
  }
  return null
}

// Drive focus onto the first node matching `selector`. Returns { presses, route, screen }: `route` has one
// entry per key pressed ({ from, key, to, source, drain? }, `to` is the focus identity read after the press,
// `source` is geometry | observed | reverse | explore) and `screen` is { key, label } of the screen the walk
// started on. Throws FOCUS_FAILED with a diagnostic message when it can't get there.
//
// Planning: candidates and identities come from the focus graph; the cheapest route over predicted and
// observed moves is followed one verified press at a time. A press that lands where the plan said continues the
// plan; any other result is recorded (so the same move is not predicted again) and the route is re-planned from
// the real position. With no route, one explore step is taken: the key pointing most at the target that was not
// tried from this position, else the first key of a retreat along recorded moves to a position with an untried
// key. A press that leaves the screen with the target gone is undone with the opposite key. maxPresses counts
// every press (planned, explore, retreat and undo).
//
// `facts` ({ partition, unitId }, optional) shares what presses did across the flows of one run. It only seeds the
// plan: a fact predicts a press, the press is still verified by a settled read, and the result is recorded back.
// Without it the walk uses geometry alone, exactly as before.
//
// `screens` (optional) are the screen maps this flow may use (entries of { name, file, label, map }). Every tree read
// is matched against them (first match wins); a recognised map feeds its edges to the planner above geometry and
// below what the run has observed, and a press whose result contradicts it throws ROUTE_DRIFT.
//
// `trace` (optional, from route-draft.createTrace) collects the screens read and each verified press, so the walk can
// be turned into a draft screen map afterwards. It only observes: the walk is the same with or without it.
/**
 * @param {*} device
 * @param {*} selector
 * @param {{ maxPresses?: number, settle?: *, facts?: { partition: *, unitId: string }, screens?: any[], trace?: *}} [options]
 */
async function focusTo(device, selector, { maxPresses = 30, settle, facts: shared, screens = [], trace } = {}) {
  const describe = sel.describe(selector)
  let tree = await sg.waitForSettle(device, settle)
  const startIndex = fg.indexTree(tree.roots)
  const startMap = screens.length ? screenMaps.recognize(screens, startIndex).entry : null
  const screen = {
    key: fg.screenKey(startIndex),
    label: startMap ? startMap.name : fg.screenLabel(startIndex),
  }
  if (targetFocused(tree.roots, selector)) return { presses: 0, route: [], screen }

  const target0 = sel.matchOne(tree.roots, selector)
  if (!target0) throw fail(`focus: ${describe} not found on screen`, { selector })
  if (!target0.bounds) throw fail(`focus: ${describe} has no bounds — can't navigate to it`, { selector })

  let ghost = null // last known identity + scene-space rectangle of the target (it can scroll out of the tree)
  const observedIds = new Set()
  const facts = new Map() // `${from}|${key}` -> { from, key, to, source: 'observed', drain? } (this call only)
  const visited = new Map() // identity -> { tried: Map(key -> identity | null), arrivedBy }
  const route = []
  const trail = []
  let presses = 0
  let lastDeadEnd = null
  let pending = null // { edges, i, count }: the plan being followed
  let last = null // the press awaiting its verifying read

  const record = (from, key, to, drain, screenKey) => {
    const fact = { from, key, to, source: 'observed' }
    if (Number.isInteger(drain) && drain >= 0) fact.drain = drain
    if (shared && screenKey) {
      const hasDrain = fact.drain !== undefined && to !== null
      shared.partition.record(shared.unitId, screenKey, from, key, hasDrain ? { to, presses: fact.drain } : to)
    }
    facts.set(`${from}|${key}`, fact)
    const entry = visited.get(from)
    if (entry) entry.tried.set(key, to)
  }
  let mapNote = '' // names the recognised map and any other that matched, for failure messages
  const failMap = (msg) => fail(msg + mapNote, { selector })
  const gaveUp = (note = '') =>
    failMap(
      `focus: gave up after ${maxPresses} presses without focusing ${describe}` +
        ` (keys pressed: ${trail.join(', ')}${lastDeadEnd ? `; last dead end: ${lastDeadEnd}` : ''}${note})`,
    )

  for (;;) {
    // ---- read ----
    const index = fg.indexTree(tree.roots)
    const recog = screens.length ? screenMaps.recognize(screens, index) : null
    const view = recog && recog.entry ? fg.mapView(recog.entry, index) : null
    mapNote = view
      ? ` [screen map "${view.entry.name}"${recog.others.length ? `; also matched: ${recog.others.map((e) => e.name).join(', ')}` : ''}]`
      : ''
    const found = sel.matchOne(tree.roots, selector)
    const foundRec = found ? index.byNode.get(found) : null
    if (foundRec && foundRec.rect) ghost = { identity: foundRec.identity, rect: foundRec.rect }
    const curRec = fg.focusedRecord(index)
    const curId = curRec ? curRec.identity : null
    const screenKey = fg.screenKey(index)
    if (trace) routeDraft.noteRead(trace, index, screenKey, fg.screenLabel(index))
    if (curId) {
      observedIds.add(curId)
      if (!visited.has(curId)) visited.set(curId, { tried: new Map(), arrivedBy: null })
    }

    // ---- verify the last press ----
    if (last) {
      const lp = last
      last = null
      route[lp.ri].to = curId
      if (lp.drift) {
        const bad = driftOf(lp.drift, {
          index,
          curId,
          count: lp.count,
          edge: lp.edge,
          nextName: recog && recog.entry ? recog.entry.name : null,
          screens,
          screenKey,
          prevKey: lp.screenKey,
        })
        if (bad && !lp.reread) {
          // A slow settle can show the tree before the press took effect: read once more before calling it drift.
          lp.reread = true
          last = lp
          tree = await sg.waitForSettle(device, settle)
          continue
        }
        if (bad) {
          const e = lp.drift.entry
          const err = fail(
            `focus: screen map drift in ${screenMaps.labelPath(e.label)} ${bad.pointer} (screen "${e.name}"):\n${bad.text} ` +
              `(press ${lp.ri + 1} of the route to ${describe}).\n` +
              'Update the entry, re-learn the screen (e2e screens learn --update), or remove it.',
            { selector, retryable: false },
          )
          err.code = 'ROUTE_DRIFT'
          throw err
        }
      }
      if (curId && !visited.has(curId)) visited.set(curId, { tried: new Map(), arrivedBy: null })
      if (trace) routeDraft.noteStep(trace, lp, curId, screenKey)
      const reached = targetFocused(tree.roots, selector)
      const left = !found && screenKey !== lp.screenKey && (!curId || !lp.candIds.has(curId))
      if (lp.undo) {
        // The opposite press: did the screen come back?
        if (!reached && !found && screenKey !== lp.undo.origKey) {
          throw fail(
            `focus: pressing ${lp.undo.key} on ${lp.undo.from} left the screen and ${lp.key} did not bring it back`,
            { selector },
          )
        }
        record(lp.undo.from, lp.undo.key, `exit:${lp.undo.leftKey}`, undefined, lp.undo.origKey)
        const entry = visited.get(lp.undo.from)
        if (entry) entry.tried.set(lp.undo.key, null)
        pending = null
      } else if (!left && !reached) {
        const edge = lp.edge
        if (edge && (curId === edge.to || (edge.alts && edge.alts.includes(curId)))) {
          record(lp.from, lp.key, curId, edge.drain ? lp.count - 1 : undefined, lp.screenKey)
          pending.i++
          pending.count = 0
          // A map's `to` list allows several nodes; landing on another than the plan used re-plans from there.
          if (pending.i >= pending.edges.length || curId !== edge.to) pending = null
        } else if (edge && edge.drain && curId === lp.from && lp.count < edge.cap) {
          // still inside the list or keyboard: keep draining
        } else {
          pending = null
          if (curId && curId !== lp.from) {
            record(lp.from, lp.key, curId, undefined, lp.screenKey)
            const arrived = visited.get(curId)
            if (arrived && !arrived.arrivedBy) arrived.arrivedBy = lp.key
          } else {
            record(lp.from, lp.key, null, undefined, lp.screenKey)
            lastDeadEnd = lp.fromLabel
          }
        }
      } else {
        pending = null
        if (reached && curId && curId !== lp.from) record(lp.from, lp.key, curId, undefined, lp.screenKey)
      }
      if (reached) return { presses, route, screen }
      if (left && !lp.undo) {
        if (presses >= maxPresses) throw gaveUp(`; left screen ${lp.screenLabel || lp.from}; not returned`)
        const key = fg.OPPOSITE[lp.key]
        await device.keypress(key)
        presses++
        trail.push(key)
        route.push({ from: curId, key, to: null, source: 'reverse' })
        last = {
          ri: route.length - 1,
          from: curId,
          key,
          screenKey,
          candIds: new Set(),
          undo: { from: lp.from, key: lp.key, origKey: lp.screenKey, leftKey: screenKey },
        }
        tree = await sg.waitForSettle(device, settle)
        continue
      }
    } else if (targetFocused(tree.roots, selector)) {
      return { presses, route, screen }
    }
    if (presses >= maxPresses) throw gaveUp()

    // ---- nothing focused: nudge once to establish a cursor ----
    if (!curRec) {
      await device.keypress('Down')
      presses++
      trail.push('Down')
      route.push({ from: null, key: 'Down', to: null, source: 'explore' })
      tree = await sg.waitForSettle(device, settle)
      const idx = fg.indexTree(tree.roots)
      if (!targetFocused(tree.roots, selector) && !fg.focusedRecord(idx)) {
        throw fail('focus: nothing is focusable on screen', { selector })
      }
      route[route.length - 1].to = fg.focusedRecord(idx) ? fg.focusedRecord(idx).identity : null
      continue
    }

    // ---- plan ----
    const cands = fg.candidates(index, {
      target: found && foundRec && foundRec.rect ? found : null,
      observed: observedIds,
      named: view ? view.named : new Set(),
    })
    let goals
    if (found && foundRec && foundRec.rect) goals = fg.goalSet(index, cands, found)
    else if (ghost) {
      // The target left the tree (scrolled away): keep steering at where it last was.
      cands.push({
        identity: ghost.identity,
        node: { subtype: 'Ghost', children: [] },
        rect: ghost.rect,
        composite: false,
        order: Infinity,
        rec: { parent: null },
      })
      goals = new Set([ghost.identity])
    } else goals = new Set()

    // A plan was built against one map's edges; when the press opened a screen with another map, plan again.
    const mapName = view ? view.entry.name : null
    if (pending && pending.map !== mapName) pending = null
    if (!pending) {
      // The store adds what other presses saw. A stored drain count depends on where the list cursor happened to be,
      // so the planner gets it as unknown: a stored fact steers the destination and never inflates the cost, and
      // a walk passes or fails the same with or without it. This call's own drain counts stay exact. Own results
      // are listed first, which is mostly redundant: they are also written to the store, and a differing result
      // makes that fact unstable (left out here). A subflow that launches another app still records into the
      // parent's app partition, by design.
      const stored = shared
        ? shared.partition.known(shared.unitId, screenKey).edges.map((e) => ({ ...e, drain: null }))
        : []
      const edges = fg.buildEdges(cands, {
        known: [...facts.values(), ...stored, ...(view ? fg.mapKnown(view, cands) : [])],
        composites: view ? view.composites : {},
        complete: !!view && view.complete,
      })
      let plan = fg.planRoute({ start: curId, goals, edges })
      if (plan && plan.route.length) {
        const left = maxPresses - presses
        if (routeBound(plan.route).presses > left) {
          // The route with the fewest long shots does not fit the budget. Take the cheapest route by presses
          // (an unknown drain counts as one press); refuse up front only when every edge on it is known.
          const cheap = fg.planRoute({ start: curId, goals, edges: edges.map(optimistic), pressesFirst: true })
          const bound = routeBound(cheap.route)
          if (bound.presses > left && bound.known) {
            throw failMap(
              `focus: ${describe} needs ${bound.presses} press(es) from ${curId} but only ${left} of maxPresses ${maxPresses} are left`,
            )
          }
          plan = cheap
        }
        pending = { edges: plan.route, i: 0, count: 0, map: mapName }
      }
    }

    let key
    let source
    let edge = null
    if (pending) {
      edge = pending.edges[pending.i]
      key = edge.key
      source = edge.source
      pending.count++
    } else {
      // ---- explore: untried key pointing at the target, else retreat along recorded moves ----
      if (view && view.complete) {
        throw failMap(
          `focus: no route to ${describe} from ${curId} on screen "${view.entry.name}": its map is complete and lists none`,
        )
      }
      const entry = visited.get(curId)
      const c = center(curRec.rect)
      const t = ghost ? center(ghost.rect) : c
      const { wanted, order } = rankKeys(t.x - c.x, t.y - c.y, entry.arrivedBy)
      key = order.find((k) => !entry.tried.has(k))
      source = 'explore'
      if (!key) {
        key = retreatKey(visited, curId)
        source = 'observed'
      }
      if (!key) {
        const where = `${curRec.node.subtype}#${curRec.node.id || '?'}`
        const path = trail.length ? `; keys pressed: ${trail.join(', ')}` : ''
        if (!wanted.length) {
          throw failMap(
            `focus: ${describe} is aligned with focus but never received it after ${presses} press(es) ` +
              `(focused: ${where}; no untried key left on any visited node${path})`,
          )
        }
        throw failMap(
          `focus: reached an edge without focusing ${describe} after ${presses} press(es) ` +
            `(focused: ${where}; no untried key left on any visited node${path})`,
        )
      }
    }

    // ---- press one key, then verify (top of the loop) ----
    await device.keypress(key)
    presses++
    trail.push(key)
    const entryRoute = { from: curId, key, to: null, source }
    if (edge && edge.drain) entryRoute.drain = true
    route.push(entryRoute)
    last = {
      ri: route.length - 1,
      from: curId,
      screenLabel: fg.screenLabel(index),
      fromLabel: `${curRec.node.subtype}#${curRec.node.id || '?'}`,
      key,
      screenKey,
      candIds: new Set(cands.map((x) => x.identity)),
      edge,
      count: pending ? pending.count : 1,
      drift: view
        ? {
            entry: view.entry,
            view,
            expect: fg.expectation(view, curRec, key),
            from: curId,
            fromLabel: `${curRec.node.id ? `#${curRec.node.id}` : curId}`,
            key,
            innerAxis: fg.isInnerAxis(curRec.node.subtype, key),
          }
        : null,
    }
    tree = await sg.waitForSettle(device, settle)
  }
}

module.exports = { focusTo, routeBound, focusedNode, targetFocused, subtreeFocused, sameNode, center, distance }
