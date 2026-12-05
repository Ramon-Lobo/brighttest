'use strict'
// Screen maps (`brighttest-screen/v1`): one JSON file per screen or menu that tells the focus navigator which key
// moves focus where. This module loads and validates the files (data only, before any device call), resolves the
// library and the references to it, writes maps, and exposes the facts and the JSON Schema built from the same tables.
// Recognition (matching a map against a live tree) and drift detection are separate steps that build on `loadLibrary`
// and the map shape; the seams are marked below.
const fs = require('fs')
const path = require('path')
const { safeRead } = require('../instrument/census')
const { unsafeText } = require('../features/check')

const SCHEMA_ID = 'brighttest-screen/v1'
const FILE_SUFFIX = '.screen.json'
const MAX_BYTES = 1024 * 1024
const ARROWS = ['Up', 'Down', 'Left', 'Right']
// keys an edge may carry; Select is only allowed on an exit to a named screen (S16)
const EXIT_KEYS = [...ARROWS, 'Select']
const SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const DANGEROUS = new Set(['__proto__', 'constructor', 'prototype'])
const AUTHORS = ['app', 'agent', 'capture']

// Key and cap tables: the validator and the JSON Schema both read these.
const TOP_KEYS = [
  '$schema',
  'schema',
  'name',
  'description',
  'provenance',
  'match',
  'nodes',
  'composites',
  'complete',
  'edges',
]
const TOP_REQUIRED = ['schema', 'name', 'match', 'edges']
const PROVENANCE_KEYS = ['author', 'createdFrom', 'date', 'tool']
const MATCH_KEYS = ['present', 'absent', 'focusWithin']
const SELECTOR_KEYS = ['id', 'subtype', 'text', 'textContains', 'uri', 'index']
const COMPOSITE_KEYS = ['inner', 'wrap']
const EDGE_KEYS = ['from', 'key', 'to', 'when', 'ref', 'note', 'observed']
const EDGE_REQUIRED = ['from', 'key', 'to']
const WHEN_KEYS = ['present', 'absent']
const TO_SCREEN_KEYS = ['screen']
const CAPS = {
  description: 300,
  createdFrom: 300,
  tool: 40,
  ref: 100, // a node ref (alias or id)
  text: 300, // free text on an edge or a selector value
  matchRefs: 50,
  whenRefs: 50,
  toList: 8,
  inner: 200,
  edges: 2000,
  name: 48,
}

const ptr = (...parts) => parts.map((p) => '/' + String(p).replace(/~/g, '~0').replace(/\//g, '~1')).join('')
// user text in a message: quoted and escaped (control characters, ESC, newlines), capped
const q = (v) => JSON.stringify(String(v).slice(0, 60))
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isStr = (v) => typeof v === 'string'
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k)

function newSink() {
  const findings = []
  const texts = []
  const add = (severity, rule, pointer, message) => findings.push({ severity, rule, pointer, message })
  return {
    findings,
    texts,
    err: (rule, pointer, message) => add('error', rule, pointer, message),
    warn: (rule, pointer, message) => add('warning', rule, pointer, message),
  }
}

// ---- validation of one parsed map --------------------------------------------------------------------------------

function strictKeys(c, o, allowed, at) {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) c.err('S3', ptr(...at, k), `unknown key ${q(k)}`)
}

function needKeys(c, o, required, at) {
  for (const k of required) if (!has(o, k)) c.err('S4', ptr(...at, k), `missing required key ${q(k)}`)
}

function checkText(c, v, at, max, { min = 0, text = true } = {}) {
  if (!isStr(v)) {
    c.err('S4', ptr(...at), 'must be a string')
    return false
  }
  if (v.length < min || v.length > max) {
    c.err('S4', ptr(...at), `length must be ${min}..${max}`)
    return false
  }
  if (text) c.texts.push([ptr(...at), v])
  return true
}

function checkRef(c, v, at) {
  return checkText(c, v, at, CAPS.ref, { min: 1, text: false })
}

function checkRefList(c, v, at, max) {
  if (!Array.isArray(v)) {
    c.err('S4', ptr(...at), 'must be an array of node refs')
    return false
  }
  if (v.length > max) c.err('S4', ptr(...at), `at most ${max} entries`)
  v.forEach((r, i) => checkRef(c, r, [...at, i]))
  return true
}

function checkArrow(c, v, at) {
  if (!isStr(v)) {
    c.err('S4', ptr(...at), `must be one of ${ARROWS.join(', ')}`)
    return false
  }
  if (!ARROWS.includes(v)) {
    c.err('S5', ptr(...at), `${q(v)} is not an arrow key (${ARROWS.join(', ')})`)
    return false
  }
  return true
}

function checkEdgeKey(c, v, at) {
  if (!isStr(v)) {
    c.err('S4', ptr(...at), `must be one of ${EXIT_KEYS.join(', ')}`)
    return false
  }
  if (!EXIT_KEYS.includes(v)) {
    c.err('S5', ptr(...at), `${q(v)} is not an allowed edge key (${EXIT_KEYS.join(', ')})`)
    return false
  }
  return true
}

function checkSelector(c, sel, at) {
  if (!isObj(sel)) return c.err('S4', ptr(...at), 'a selector must be an object')
  const keys = Object.keys(sel)
  if (!keys.length) return c.err('S6', ptr(...at), 'empty selector')
  for (const k of keys) {
    if (!SELECTOR_KEYS.includes(k)) {
      c.err('S6', ptr(...at, k), `unknown selector key ${q(k)} (${SELECTOR_KEYS.join(', ')})`)
      continue
    }
    if (k === 'index') {
      if (!Number.isInteger(sel[k]) || sel[k] < 0) c.err('S4', ptr(...at, k), 'must be an integer >= 0')
    } else checkText(c, sel[k], [...at, k], CAPS.text, { min: 1, text: k !== 'id' && k !== 'subtype' })
  }
}

function checkComposite(c, comp, at) {
  if (!isObj(comp)) return c.err('S4', ptr(...at), 'must be an object')
  strictKeys(c, comp, COMPOSITE_KEYS, at)
  if (has(comp, 'inner')) {
    const inner = comp.inner
    if (!isObj(inner)) c.err('S4', ptr(...at, 'inner'), 'must be an object keyed by arrow key')
    else
      for (const k of Object.keys(inner)) {
        if (!ARROWS.includes(k)) c.err('S5', ptr(...at, 'inner', k), `${q(k)} is not an arrow key`)
        else if (!Number.isInteger(inner[k]) || inner[k] < 1 || inner[k] > CAPS.inner)
          c.err('S4', ptr(...at, 'inner', k), `must be an integer 1..${CAPS.inner}`)
      }
  }
  if (has(comp, 'wrap')) {
    if (!Array.isArray(comp.wrap)) c.err('S4', ptr(...at, 'wrap'), 'must be an array of arrow keys')
    else {
      if (comp.wrap.length > ARROWS.length) c.err('S4', ptr(...at, 'wrap'), `at most ${ARROWS.length} entries`)
      comp.wrap.forEach((k, i) => checkArrow(c, k, [...at, 'wrap', i]))
    }
  }
}

function checkWhen(c, when, at) {
  if (!isObj(when)) return c.err('S4', ptr(...at), 'must be an object')
  strictKeys(c, when, WHEN_KEYS, at)
  for (const k of WHEN_KEYS) if (has(when, k)) checkRefList(c, when[k], [...at, k], CAPS.whenRefs)
}

function checkTo(c, to, at) {
  if (to === null) return
  if (isStr(to)) return void checkRef(c, to, at)
  if (Array.isArray(to)) {
    to.forEach((r, i) => checkRef(c, r, [...at, i]))
    if (to.length > CAPS.toList) c.err('S4', ptr(...at), `at most ${CAPS.toList} entries`)
    if (to.length < 2) c.err('S10', ptr(...at), 'a "to" list needs at least 2 entries (use a single ref)')
    else if (new Set(to.filter(isStr)).size !== to.filter(isStr).length)
      c.err('S10', ptr(...at), 'duplicate entries in a "to" list')
    return
  }
  if (isObj(to)) {
    strictKeys(c, to, TO_SCREEN_KEYS, at)
    if (!has(to, 'screen')) return c.err('S4', ptr(...at, 'screen'), 'missing required key "screen"')
    if (to.screen !== null && !(isStr(to.screen) && SLUG.test(to.screen)))
      c.err('S4', ptr(...at, 'screen'), 'must be a screen name (slug) or null')
    return
  }
  c.err('S4', ptr(...at), 'must be a node ref, a list of refs, null, or { "screen": name | null }')
}

const canon = (v) =>
  JSON.stringify(v, (k, x) =>
    isObj(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((kk) => [kk, x[kk]]),
        )
      : x,
  )

const sortedSet = (v) => (Array.isArray(v) ? [...new Set(v)].sort() : v)
// a missing, empty or all-empty `when` means no condition; lists are sets
function canonWhen(when) {
  if (!isObj(when)) return null
  const out = {}
  for (const k of WHEN_KEYS) if (Array.isArray(when[k]) && when[k].length) out[k] = sortedSet(when[k])
  return Object.keys(out).length ? out : null
}
// a `to` list means "any of", so order does not matter
const canonTo = (to) => canon(Array.isArray(to) ? sortedSet(to) : to)

function checkEdges(c, edges, composites) {
  if (!Array.isArray(edges)) return c.err('S4', ptr('edges'), 'must be an array')
  if (edges.length > CAPS.edges) c.err('S4', ptr('edges'), `at most ${CAPS.edges} edges`)
  const seen = new Map() // from|key|when -> { to, index }
  edges.forEach((e, i) => {
    const at = ['edges', i]
    if (!isObj(e)) return c.err('S4', ptr(...at), 'an edge must be an object')
    strictKeys(c, e, EDGE_KEYS, at)
    needKeys(c, e, EDGE_REQUIRED, at)
    if (has(e, 'from')) checkRef(c, e.from, [...at, 'from'])
    const keyOk = has(e, 'key') && checkEdgeKey(c, e.key, [...at, 'key'])
    if (has(e, 'to')) {
      const before = c.findings.length
      checkTo(c, e.to, [...at, 'to'])
      // S16: Select only leaves a screen through a named exit; a malformed "to" is already reported
      const toOk = c.findings.length === before
      const named = isObj(e.to) && isStr(e.to.screen) && e.to.screen.length > 0
      if (keyOk && e.key === 'Select' && toOk && !named)
        c.err('S16', ptr(...at), '"Select" is only allowed on an exit to a named screen (to: { "screen": "<name>" })')
    }
    if (has(e, 'when')) checkWhen(c, e.when, [...at, 'when'])
    if (has(e, 'ref')) checkText(c, e.ref, [...at, 'ref'], CAPS.text)
    if (has(e, 'note')) checkText(c, e.note, [...at, 'note'], CAPS.text)
    if (has(e, 'observed') && (!Number.isInteger(e.observed) || e.observed < 1))
      c.err('S4', ptr(...at, 'observed'), 'must be an integer >= 1')
    if (!keyOk || !isStr(e.from) || !has(e, 'to')) return
    // S9: an edge that leaves a composite on a key the composite wraps on
    const comp = composites && has(composites, e.from) ? composites[e.from] : null
    if (isObj(comp) && Array.isArray(comp.wrap) && comp.wrap.includes(e.key))
      c.err('S9', ptr(...at), `${q(e.from)} wraps on ${e.key}, so an edge cannot leave it on that key`)
    // S8: same from, key and when, different to
    const id = canon([e.from, e.key, canonWhen(e.when)])
    const to = canonTo(e.to)
    const prev = seen.get(id)
    if (prev && prev.to !== to)
      c.err('S8', ptr(...at), `conflicts with edge ${prev.index}: same from, key and when, different "to"`)
    else if (!prev) seen.set(id, { to, index: i })
  })
}

/**
 * Validate one parsed map. Never throws on bad input; returns { ok, findings } where each finding is
 * { severity: 'error'|'warning', rule, pointer, message } and pointer is a JSON pointer into the file.
 * `opts.fileBase` is the file's base name without `.screen.json` (S7 compares it to `name`).
 */
function validateMap(doc, opts = {}) {
  const c = newSink()
  const done = () => ({ ok: !c.findings.some((f) => f.severity === 'error'), findings: c.findings })
  if (!isObj(doc)) {
    c.err('S4', '', 'a screen map must be a JSON object')
    return done()
  }
  if (!has(doc, 'schema')) {
    c.err('S2', ptr('schema'), `missing "schema" (expected "${SCHEMA_ID}")`)
    return done()
  }
  if (doc.schema !== SCHEMA_ID) {
    c.err('S2', ptr('schema'), `unknown schema ${q(doc.schema)} (expected "${SCHEMA_ID}")`)
    return done()
  }
  strictKeys(c, doc, TOP_KEYS, [])
  needKeys(c, doc, TOP_REQUIRED, [])
  if (has(doc, '$schema') && !isStr(doc.$schema)) c.err('S4', ptr('$schema'), 'must be a string')

  if (has(doc, 'name')) {
    if (!isStr(doc.name)) c.err('S4', ptr('name'), 'must be a string')
    else if (!SLUG.test(doc.name)) c.err('S7', ptr('name'), `${q(doc.name)} is not a slug (${SLUG.source})`)
    else if (isStr(opts.fileBase) && doc.name !== opts.fileBase)
      c.err('S7', ptr('name'), `name ${q(doc.name)} must equal the file base name ${q(opts.fileBase)}`)
  }
  if (has(doc, 'description')) checkText(c, doc.description, ['description'], CAPS.description)
  if (has(doc, 'complete') && typeof doc.complete !== 'boolean') c.err('S4', ptr('complete'), 'must be true or false')

  if (has(doc, 'provenance')) {
    const p = doc.provenance
    if (!isObj(p)) c.err('S4', ptr('provenance'), 'must be an object')
    else {
      strictKeys(c, p, PROVENANCE_KEYS, ['provenance'])
      if (has(p, 'author') && !AUTHORS.includes(p.author))
        c.err('S4', ptr('provenance', 'author'), `must be one of ${AUTHORS.join(', ')}`)
      if (has(p, 'createdFrom')) checkText(c, p.createdFrom, ['provenance', 'createdFrom'], CAPS.createdFrom)
      if (has(p, 'tool')) checkText(c, p.tool, ['provenance', 'tool'], CAPS.tool)
      if (has(p, 'date')) {
        const ok =
          isStr(p.date) &&
          DATE.test(p.date) &&
          !Number.isNaN(Date.parse(p.date + 'T00:00:00Z')) &&
          new Date(p.date + 'T00:00:00Z').toISOString().slice(0, 10) === p.date
        if (!ok) c.err('S4', ptr('provenance', 'date'), 'must be a real date, YYYY-MM-DD')
      }
    }
  }

  if (has(doc, 'match')) {
    const m = doc.match
    if (!isObj(m)) c.err('S4', ptr('match'), 'must be an object')
    else {
      strictKeys(c, m, MATCH_KEYS, ['match'])
      if (!has(m, 'present')) c.err('S4', ptr('match', 'present'), 'missing required key "present"')
      else if (Array.isArray(m.present) && m.present.length === 0)
        c.err('S11', ptr('match', 'present'), '"present" must list at least one node ref')
      else checkRefList(c, m.present, ['match', 'present'], CAPS.matchRefs)
      if (has(m, 'absent')) checkRefList(c, m.absent, ['match', 'absent'], CAPS.matchRefs)
      if (has(m, 'focusWithin')) checkRef(c, m.focusWithin, ['match', 'focusWithin'])
    }
  }

  if (has(doc, 'nodes')) {
    if (!isObj(doc.nodes)) c.err('S4', ptr('nodes'), 'must be an object of alias -> selector')
    else
      for (const alias of Object.keys(doc.nodes)) {
        if (DANGEROUS.has(alias)) c.err('S6', ptr('nodes', alias), `alias ${q(alias)} is not allowed`)
        else if (alias.length < 1 || alias.length > CAPS.ref)
          c.err('S4', ptr('nodes', alias), `alias length must be 1..${CAPS.ref}`)
        else checkSelector(c, doc.nodes[alias], ['nodes', alias])
      }
  }

  let composites = null
  if (has(doc, 'composites')) {
    if (!isObj(doc.composites)) c.err('S4', ptr('composites'), 'must be an object of ref -> composite')
    else {
      composites = doc.composites
      for (const ref of Object.keys(composites)) {
        if (DANGEROUS.has(ref)) c.err('S6', ptr('composites', ref), `ref ${q(ref)} is not allowed`)
        else if (ref.length < 1 || ref.length > CAPS.ref)
          c.err('S4', ptr('composites', ref), `ref length must be 1..${CAPS.ref}`)
        else checkComposite(c, composites[ref], ['composites', ref])
      }
    }
  }

  if (has(doc, 'edges')) checkEdges(c, doc.edges, composites)

  // S12: text hygiene on every free-text field
  for (const [pointer, s] of c.texts) {
    const why = unsafeText(s)
    if (why) c.err('S12', pointer, `contains ${why}`)
  }

  // warning: captured, not reviewed
  if (
    isObj(doc.provenance) &&
    doc.provenance.author === 'capture' &&
    Array.isArray(doc.edges) &&
    !doc.edges.some((e) => isObj(e) && has(e, 'ref'))
  )
    c.warn('W3', '', 'captured, not reviewed: no edge carries a "ref"')
  return done()
}

// ---- files and the library ---------------------------------------------------------------------------------------

const inside = (root, p) => {
  const r = path.relative(root, p)
  return r === '' || (!r.startsWith('..' + path.sep) && r !== '..' && !path.isAbsolute(r))
}

function realOrNull(p) {
  try {
    return fs.realpathSync(p)
  } catch {
    return null
  }
}

// S14 for one path: lexically inside the root, and (where it exists) its real path inside the real root.
function confine(root, abs) {
  const realRoot = realOrNull(root) || root
  if (!inside(root, abs) && !inside(realRoot, abs)) return 'is outside the project root'
  // walk up to the nearest existing ancestor so a not-yet-created output directory is still checked
  let probe = abs
  while (probe !== path.dirname(probe) && !fs.existsSync(probe)) probe = path.dirname(probe)
  const real = realOrNull(probe)
  if (real && !inside(realRoot, real)) return 'resolves outside the project root (symlink)'
  return null
}

const baseOf = (file) => path.basename(file).slice(0, -FILE_SUFFIX.length)
const finding = (severity, rule, file, pointer, message) => ({ severity, rule, file, pointer, message })

/**
 * Load and validate one file. Returns { file, map, findings }; `map` is null when any error finding exists.
 * Messages carry the path as given (relative where the caller passed a relative one), never read-error text.
 */
// A file label as printed to the user: forward slashes on every platform, for a project-relative path and an absolute
// one alike (C:\\a\\b.screen.json prints as C:/a/b.screen.json). Labels held in findings keep the native separator;
// the printing sites (messages, the CLI's `shown`, run.js posixPath) convert them.
const labelPath = (label) => String(label).replace(/\\/g, '/')

function loadMapFile(file, opts = {}) {
  const root = opts.root ? path.resolve(opts.root) : null
  const abs = path.resolve(root || '.', file)
  const label = opts.label || (root ? path.relative(root, abs) : file)
  const out = { file: abs, label, map: null, findings: [] }
  const fail = (rule, message, pointer = '') => {
    out.findings.push(finding('error', rule, label, pointer, message))
    return out
  }
  if (!abs.endsWith(FILE_SUFFIX)) return fail('S1', `file name must end with ${FILE_SUFFIX}`)
  if (root) {
    const why = confine(root, abs)
    if (why) return fail('S14', `${label} ${why}`)
  }
  const got = safeRead(abs, { skipName: true })
  if (got.refused) return fail('S1', got.refused === 'over 2 MB' ? 'over 1 MB' : `cannot read: ${got.refused}`)
  if (got.buf.length > MAX_BYTES) return fail('S1', 'over 1 MB')
  let doc
  try {
    doc = JSON.parse(got.buf.toString('utf8').replace(/^\uFEFF/, ''))
  } catch {
    return fail('S1', 'not valid JSON') // the parser's own text echoes file content, so it is not repeated
  }
  const v = validateMap(doc, { fileBase: baseOf(abs) })
  for (const f of v.findings) out.findings.push({ ...f, file: label })
  if (v.ok) out.map = nullProto(doc)
  return out
}

// Copy with null-prototype maps for the alias and composite tables, so a lookup by node id never reaches Object.prototype.
function nullProto(doc) {
  const copy = JSON.parse(JSON.stringify(doc))
  for (const k of ['nodes', 'composites']) if (isObj(copy[k])) copy[k] = Object.assign(Object.create(null), copy[k])
  return copy
}

/**
 * Normalise a project or flow `screens` reference. `value` is a string or a list of strings.
 * Returns { paths, findings } with absolute paths; S15 for the wrong type, S14 for a path outside `root`.
 * Relative paths resolve against `base` (default: root).
 */
function resolveReference(value, { root, base, pointer = '', label = 'screens' } = {}) {
  const findings = []
  const rootAbs = path.resolve(root)
  const baseAbs = path.resolve(base || rootAbs)
  const list = isStr(value) ? [value] : value
  if (!Array.isArray(list)) {
    findings.push(finding('error', 'S15', label, pointer, 'must be a string or a list of strings'))
    return { paths: [], findings }
  }
  const paths = []
  list.forEach((entry, i) => {
    const at = Array.isArray(value) ? pointer + '/' + i : pointer
    if (!isStr(entry) || entry === '') {
      findings.push(finding('error', 'S15', label, at, 'must be a non-empty string'))
      return
    }
    const abs = path.resolve(baseAbs, entry)
    const why = confine(rootAbs, abs)
    if (why) findings.push(finding('error', 'S14', label, at, `${q(entry)} ${why}`))
    else paths.push(abs)
  })
  return { paths, findings }
}

/**
 * Load a library from directories (non-recursive `*.screen.json`, sorted by file name) and/or single map files.
 * Returns { maps: [{ name, file, label, map }], findings, warnings }; maps with errors are left out.
 */
function loadLibrary(entries, { root } = {}) {
  const rootAbs = path.resolve(root)
  const list = Array.isArray(entries) ? entries : []
  const files = []
  const findings = []
  if (!Array.isArray(entries))
    findings.push(finding('error', 'S15', 'screens', '', 'library entries must be a list of paths'))
  for (const e of list) {
    if (!isStr(e) || e === '') {
      findings.push(finding('error', 'S15', 'screens', '', 'library entries must be non-empty strings'))
      continue
    }
    const abs = path.resolve(rootAbs, e)
    let st
    try {
      st = fs.lstatSync(abs)
    } catch {
      findings.push(finding('error', 'S1', path.relative(rootAbs, abs), '', 'cannot read: missing'))
      continue
    }
    if (st.isSymbolicLink()) {
      const why = confine(rootAbs, abs)
      if (why) {
        findings.push(finding('error', 'S14', path.relative(rootAbs, abs), '', `${path.relative(rootAbs, abs)} ${why}`))
        continue
      }
      try {
        st = fs.statSync(abs)
      } catch {
        findings.push(finding('error', 'S1', path.relative(rootAbs, abs), '', 'cannot read: missing'))
        continue
      }
    }
    if (st.isDirectory()) {
      const why = confine(rootAbs, abs)
      if (why) {
        findings.push(finding('error', 'S14', path.relative(rootAbs, abs), '', `${path.relative(rootAbs, abs)} ${why}`))
        continue
      }
      let names
      try {
        names = fs
          .readdirSync(abs)
          .filter((n) => n.endsWith(FILE_SUFFIX))
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      } catch {
        findings.push(finding('error', 'S1', path.relative(rootAbs, abs), '', 'cannot read: unreadable'))
        continue
      }
      for (const n of names) files.push(path.join(abs, n))
    } else files.push(abs)
  }
  const maps = []
  const byName = new Map()
  for (const f of files) {
    const r = loadMapFile(f, { root: rootAbs })
    findings.push(...r.findings)
    if (!r.map) continue
    const prev = byName.get(r.map.name)
    if (prev) {
      findings.push(
        finding('error', 'S13', r.label, ptr('name'), `name ${q(r.map.name)} is also used by ${prev.label}`),
      )
      continue
    }
    const entry = { name: r.map.name, file: r.file, label: r.label, map: r.map }
    byName.set(entry.name, entry)
    maps.push(entry)
  }
  const warnings = libraryWarnings(maps)
  for (const r of [...findings]) if (r.severity === 'warning') warnings.push(r)
  return { maps, findings: findings.filter((f) => f.severity === 'error'), warnings: mergeWarnings(findings, warnings) }
}

function mergeWarnings(findings, extra) {
  const seen = new Set()
  const out = []
  for (const w of [...findings.filter((f) => f.severity === 'warning'), ...extra]) {
    const k = canon([w.rule, w.file, w.pointer, w.message])
    if (!seen.has(k)) {
      seen.add(k)
      out.push(w)
    }
  }
  return out
}

function libraryWarnings(maps) {
  const warnings = []
  const names = new Set(maps.map((m) => m.name))
  for (const m of maps) {
    ;(m.map.edges || []).forEach((e, i) => {
      if (isObj(e.to) && !Array.isArray(e.to) && isStr(e.to.screen) && !names.has(e.to.screen))
        warnings.push(
          finding(
            'warning',
            'W1',
            m.label,
            ptr('edges', i, 'to'),
            `exit names screen ${q(e.to.screen)}, which is not in the library`,
          ),
        )
    })
  }
  // two maps whose present sets are subsets of each other: both could match one tree
  for (let i = 0; i < maps.length; i++)
    for (let j = i + 1; j < maps.length; j++) {
      const a = new Set(maps[i].map.match.present)
      const b = new Set(maps[j].map.match.present)
      const sub = (x, y) => [...x].every((r) => y.has(r))
      if (sub(a, b) || sub(b, a))
        warnings.push(
          finding(
            'warning',
            'W2',
            maps[i].label,
            ptr('match', 'present'),
            `match.present is a subset of (or equal to) the one in ${maps[j].label}; both could match`,
          ),
        )
    }
  return warnings
}

/**
 * Pick the maps one flow uses. `spec` undefined: every library map. `[]`: none. Otherwise a list of library names or
 * paths ending in `.screen.json` (relative to `flowDir`). Returns { maps, findings } in the flow's list order.
 * S13 for a name not in the library; S14/S15 for bad paths or types.
 */
function selectForFlow(library, spec, { root, flowDir, pointer = '/config/screens', label = 'flow' } = {}) {
  if (spec === undefined) return { maps: library.maps.slice(), findings: [] }
  const findings = []
  if (!Array.isArray(spec)) {
    findings.push(finding('error', 'S15', label, pointer, 'must be a list of screen names or .screen.json paths'))
    return { maps: [], findings }
  }
  const maps = []
  spec.forEach((entry, i) => {
    const at = pointer + '/' + i
    if (!isStr(entry) || entry === '')
      return findings.push(finding('error', 'S15', label, at, 'must be a non-empty string'))
    if (entry.endsWith(FILE_SUFFIX)) {
      const ref = resolveReference(entry, { root, base: flowDir, pointer: at, label })
      findings.push(...ref.findings)
      if (!ref.paths.length) return
      const r = loadMapFile(ref.paths[0], { root })
      findings.push(...r.findings)
      if (r.map) maps.push({ name: r.map.name, file: r.file, label: r.label, map: r.map })
      return
    }
    const hit = library.maps.find((m) => m.name === entry)
    if (!hit) findings.push(finding('error', 'S13', label, at, `no screen map named ${q(entry)} in the library`))
    else maps.push(hit)
  })
  const seen = new Map()
  maps.forEach((m) => {
    if (seen.has(m.name))
      findings.push(
        finding(
          'error',
          'S13',
          label,
          pointer,
          `name ${q(m.name)} is chosen twice (${seen.get(m.name)} and ${m.label})`,
        ),
      )
    else seen.set(m.name, m.label)
  })
  return { maps, findings }
}

// ---- recognition ---------------------------------------------------------------------------------------------------

// The helpers below read a tree index as built by focus-graph's `indexTree`: records of { node, parent, visible, ... }.
// `entries` are maps as returned by `loadLibrary` / `selectForFlow` (entries of { name, file, label, map }).

function selectorHolds(node, s) {
  if (s.id !== undefined && node.id !== s.id) return false
  if (s.subtype !== undefined && node.subtype !== s.subtype) return false
  if (s.text !== undefined && node.text !== s.text) return false
  if (s.textContains !== undefined && !(node.text || '').includes(s.textContains)) return false
  if (s.uri !== undefined && node.uri !== s.uri) return false
  return true
}

/** The visible records a ref names: a `nodes` alias if one exists, else a node id. An alias `index` picks one match. */
function resolveRef(map, ref, index) {
  const s = map.nodes && has(map.nodes, ref) ? map.nodes[ref] : { id: ref }
  const hits = index.records.filter((r) => r.visible && selectorHolds(r.node, s))
  if (s.index === undefined) return hits
  return hits[s.index] ? [hits[s.index]] : []
}

/** FOCUS_FAILED for a ref that names several visible nodes, pointing at `nodes` aliases. */
function ambiguousRef(entry, ref, count, pointer) {
  const err = new Error(
    `focus: ref ${q(ref)} in ${labelPath(entry.label)} ${pointer} matches ${count} visible nodes (screen ${q(entry.name)}). ` +
      'Add an entry under "nodes" (with an index, text or subtype) and use that alias instead.',
  )
  err.code = 'FOCUS_FAILED'
  return err
}

/**
 * True when every `present` ref resolves to a visible node, no `absent` ref does, and `focusWithin` (if set) is on the
 * focus chain. With `strict`, a match whose `present` ref names several visible nodes throws (see ambiguousRef).
 */
function matchesMap(entry, index, { strict = false } = {}) {
  const m = entry.map.match
  const hits = (ref) => resolveRef(entry.map, ref, index)
  const counts = m.present.map((ref) => hits(ref).length)
  if (counts.some((n) => n === 0)) return false
  if ((m.absent || []).some((ref) => hits(ref).length > 0)) return false
  if (m.focusWithin !== undefined && !hits(m.focusWithin).some((r) => r.node.focused === true)) return false
  if (strict) {
    const at = counts.findIndex((n) => n > 1)
    if (at >= 0) throw ambiguousRef(entry, m.present[at], counts[at], `/match/present/${at}`)
  }
  return true
}

/** The first matching map in list order, and the other matches: { entry: entry|null, others: [entry] }. */
function recognize(entries, index) {
  const matching = entries.filter((e) => matchesMap(e, index))
  if (!matching.length) return { entry: null, others: [] }
  matchesMap(matching[0], index, { strict: true })
  return { entry: matching[0], others: matching.slice(1) }
}

// ---- writer ------------------------------------------------------------------------------------------------------

// Canonical key order, so a written map diffs cleanly and round-trips byte for byte.
function ordered(doc) {
  const pick = (o, keys) => {
    const r = {}
    for (const k of keys) if (o && o[k] !== undefined) r[k] = o[k]
    return r
  }
  const out = pick(doc, TOP_KEYS)
  if (isObj(out.provenance)) out.provenance = pick(out.provenance, PROVENANCE_KEYS)
  if (isObj(out.match)) out.match = pick(out.match, MATCH_KEYS)
  if (isObj(out.nodes))
    out.nodes = Object.fromEntries(Object.keys(out.nodes).map((k) => [k, pick(out.nodes[k], SELECTOR_KEYS)]))
  if (isObj(out.composites))
    out.composites = Object.fromEntries(
      Object.keys(out.composites).map((k) => {
        const c = pick(out.composites[k], COMPOSITE_KEYS)
        if (isObj(c.inner)) c.inner = pick(c.inner, ARROWS)
        return [k, c]
      }),
    )
  if (Array.isArray(out.edges))
    out.edges = out.edges.map((e) => {
      const r = pick(e, EDGE_KEYS)
      if (isObj(r.when)) r.when = pick(r.when, WHEN_KEYS)
      return r
    })
  return out
}

/** Canonical text of a map: fixed key order, 2-space indent, final newline. Validates first; throws with `.findings`. */
function serialize(doc) {
  const v = validateMap(doc, {})
  if (!v.ok) throw findingsError('screen map is invalid', v.findings)
  const body = JSON.stringify(ordered(doc), null, 2)
  // short arrays stay on one line, the way hand-written maps read
  return (
    body.replace(
      /\[\n\s+((?:"[^"\n]*"|\d+)(?:,\n\s+(?:"[^"\n]*"|\d+))*)\n\s+\]/g,
      (m, inner) => '[' + inner.replace(/,\n\s+/g, ', ') + ']',
    ) + '\n'
  )
}

function findingsError(message, findings) {
  const first = findings.find((f) => f.severity === 'error') || findings[0]
  const e = new Error(first ? `${message}: ${first.rule} ${first.pointer || '/'} ${first.message}` : message)
  e.code = 'SCREEN_MAP_INVALID'
  e.findings = findings
  return e
}

/**
 * Write `<dir>/<name>.screen.json` inside the project root. Validates (with the file base name), confines the directory
 * to `root`, refuses a symlink target, and refuses an existing file unless `overwrite`. Returns the absolute path.
 */
function writeMap(doc, dir, { root, overwrite = false } = {}) {
  const rootAbs = path.resolve(root)
  const dirAbs = path.resolve(rootAbs, dir)
  const v = validateMap(doc, { fileBase: isObj(doc) && isStr(doc.name) ? doc.name : undefined })
  if (!v.ok) throw findingsError('screen map is invalid', v.findings)
  const why = confine(rootAbs, dirAbs)
  if (why)
    throw findingsError('cannot write screen map', [
      finding('error', 'S14', path.relative(rootAbs, dirAbs), '', `${path.relative(rootAbs, dirAbs) || '.'} ${why}`),
    ])
  const text = serialize(doc)
  fs.mkdirSync(dirAbs, { recursive: true })
  const real = realOrNull(dirAbs)
  if (!real || !inside(realOrNull(rootAbs) || rootAbs, real))
    throw findingsError('cannot write screen map', [
      finding('error', 'S14', path.relative(rootAbs, dirAbs), '', 'output directory resolves outside the project root'),
    ])
  const target = path.join(real, doc.name + FILE_SUFFIX)
  let st
  try {
    st = fs.lstatSync(target)
  } catch {
    st = undefined
  }
  if (st && (st.isSymbolicLink() || !st.isFile()))
    throw new Error(`refusing to write ${doc.name}${FILE_SUFFIX}: not a regular file`)
  if (st && !overwrite) {
    const e = new Error(`${doc.name}${FILE_SUFFIX} already exists`)
    e.code = 'SCREEN_MAP_EXISTS'
    throw e
  }
  const tmp = path.join(real, `.${doc.name}${FILE_SUFFIX}.${process.pid}.tmp`)
  fs.writeFileSync(tmp, text, { flag: 'wx' })
  try {
    fs.renameSync(tmp, target)
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    throw e
  }
  return target
}

// ---- facts and JSON Schema ---------------------------------------------------------------------------------------

/** Facts for skills/facts.json: schema id, keys, caps, rules. Plain data, sorted keys not required. */
function facts() {
  return {
    schema: SCHEMA_ID,
    fileSuffix: FILE_SUFFIX,
    maxBytes: MAX_BYTES,
    arrowKeys: ARROWS.slice(),
    exitKeys: EXIT_KEYS.slice(),
    authors: AUTHORS.slice(),
    keys: {
      top: TOP_KEYS.slice(),
      provenance: PROVENANCE_KEYS.slice(),
      match: MATCH_KEYS.slice(),
      selector: SELECTOR_KEYS.slice(),
      composite: COMPOSITE_KEYS.slice(),
      edge: EDGE_KEYS.slice(),
      when: WHEN_KEYS.slice(),
    },
    caps: { ...CAPS },
    rules: Array.from({ length: 16 }, (_, i) => 'S' + (i + 1)),
    warnings: ['W1', 'W2', 'W3'],
    driftCode: 'ROUTE_DRIFT',
  }
}

/** JSON Schema (draft 2020-12) for editors and agents, built from the same tables as the validator. */
function jsonSchema() {
  const ref = { type: 'string', minLength: 1, maxLength: CAPS.ref }
  const text = (max, min = 0) => ({ type: 'string', minLength: min, maxLength: max })
  const refList = (max, min = 0) => ({ type: 'array', items: ref, minItems: min, maxItems: max })
  const key = { enum: ARROWS.slice() }
  const edgeKey = { enum: EXIT_KEYS.slice() }
  const slug = { type: 'string', pattern: SLUG.source }
  const obj = (props, required = []) => ({
    type: 'object',
    additionalProperties: false,
    properties: props,
    ...(required.length ? { required: required.slice() } : {}),
  })
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: SCHEMA_ID,
    title: 'brighttest screen map',
    description:
      'One screen or menu: how focus moves between nodes. The brighttest validator is the authority; rules that JSON Schema cannot express (duplicate edges, wrap conflicts, Select only on a named exit, name equals file name, library and path checks) are not in this file.',
    ...obj(
      {
        $schema: { type: 'string' },
        schema: { const: SCHEMA_ID },
        name: slug,
        description: text(CAPS.description),
        provenance: obj({
          author: { enum: AUTHORS.slice() },
          createdFrom: text(CAPS.createdFrom),
          date: { type: 'string', pattern: DATE.source },
          tool: text(CAPS.tool),
        }),
        match: obj({ present: refList(CAPS.matchRefs, 1), absent: refList(CAPS.matchRefs), focusWithin: ref }, [
          'present',
        ]),
        nodes: {
          type: 'object',
          propertyNames: { minLength: 1, maxLength: CAPS.ref, not: { enum: [...DANGEROUS] } },
          additionalProperties: {
            ...obj({
              id: text(CAPS.text, 1),
              subtype: text(CAPS.text, 1),
              text: text(CAPS.text, 1),
              textContains: text(CAPS.text, 1),
              uri: text(CAPS.text, 1),
              index: { type: 'integer', minimum: 0 },
            }),
            minProperties: 1,
          },
        },
        composites: {
          type: 'object',
          propertyNames: { minLength: 1, maxLength: CAPS.ref, not: { enum: [...DANGEROUS] } },
          additionalProperties: obj({
            inner: obj(
              Object.fromEntries(ARROWS.map((k) => [k, { type: 'integer', minimum: 1, maximum: CAPS.inner }])),
            ),
            wrap: { type: 'array', items: key, maxItems: ARROWS.length },
          }),
        },
        complete: { type: 'boolean' },
        edges: {
          type: 'array',
          maxItems: CAPS.edges,
          items: obj(
            {
              from: ref,
              key: edgeKey,
              to: {
                oneOf: [
                  ref,
                  { type: 'array', items: ref, minItems: 2, maxItems: CAPS.toList, uniqueItems: true },
                  { type: 'null' },
                  obj({ screen: { oneOf: [slug, { type: 'null' }] } }, ['screen']),
                ],
              },
              when: obj({ present: refList(CAPS.whenRefs), absent: refList(CAPS.whenRefs) }),
              ref: text(CAPS.text),
              note: text(CAPS.text),
              observed: { type: 'integer', minimum: 1 },
            },
            EDGE_REQUIRED,
          ),
        },
      },
      TOP_REQUIRED,
    ),
  }
}

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const DEFAULT_LIBRARY = path.join('flows', 'screens')

/**
 * CLI-facing check: load and validate the maps at `paths` (files or directories; default `library`, relative to `cwd`).
 * Offline. Returns { missing, maps, errors, warnings }; `missing` lists paths that do not exist (a usage problem, not a
 * finding). Directories expand to their maps, and a file reached twice counts once. Findings are labelled relative to
 * `cwd` (the absolute path outside it, `/` separators) and sorted so the same input always gives the same output.
 * A directory with no maps is an error, so a mistyped path cannot pass.
 */
function checkPaths(paths, { cwd = process.cwd(), library = DEFAULT_LIBRARY } = {}) {
  const base = path.resolve(cwd)
  const wanted = paths && paths.length ? paths : [library]
  const abs = wanted.map((p) => path.resolve(base, p))
  const missing = wanted.filter((p, i) => !fs.existsSync(abs[i]))
  if (missing.length) return { missing, maps: 0, errors: [], warnings: [] }
  const labelOf = (a) => {
    const r = path.relative(base, a)
    return (inside(base, a) ? r || '.' : a).split(path.sep).join('/')
  }
  const emptyDirs = []
  const files = []
  const seen = new Set()
  for (const a of abs) {
    let list = [a]
    if (fs.statSync(a).isDirectory()) {
      list = fs
        .readdirSync(a)
        .filter((n) => n.endsWith(FILE_SUFFIX))
        .sort(byText)
        .map((n) => path.join(a, n))
      if (!list.length) emptyDirs.push(a)
    }
    for (const f of list) {
      const key = realOrNull(f) || f
      if (seen.has(key)) continue
      seen.add(key)
      files.push(f)
    }
  }
  // one confinement root for the run: the closest directory holding the working directory and every file
  let root = base
  for (const f of files) while (!inside(root, f)) root = path.dirname(root)
  const lib = loadLibrary(
    files.map((f) => path.relative(root, f)),
    { root },
  )
  // loadLibrary labels relative to the confinement root; swap in the working-directory labels (longest first)
  const swaps = files.map((f) => [path.relative(root, f), labelOf(f)]).sort((x, y) => y[0].length - x[0].length)
  const relabel = (f) => {
    let message = f.message
    for (const [from, to] of swaps) if (from !== to) message = message.split(from).join(to)
    const hit = swaps.find(([from]) => from === f.file)
    return { ...f, file: hit ? hit[1] : f.file, message }
  }
  const empty = emptyDirs.map((d) => finding('error', 'S1', labelOf(d), '', `no screen maps found in ${labelOf(d)}`))
  const order = (x, y) =>
    byText(x.file, y.file) || byText(x.pointer, y.pointer) || byText(x.rule, y.rule) || byText(x.message, y.message)
  return {
    missing: [],
    maps: lib.maps.length,
    errors: [...lib.findings.map(relabel), ...empty].sort(order),
    warnings: lib.warnings.map(relabel).sort(order),
  }
}

module.exports = {
  labelPath,
  SCHEMA_ID,
  FILE_SUFFIX,
  MAX_BYTES,
  ARROWS,
  EXIT_KEYS,
  validateMap,
  canon,
  canonWhen,
  canonTo,
  loadMapFile,
  loadLibrary,
  resolveReference,
  selectForFlow,
  resolveRef,
  ambiguousRef,
  matchesMap,
  recognize,
  checkPaths,
  serialize,
  writeMap,
  facts,
  jsonSchema,
}
