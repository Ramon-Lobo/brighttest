'use strict'
// Testability for the feature graph: the purity fixed point over `calls` (rule U1/U2) and the testability rule table
// (U1 U2 S0 S1 S2 F1-F6 T1 D1-D5 X1 E1-E3). Pure functions of plain data; no file or process access.
//
//   computePurity(fns) -> Map id -> { pure, why[], clock }
//   classify(ctx)      -> Map nodeId -> { primary{class,rule,at?,needs[]}, alsoNeeds[], uncertainty[], notes[], evidence }
//
// The output is a prediction (evidence 'rule'); a device claim never comes from rules alone: no node gets the
// class `device` as its primary class.

const CLASS_ORDER = ['headless-unit', 'headless-scene', 'headless-fixtures', 'device', 'e2e']
// A node no rule classified keeps the explicit class `unknown`; it ranks after every lane, so it is never the cheapest.
const PRIMARY_CLASSES = [...CLASS_ORDER, 'unknown']
function classRank(c) {
  const i = PRIMARY_CLASSES.indexOf(c)
  if (i < 0) throw new Error(`unknown testability class: ${c}`)
  return i
}
const NEED_ORDER = ['F5', 'F4', 'F1', 'F6', 'S2']
const PLATFORM = new Set([
  'rodeviceinfo',
  'roappinfo',
  'roinput',
  'roaudioguide',
  'rohdmistatus',
  'rocecstatus',
  'roappmanager',
  'rosystemlog',
])
const lc = (s) => String(s || '').toLowerCase()
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const atLine = (at) => {
  const m = /:(\d+)$/.exec(at || '')
  return m ? Number(m[1]) : 0
}
const atCmp = (a, b) => cmp((a || '').replace(/:\d+$/, ''), (b || '').replace(/:\d+$/, '')) || atLine(a) - atLine(b)

// ---- purity -------------------------------------------------------------------------------------------------------
// fns: Map id -> { why: [local reasons the function is not pure], clock: bool (reads the clock), calls: [{ name, ids[] }] }
// A call lists every candidate callee (more than one when the call is ambiguous); all of them must be pure. Greatest fixed
// point: every function starts pure and loses purity when a reason or an impure callee shows up, so two functions that
// call each other and are otherwise pure are both pure, and one impure member makes the whole cycle impure.
function computePurity(fns) {
  const pure = new Map()
  const why = new Map()
  const clock = new Map()
  for (const [id, f] of fns) {
    pure.set(id, f.why.length === 0)
    why.set(id, new Set(f.why))
    clock.set(id, !!f.clock)
  }
  let changed = true
  while (changed) {
    changed = false
    for (const [id, f] of fns) {
      for (const c of f.calls) {
        const bad = c.ids.length === 0 || c.ids.some((x) => !pure.get(x))
        const reason = `calls impure ${c.name}`
        if (bad && !why.get(id).has(reason)) {
          why.get(id).add(reason)
          pure.set(id, false)
          changed = true
        }
      }
    }
  }
  changed = true
  while (changed) {
    changed = false
    for (const [id, f] of fns) {
      if (!pure.get(id) || clock.get(id)) continue
      if (f.calls.some((c) => c.ids.some((x) => clock.get(x)))) {
        clock.set(id, true)
        changed = true
      }
    }
  }
  const out = new Map()
  for (const [id] of fns)
    out.set(id, { pure: pure.get(id), why: [...why.get(id)].sort(), clock: pure.get(id) && clock.get(id) })
  return out
}

// ---- rules --------------------------------------------------------------------------------------------------------
function newRec() {
  return { needs: [], also: [], unc: [], notes: [] }
}
const first = (arr) => arr.slice().sort((a, b) => atCmp(a.at, b.at))[0]

// Add one alsoNeeds entry; the earliest trigger site is kept for a repeated (class, aspect, rule).
/** @param {{ rec: object, cls: string, aspect: string, rule: string, at: * }} o */
function also({ rec, cls, aspect, rule, at }) {
  const hit = rec.also.find((a) => a.class === cls && a.aspect === aspect && a.rule === rule)
  if (hit) {
    if (at && (!hit.at || atCmp(at, hit.at) < 0)) hit.at = at
    return
  }
  rec.also.push({ class: cls, aspect, rule, ...(at ? { at } : {}) })
}
function need(rec, name, rule, at) {
  const hit = rec.needs.find((n) => n.need === name && n.rule === rule)
  if (hit) {
    if (at && (!hit.at || atCmp(at, hit.at) < 0)) hit.at = at
    return
  }
  rec.needs.push({ need: name, rule, ...(at ? { at } : {}) })
}

// Triggers that come from BrightScript sites (lines), shared by file and component records.
// s: per-file sites { createClasses[{cls,line}], waits[], certs[], focus[], launchArgs[], keyHandlerLine, registry[{name,line}], globalInit[{name,line}] }
/** @param {{ rec: object, rel: string, s: *, setUrl: *, notCovered: * }} o */
function applySites({ rec, rel, s, setUrl, notCovered }) {
  setUrl = setUrl.get ? setUrl.get(rel) || [] : setUrl.filter((u) => u.file === rel)
  notCovered = notCovered.get ? notCovered.get(rel) || [] : notCovered.filter((n) => n.file === rel)
  const at = (l) => `${rel}:${l}`
  for (const c of s.createClasses || []) {
    const k = lc(c.cls)
    if (k === 'rochannelstore') need(rec, 'store', 'F4', at(c.line))
    if (PLATFORM.has(k)) also({ rec, cls: 'device', aspect: 'platform-values', rule: 'D3', at: at(c.line) })
    if (k === 'roinput') also({ rec, cls: 'e2e', aspect: 'launch-params', rule: 'E3', at: at(c.line) })
    if (k === 'rodatetime' || k === 'rotimespan') {
      /* clock reads are U2 on the function, not D1 */
    }
  }
  for (const r of s.registry || []) need(rec, 'registry', 'F6', at(r.line))
  for (const w of s.waits || [])
    if (!(w.zero && w.port)) also({ rec, cls: 'device', aspect: 'wall-clock', rule: 'D1', at: at(w.line) })
  for (const w of s.certs || []) also({ rec, cls: 'device', aspect: 'tls', rule: 'D2', at: at(w.line) })
  for (const f of s.focus || []) also({ rec, cls: 'e2e', aspect: 'focus-and-keys', rule: 'E1', at: at(f.line) })
  if (s.keyHandlerLine) also({ rec, cls: 'e2e', aspect: 'focus-and-keys', rule: 'E1', at: at(s.keyHandlerLine) })
  for (const a of s.launchArgs || []) also({ rec, cls: 'e2e', aspect: 'launch-params', rule: 'E3', at: at(a.line) })
  for (const u of setUrl) if (u.covered) need(rec, 'net', 'F1', at(u.line))
  for (const n of notCovered) {
    also({ rec, cls: 'device', aspect: 'network', rule: 'F2', at: at(n.line) })
    rec.unc.push({ rule: 'F2', at: at(n.line), detail: n.reason })
  }
}

function finish(rec, base) {
  rec.needs.sort((a, b) => NEED_ORDER.indexOf(a.rule) - NEED_ORDER.indexOf(b.rule) || atCmp(a.at, b.at))
  let cls = base.class
  let rule = base.rule
  let at = base.at
  if (rec.needs.length && (cls === 'unknown' || classRank(cls) < classRank('headless-fixtures'))) {
    cls = 'headless-fixtures'
    if (!base.keepRule) {
      rule = rec.needs[0].rule
      at = rec.needs[0].at
    }
  }
  if (base.minClass && classRank(cls) < classRank(base.minClass)) cls = base.minClass
  rec.also.sort((a, b) => classRank(a.class) - classRank(b.class) || cmp(a.aspect, b.aspect) || cmp(a.rule, b.rule))
  rec.unc.sort((a, b) => cmp(a.rule, b.rule) || atCmp(a.at, b.at) || cmp(a.detail || '', b.detail || ''))
  const seen = new Set()
  rec.unc = rec.unc.filter((u) => {
    const k = `${u.rule}|${u.at}|${u.detail}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
  if (cls === 'unknown')
    rec.notes.push({ rule: null, text: 'not classified: no rule fired; the agent or a human must classify it' })
  return {
    primary: { class: cls, rule: rule || null, ...(at ? { at } : {}), needs: rec.needs },
    alsoNeeds: rec.also,
    uncertainty: rec.unc,
    notes: rec.notes,
    evidence: cls === 'unknown' ? 'none' : 'rule',
  }
}

// ctx: { nodes, edges, sites: Map rel -> sites, compFiles: Map compId -> { xml, files[] }, setUrl[], notCovered[],
//        seeded: Set(lower-case global field names), uncertainty[{kind,at,detail}], entryTargets: Set(compId) }
function classify(ctx) {
  const out = new Map()
  const byFile = (list) => {
    const m = new Map()
    for (const x of list) {
      if (!m.has(x.file)) m.set(x.file, [])
      m.get(x.file).push(x)
    }
    return m
  }
  const setUrl = byFile(ctx.setUrl || [])
  const notCovered = byFile(ctx.notCovered || [])
  const nodeById = new Map(ctx.nodes.map((n) => [n.id, n]))
  const edgesFrom = new Map()
  for (const e of ctx.edges) {
    if (!edgesFrom.has(e.from)) edgesFrom.set(e.from, [])
    edgesFrom.get(e.from).push(e)
  }
  // uncertainty items that decide component rules, grouped by their file
  const uncByFile = new Map()
  for (const u of ctx.uncertainty || []) {
    if (u.kind !== 'component-library' && u.kind !== 'inline-cdata') continue
    const f = String(u.at).replace(/:\d+$/, '')
    if (!uncByFile.has(f)) uncByFile.set(f, [])
    uncByFile.get(f).push(u)
  }
  const sitesOf = (rel) => ctx.sites.get(rel) || {}
  const pureFn = (n) => (n.functions || []).filter((f) => f.pure)

  const compByName = new Map()
  for (const n of ctx.nodes) if (n.kind === 'component') compByName.set(lc(n.id.slice(5)), n)
  // the built-in a target ends in: a built-in itself, or the base type at the end of an app component's extends chain
  const rootOf = (to) => {
    if (/^builtin:/i.test(to)) return lc(to.slice(8))
    const c = /^comp:/i.test(to) ? compByName.get(lc(to.slice(5))) : null
    return c && c.builtinRoot ? lc(c.builtinRoot) : null
  }
  const ancestorsOf = (n) => {
    const out = []
    const seen = new Set([n.id])
    let c = n.extends ? compByName.get(lc(n.extends)) : null
    while (c && !seen.has(c.id)) {
      seen.add(c.id)
      out.push(c)
      c = c.extends ? compByName.get(lc(c.extends)) : null
    }
    return out
  }
  const deviceNeed = (rec, root, at) => {
    if (root === 'video' || root === 'audio') {
      need(rec, 'media', 'F5', at)
      also({ rec, cls: 'device', aspect: 'playback', rule: 'F5', at })
    }
    if (root === 'timer' || root === 'animation') also({ rec, cls: 'device', aspect: 'wall-clock', rule: 'D1', at })
  }

  // ---- file nodes (functions only); a file with no pure function is not given a unit class it cannot have
  for (const n of ctx.nodes) {
    if (n.kind !== 'file' || n.spec || !(n.lang === 'brs' || n.lang === 'bs') || !(n.functions || []).length) continue
    const rel = n.id.slice(5)
    const rec = newRec()
    applySites({ rec, rel, s: sitesOf(rel), setUrl, notCovered })
    const pf = pureFn(n).sort((a, b) => a.line - b.line)
    const plain = pf.find((f) => !f.clock)
    const trig = plain || pf[0]
    let base
    if (trig) base = { class: 'headless-unit', rule: plain ? 'U1' : 'U2', at: `${rel}:${trig.line}` }
    else if (/^components\//i.test(rel) || sitesOf(rel).makesScenes)
      base = { class: 'headless-scene', rule: 'S0', at: rel }
    else base = { class: 'unknown', rule: null }
    if (!plain && pf[0]) rec.notes.push({ rule: 'U2', text: 'inject the clock: the function reads the date or time' })
    out.set(n.id, finish(rec, base))
  }

  // ---- component nodes
  for (const n of ctx.nodes) {
    if (n.kind !== 'component') continue
    const info = ctx.compFiles.get(n.id) || { xml: n.file, files: [] }
    const rec = newRec()
    const task = n.isTask && !n.unresolvedRoot
    for (const rel of info.files) applySites({ rec, rel, s: sitesOf(rel), setUrl, notCovered })
    const ownEdges = [...(edgesFrom.get(n.id) || [])]
    for (const rel of info.files) ownEdges.push(...(edgesFrom.get(`file:${rel}`) || []))
    for (const e of ownEdges) {
      if ((e.kind === 'child' || e.kind === 'creates') && e.to === null && e.conf === 'unresolved')
        rec.unc.push({ rule: 'X1', at: e.at, detail: e.detail })
      if ((e.kind === 'child' || e.kind === 'creates') && e.to) deviceNeed(rec, rootOf(e.to), e.at)
    }
    // a component whose base type is Video, Audio, Timer or Animation, and <children> inherited through extends
    if (n.builtinRoot) deviceNeed(rec, lc(n.builtinRoot), n.file)
    for (const a of ancestorsOf(n))
      for (const e of edgesFrom.get(a.id) || []) if (e.kind === 'child' && e.to) deviceNeed(rec, rootOf(e.to), e.at)
    if (n.unresolvedRoot) rec.unc.push({ rule: 'X1', at: n.file, detail: `base type unknown: ${n.unresolvedRoot}` })
    for (const u of uncByFile.get(info.xml) || []) {
      if (u.kind === 'component-library') {
        rec.unc.push({ rule: 'D5', at: u.at, detail: u.detail })
        also({ rec, cls: 'e2e', aspect: 'runtime-load', rule: 'D5', at: u.at })
      }
      if (u.kind === 'inline-cdata') {
        rec.unc.push({ rule: 'D4', at: u.at, detail: u.detail })
        also({ rec, cls: 'device', aspect: 'instrumentation', rule: 'D4', at: u.at })
      }
    }
    if (ctx.entryTargets && ctx.entryTargets.has(n.id))
      also({ rec, cls: 'e2e', aspect: 'launch', rule: 'E2', at: n.file })
    const hasS1 =
      !task &&
      !n.unresolvedRoot &&
      !!n.interface &&
      ((n.interface.fields || []).length > 0 || (n.interface.functions || []).length > 0)
    let base
    if (task) {
      base = {
        class: pureFnInFiles(nodeById, info) ? 'headless-unit' : 'headless-scene',
        rule: 'T1',
        at: n.file,
        keepRule: true,
      }
      also({ rec, cls: 'device', aspect: 'task-timing', rule: 'T1', at: n.file })
    } else if (hasS1) {
      base = { class: 'headless-scene', rule: 'S1', at: n.file }
    } else {
      base = { class: 'headless-scene', rule: 'S0', at: n.file }
    }
    if (hasS1) {
      const reads = info.files.flatMap((rel) => (sitesOf(rel).globalInit || []).map((g) => ({ ...g, rel })))
      if (reads.length) {
        const f = first(reads.map((g) => ({ ...g, at: `${g.rel}:${g.line}` })))
        need(rec, 'state', 'S2', f.at)
        for (const g of reads)
          if (g.name === null || !(ctx.seeded && ctx.seeded.has(lc(g.name))))
            also({ rec, cls: 'device', aspect: 'unseeded-global', rule: 'S2', at: `${g.rel}:${g.line}` })
      }
    }
    if (!task && rec.needs.some((x) => x.rule === 'F1'))
      rec.notes.push({ rule: 'F3', text: 'BTNet from a scene render thread is not verified; use config fixtures' })
    if (n.unresolvedRoot) rec.notes.push({ rule: 'X1', text: 'base type unknown' })
    base.minClass = n.unresolvedRoot || rec.unc.some((u) => u.rule === 'X1') ? 'headless-scene' : undefined
    out.set(n.id, finish(rec, base))
  }

  // ---- entry node: the main loop is only covered by a launch smoke
  for (const n of ctx.nodes) {
    if (n.kind !== 'entry') continue
    const rec = newRec()
    const rel = n.file
    // launch arguments are read in Main or RunUserInterface, which may live in any source file
    for (const r of [...ctx.sites.keys()].filter((k) => /^source\//i.test(k)).sort())
      for (const a of sitesOf(r).launchArgs || [])
        also({ rec, cls: 'e2e', aspect: 'launch-params', rule: 'E3', at: `${r}:${a.line}` })
    for (const c of sitesOf(rel).createClasses || [])
      if (lc(c.cls) === 'roinput')
        also({ rec, cls: 'e2e', aspect: 'launch-params', rule: 'E3', at: `${rel}:${c.line}` })
    out.set(n.id, finish(rec, { class: 'e2e', rule: 'E2', at: rel, keepRule: true }))
  }
  return out
}
function pureFnInFiles(nodeById, info) {
  return info.files.some((rel) => {
    const n = nodeById.get(`file:${rel}`)
    return n && (n.functions || []).some((f) => f.pure)
  })
}

module.exports = { computePurity, classify, CLASS_ORDER, PRIMARY_CLASSES, classRank }
