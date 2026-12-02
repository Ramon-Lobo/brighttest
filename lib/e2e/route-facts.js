'use strict'

// Route facts: what focus presses did during this run, shared between flows. A pure in-memory store:
// no device, no I/O. It only records the results of presses the executor already verified; a later flow
// reads them as a hint about which key reaches which node, and still verifies every press itself.
//
//   const facts = new RouteFacts()                    // one per run
//   const part = facts.partition(host, appId)         // flows on the same device and app share one
//   part.record(unitId, screenKey, fromId, key, result)
//   part.lookup(unitId, screenKey, fromId, key)       // { to, rank, drainMax } | undefined
//   part.known(unitId, screenKey)                     // { edges, observed, contradicted } for the planner
//
// `key` is Up, Down, Left or Right. `result` is an identity string, null (the press moved nothing) or
// 'exit:<screenKey>' (focus left the screen). A drain (a press that moved an inner cursor) passes
// { to, presses } instead; `presses` counts the inner-cursor presses and excludes the press that leaves
// (the planner adds one: its edge cost is presses + 1).
//
// Rank: 'observed' when the current unit saw the fact, or when it is confirmed. Confirmed means seen at
// least twice with one result and never contradicted; two sightings inside a single flow therefore
// already confirm the fact for other flows. 'hint' is a fact seen once, by one other unit.
// 'unstable' is a fact whose result changed: the newest result is kept, but it is never confirmed again.
// Planners treat an unstable fact like geometry (they ignore its `to`); the executor can still shadow
// the edge within the unit that saw the contradiction, so a mispredicted press is not repeated until
// the press budget runs out. Facts of other screens are dormant, never deleted. Nothing expires.

const SEP = '\u0000'

function hasOwn(obj, name) {
  return Object.prototype.hasOwnProperty.call(obj, name)
}

function checkTo(to) {
  if (to === '') throw new TypeError('route fact result must not be an empty string')
  if (to.includes(SEP)) throw new TypeError('route fact result must not contain a NUL character')
  if (to.startsWith('exit:') && to.length === 'exit:'.length) {
    throw new TypeError('route fact result exit: needs a screen key')
  }
  return to
}

// Accepts an identity string, null, or { to, presses }. A missing result is a caller bug, not "no move".
function normalizeResult(result) {
  if (result === undefined) throw new TypeError('route fact record needs a result (identity, null or exit:<screenKey>)')
  if (result === null) return { to: null, presses: null }
  if (typeof result === 'string') return { to: checkTo(result), presses: null }
  if (typeof result === 'object' && hasOwn(result, 'to')) {
    const { to, presses } = result
    if (to !== null && typeof to !== 'string') throw new TypeError('route fact result.to must be a string or null')
    if (to !== null) checkTo(to)
    if (presses !== undefined && presses !== null && !(Number.isInteger(presses) && presses >= 0)) {
      throw new TypeError('route fact result.presses must be a non-negative integer')
    }
    return { to, presses: presses === undefined ? null : presses }
  }
  throw new TypeError('route fact result must be an identity string, null, or { to, presses }')
}

function requireText(name, value) {
  if (typeof value !== 'string' || value === '') throw new TypeError(`route fact ${name} must be a non-empty string`)
  if (value.includes(SEP)) throw new TypeError(`route fact ${name} must not contain a NUL character`)
  return value
}

const KEYS = ['Down', 'Right', 'Up', 'Left'] // the order focus-graph breaks ties in
const SOURCE = { observed: 'observed', hint: 'hint' }

function requireKey(key) {
  if (!KEYS.includes(key)) throw new TypeError('route fact key must be Up, Down, Left or Right')
  return key
}

class Partition {
  constructor() {
    this._facts = new Map() // `${screenKey}|${fromId}|${key}` -> fact
  }

  _id(screenKey, fromId, key) {
    requireText('screenKey', screenKey)
    requireText('fromId', fromId)
    requireKey(key)
    return [screenKey, fromId, key].join(SEP)
  }

  record(unitId, screenKey, fromId, key, result) {
    requireText('unitId', unitId)
    const id = this._id(screenKey, fromId, key)
    const { to, presses } = normalizeResult(result)
    const fact = this._facts.get(id)
    if (!fact) {
      this._facts.set(id, { to, count: 1, units: new Set([unitId]), unstable: false, drainMax: presses })
      return
    }
    if (presses !== null && (fact.drainMax === null || presses > fact.drainMax)) fact.drainMax = presses
    if (fact.to === to) {
      fact.count += 1
      fact.units.add(unitId)
      return
    }
    // Contradiction: keep the newest result, restart the evidence, and never trust this key again.
    fact.to = to
    fact.count = 1
    fact.units = new Set([unitId])
    fact.unstable = true
  }

  lookup(unitId, screenKey, fromId, key) {
    requireText('unitId', unitId)
    const fact = this._facts.get(this._id(screenKey, fromId, key))
    if (!fact) return undefined
    return { to: fact.to, rank: this._rank(fact, unitId), drainMax: fact.drainMax }
  }

  _rank(fact, unitId) {
    if (fact.unstable) return 'unstable'
    return fact.units.has(unitId) || fact.count >= 2 ? 'observed' : 'hint'
  }

  // What the executor feeds the planner for one screen, in focus-graph's shapes, sorted for determinism:
  //   edges        [{ from, key, to, source, drain }] for stable facts (source observed | hint)
  //   observed     identities seen focused on this screen earlier in the run
  //   contradicted [{ from, key }] keys whose result changed; the executor shadows them in this unit
  known(unitId, screenKey) {
    requireText('unitId', unitId)
    requireText('screenKey', screenKey)
    const prefix = screenKey + SEP
    const edges = []
    const contradicted = []
    const observed = new Set()
    for (const [id, fact] of this._facts) {
      if (!id.startsWith(prefix)) continue
      const [, from, key] = id.split(SEP)
      observed.add(from)
      if (typeof fact.to === 'string' && !fact.to.startsWith('exit:')) observed.add(fact.to)
      if (fact.unstable) {
        contradicted.push({ from, key })
        continue
      }
      edges.push({ from, key, to: fact.to, source: SOURCE[this._rank(fact, unitId)], drain: fact.drainMax })
    }
    const order = (a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : KEYS.indexOf(a.key) - KEYS.indexOf(b.key))
    return { edges: edges.sort(order), observed: [...observed].sort(), contradicted: contradicted.sort(order) }
  }

  get size() {
    return this._facts.size
  }

  // Plain, sorted copy of every fact (for tests and debugging).
  snapshot() {
    return [...this._facts.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, f]) => ({
        id: id.split(SEP).join('|'),
        to: f.to,
        count: f.count,
        units: [...f.units].sort(),
        unstable: f.unstable,
        drainMax: f.drainMax,
      }))
  }
}

class RouteFacts {
  constructor() {
    this._partitions = new Map()
  }

  partition(host, appId) {
    requireText('host', host)
    requireText('appId', appId)
    const id = host + SEP + appId
    let p = this._partitions.get(id)
    if (!p) {
      p = new Partition()
      this._partitions.set(id, p)
    }
    return p
  }
}

module.exports = { RouteFacts, Partition }
