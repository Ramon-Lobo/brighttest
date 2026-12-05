'use strict'
const fs = require('fs')
const path = require('path')
const maps = require('./screen-maps')

// Route draft: turns the focus moves a run walked into draft screen maps (one per screen seen). A walk only
// shows part of a screen, so the result is a starting point for review: it is never marked complete.
//
//   const trace = createTrace()
//   await focusTo(device, selector, { trace })            // navigate.js fills the trace as it verifies presses
//   const { drafts, summary } = buildDraft(trace)         // pure: no device, no files
//   const out = writeDrafts(drafts, dir)                  // never replaces a file that exists
//
// A trace is { screens: Map(screenKey -> { label, ids }), steps: [{ screenKey, from, key, to, toScreenKey }] }.
// `ids` are the ids of the visible nodes that have bounds (the same facts the screen key hashes), and a step is
// one verified press: the focus identity before and after, and the screen key before and after.

const KEY_RANK = { Up: 0, Down: 1, Left: 2, Right: 3 }
const UNSAFE = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_REF = 100
const MAX_NAME = 48
const MAX_PRESENT = 50
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

function createTrace() {
  return { screens: new Map(), steps: [] }
}

// Called by the navigator after every settled read. `index` is a focus-graph index.
function noteRead(trace, index, screenKey, label) {
  if (trace.screens.has(screenKey)) return
  const ids = new Set()
  for (const rec of index.records) if (rec.visible && rec.node.id && rec.node.bounds) ids.add(rec.node.id)
  trace.screens.set(screenKey, { label: label || null, ids: [...ids].sort(cmp) })
}

// Called by the navigator once a press is verified. A press that only moved an inner cursor inside a list
// (the plan is still draining it) is not a result yet and is not noted.
function noteStep(trace, press, to, toScreenKey) {
  if (!(press.key in KEY_RANK)) return // drafts are arrow-only: a Select exit is written by hand, never recorded
  const e = press.edge
  if (e && e.drain && to === press.from && press.count < e.cap) return
  trace.steps.push({ screenKey: press.screenKey, from: press.from, key: press.key, to, toScreenKey })
}

// The map ref for a node identity: its id when it is a plain `#id` and a legal ref, else null.
function refOf(identity) {
  if (typeof identity !== 'string' || !identity.startsWith('#') || identity.includes('/')) return null
  const id = identity.slice(1)
  return id.length >= 1 && id.length <= MAX_REF && !UNSAFE.has(id) ? id : null
}

function slug(label, key) {
  const s = String(label || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_NAME)
    .replace(/-+$/g, '')
  const name = s || `screen-${String(key).replace(/^S:/, '').slice(0, 6).toLowerCase()}`
  return WINDOWS_RESERVED.test(name) ? `${name}-screen` : name // a file named con.screen.json is unusable on Windows
}

// Screens that can be drafted, in screen-key order (so the names do not depend on which device or flow read a screen
// first), with unique names.
function nameScreens(trace) {
  const used = new Set()
  const out = new Map()
  for (const [key, s] of [...trace.screens].sort((a, b) => cmp(a[0], b[0]))) {
    if (!s.ids.length) continue
    const base = slug(s.label, key)
    let name = base
    for (let n = 2; used.has(name); n++) {
      const suffix = `-${n}`
      name = base.slice(0, MAX_NAME - suffix.length) + suffix
    }
    used.add(name)
    out.set(key, { name, ids: s.ids })
  }
  return out
}

/**
 * Build one draft screen map per screen seen. Pure. Returns { drafts, summary }; each draft is
 * { name, file, map, validation }. `summary` counts what was left out: `unnamed` (a press from or to a node with no
 * usable id), `unclear` (focus left no node on the same screen), `conflicts` (the same press gave different results;
 * the first result is kept), `noMatch` (screens with no node ids to match on). `complete` is always false.
 */
function buildDraft(trace) {
  const named = nameScreens(trace)
  const summary = {
    screens: 0,
    edges: 0,
    steps: trace.steps.length,
    unnamed: 0,
    unclear: 0,
    conflicts: 0,
    noMatch: trace.screens.size - named.size,
    complete: false,
  }
  const edges = new Map() // screenKey -> Map(from|key -> edge)
  for (const k of named.keys()) edges.set(k, new Map())
  for (const st of trace.steps) {
    if (!(st.key in KEY_RANK)) continue
    const own = edges.get(st.screenKey)
    if (!own) continue
    const from = refOf(st.from)
    if (!from) {
      summary.unnamed++
      continue
    }
    let to
    if (st.toScreenKey !== st.screenKey) {
      const target = named.get(st.toScreenKey)
      to = { screen: target ? target.name : null }
    } else if (st.to === st.from) {
      to = null
    } else if (st.to === null || st.to === undefined) {
      summary.unclear++
      continue
    } else {
      to = refOf(st.to)
      if (!to) {
        summary.unnamed++
        continue
      }
    }
    const id = `${from}|${st.key}`
    const seen = own.get(id)
    const text = JSON.stringify(to)
    if (!seen) own.set(id, { from, key: st.key, to, observed: 1, text })
    else if (seen.text === text) seen.observed++
    else summary.conflicts++
  }
  const drafts = []
  for (const [key, s] of named) {
    const list = [...edges.get(key).values()]
      .sort((a, b) => cmp(a.from, b.from) || KEY_RANK[a.key] - KEY_RANK[b.key])
      .map((e) => ({ from: e.from, key: e.key, to: e.to, observed: e.observed }))
    const map = {
      schema: maps.SCHEMA_ID,
      name: s.name,
      provenance: { author: 'capture', createdFrom: 'the focus moves of one run (draft: review before use)' },
      match: { present: s.ids.slice(0, MAX_PRESENT) },
      complete: false,
      edges: list,
    }
    summary.screens++
    summary.edges += list.length
    drafts.push({ name: s.name, file: s.name + maps.FILE_SUFFIX, map, validation: maps.validateMap(map) })
  }
  return { drafts, summary }
}

/**
 * Write each valid draft to `<dir>/<name>.screen.json`. A file that already exists is never replaced (it may be a
 * reviewed map): it is listed in `refused`. Invalid drafts are listed in `invalid`. Returns
 * { written, refused, invalid, lines, reasons } where `taken` is a set of names already used in the library (refused too) and `lines` is a short summary for the run output.
 */
function writeDrafts(drafts, dir, taken = new Set()) {
  const written = []
  const refused = []
  const invalid = []
  const reasons = new Map()
  for (const d of drafts) {
    const file = path.join(dir, d.file)
    if (taken.has(d.name)) {
      refused.push(file)
      reasons.set(file, 'name already used by a map in the screen library')
      continue
    }
    if (!d.validation.ok) {
      invalid.push(file)
      continue
    }
    fs.mkdirSync(dir, { recursive: true })
    try {
      fs.writeFileSync(file, maps.serialize(d.map), { flag: 'wx' })
      written.push(file)
    } catch (e) {
      if (e && e.code === 'EEXIST') refused.push(file)
      else throw e
    }
  }
  const lines = [
    ...written.map((f) => `wrote draft ${f}`),
    ...refused.map(
      (f) => `not written: ${f} ${reasons.get(f) || 'already exists (an existing map is never overwritten)'}`,
    ),
    ...invalid.map((f) => `not written: the draft for ${f} is invalid`),
  ]
  return { written, refused, invalid, lines, reasons }
}

module.exports = { createTrace, noteRead, noteStep, buildDraft, writeDrafts, refOf }
