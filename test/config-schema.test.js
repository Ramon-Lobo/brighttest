import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const schema = JSON.parse(fs.readFileSync(path.join(root, 'schema', 'brighttest.schema.json'), 'utf8'))
const dts = fs.readFileSync(path.join(root, 'types', 'config.d.ts'), 'utf8')

// Minimal checker: type, enum, properties, items, $ref. Returns a list of "path: problem" strings.
function typeOf(v) {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  if (Number.isInteger(v)) return 'integer'
  return typeof v
}
function typeOk(t, v) {
  const actual = typeOf(v)
  return actual === t || (t === 'number' && actual === 'integer')
}
function validate(node, value, at = '$') {
  if (node.$ref) {
    const name = node.$ref.replace('#/$defs/', '')
    return validate(schema.$defs[name], value, at)
  }
  const errs = []
  if (node.type) {
    const types = [].concat(node.type)
    if (!types.some((t) => typeOk(t, value))) return [`${at}: expected ${types.join('|')}, got ${typeOf(value)}`]
  }
  if (node.enum && !node.enum.includes(value)) errs.push(`${at}: must be one of ${node.enum.join(', ')}`)
  if (node.properties && typeOf(value) === 'object') {
    for (const [k, sub] of Object.entries(node.properties)) {
      if (k in value) errs.push(...validate(sub, value[k], `${at}.${k}`))
    }
  }
  if (node.items && Array.isArray(value)) {
    value.forEach((v, i) => errs.push(...validate(node.items, v, `${at}[${i}]`)))
  }
  return errs
}

// Split a type body into top-level members `name?: type` (nested braces/brackets/generics kept whole).
function parseMembers(body) {
  const src = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  const parts = []
  let depth = 0
  let cur = ''
  for (const c of src) {
    if ('{[<('.includes(c)) depth++
    else if ('}]>)'.includes(c)) depth--
    if ((c === ';' || c === '\n') && depth === 0) {
      parts.push(cur)
      cur = ''
    } else cur += c
  }
  parts.push(cur)
  const members = []
  for (const part of parts) {
    const m = /^\s*(\w+)(\?)?:\s*([\s\S]+?)\s*$/.exec(part)
    if (m) members.push({ name: m[1], optional: !!m[2], type: m[3] })
  }
  return members
}

// Parse `export interface X { ... }` into { X: members } (index signatures are skipped).
function parseInterfaces(src) {
  const out = {}
  const re = /export interface (\w+) \{/g
  let m
  while ((m = re.exec(src))) {
    let depth = 1
    let i = re.lastIndex
    const start = i
    while (depth > 0 && i < src.length) {
      const c = src[i++]
      if (c === '{') depth++
      else if (c === '}') depth--
    }
    out[m[1]] = parseMembers(src.slice(start, i - 1))
  }
  return out
}

function arrayOfStringArrays(resolved, at) {
  const it = resolved.items
  return resolved.type === 'array' && it && it.type === 'array' && it.items && it.items.type === 'string'
    ? []
    : [`${at}: expected array of array of string`]
}

// Compare a .d.ts type text with a schema node. Returns mismatch strings; throws on an unmapped type so new
// kinds of type cannot slip through unchecked.
function compareType(ifaces, node, ts, at) {
  const resolved = node.$ref ? schema.$defs[node.$ref.replace('#/$defs/', '')] : node
  if (/^\w+$/.test(ts) && ifaces[ts]) {
    return node.$ref === `#/$defs/${ts}` ? [] : [`${at}: expected $ref to ${ts}`]
  }
  if (ts === 'string' || ts === 'boolean')
    return resolved.type === ts ? [] : [`${at}: schema type ${resolved.type}, .d.ts ${ts}`]
  if (ts === 'number')
    return ['number', 'integer'].includes(resolved.type) ? [] : [`${at}: schema type ${resolved.type}, .d.ts number`]
  if (/^'[^']+'( \| '[^']+')+$/.test(ts)) {
    const lits = ts.split(' | ').map((x) => x.slice(1, -1))
    return JSON.stringify(resolved.enum) === JSON.stringify(lits) ? [] : [`${at}: schema enum differs from ${ts}`]
  }
  if (ts === 'string[]') {
    return resolved.type === 'array' && resolved.items && resolved.items.type === 'string'
      ? []
      : [`${at}: expected array of string`]
  }
  if (ts === 'string[][]') return arrayOfStringArrays(resolved, at)
  if (ts === 'Record<string, unknown>') return resolved.type === 'object' ? [] : [`${at}: expected object`]
  if (ts === 'string | null') {
    return JSON.stringify([].concat(resolved.type || []).sort()) === '["null","string"]'
      ? []
      : [`${at}: expected string|null`]
  }
  if (/^(boolean \| \w+|string \| string\[\]|string \| number)$/.test(ts)) {
    return resolved.type === undefined && !node.$ref ? [] : [`${at}: union in .d.ts must stay untyped in the schema`]
  }
  if (ts.startsWith('{')) {
    if (resolved.type !== 'object') return [`${at}: expected object`]
    return compareMembers(ifaces, resolved, parseMembers(ts.slice(1, -1)), at)
  }
  throw new Error(`${at}: unmapped .d.ts type "${ts}"; teach compareType about it`)
}

function compareMembers(ifaces, node, members, at) {
  const errs = []
  const props = node.properties || {}
  const names = members.map((f) => f.name)
  for (const n of names) if (!(n in props)) errs.push(`${at}.${n}: missing from schema`)
  for (const n of Object.keys(props)) if (!names.includes(n)) errs.push(`${at}.${n}: not in .d.ts`)
  for (const f of members)
    if (f.name in props) errs.push(...compareType(ifaces, props[f.name], f.type, `${at}.${f.name}`))
  return errs
}

// Non-optional .d.ts fields are merged-config defaults, so the schema has no `required`. Pinning them here
// makes an optional <-> required change in the .d.ts fail until the schema and this list are reviewed.
function requiredPaths(ifaces, members, at, out = []) {
  for (const f of members) {
    if (!f.optional) out.push(`${at}.${f.name}`)
    if (f.type.startsWith('{')) requiredPaths(ifaces, parseMembers(f.type.slice(1, -1)), `${at}.${f.name}`, out)
  }
  return out
}

const COVERED = [
  'BrighttestConfig',
  'DeviceLeaseConfig',
  'DeviceInfoConfig',
  'BuildsConfig',
  'InstrumentNetConfig',
  'InstrumentStateConfig',
  'InstrumentConfig',
]
const EXPECTED_NON_OPTIONAL = [
  'BrighttestConfig.rootDir',
  'BrighttestConfig.sourceGlobs',
  'BrighttestConfig.testsFilePattern',
  'BrighttestConfig.stagingDir',
  'BrighttestConfig.deviceLease',
  'BrighttestConfig.instrument',
  'BrighttestConfig.builds',
  'BrighttestConfig.studio.feed.fps',
  'BrighttestConfig.studio.feed.width',
  'BrighttestConfig.studio.feed.quality',
  'BuildsConfig.dir',
  'BuildsConfig.record',
  'BuildsConfig.maxCount',
  'BuildsConfig.maxTotalMB',
  'BuildsConfig.maxZipMB',
  'InstrumentConfig.strict',
]

describe('brighttest.schema.json', () => {
  it('validates every example brighttest.json', () => {
    const dirs = fs.readdirSync(path.join(root, 'examples'))
    const files = dirs.map((d) => path.join(root, 'examples', d, 'brighttest.json')).filter((f) => fs.existsSync(f))
    expect(files.length).toBeGreaterThanOrEqual(7)
    for (const f of files) {
      expect(validate(schema, JSON.parse(fs.readFileSync(f, 'utf8'))), f).toEqual([])
    }
  })

  it('matches the names and types of BrighttestConfig and the nested interfaces', () => {
    const ifaces = parseInterfaces(dts)
    for (const name of COVERED) {
      const node = name === 'BrighttestConfig' ? schema : schema.$defs[name]
      expect(compareMembers(ifaces, node, ifaces[name], name), name).toEqual([])
    }
    expect(Object.keys(schema.$defs).sort()).toEqual([...COVERED.slice(1), 'StudioConfig'].sort())
  })

  it('pins which .d.ts fields are non-optional', () => {
    const ifaces = parseInterfaces(dts)
    const found = COVERED.flatMap((n) => requiredPaths(ifaces, ifaces[n], n))
    expect(found.sort()).toEqual([...EXPECTED_NON_OPTIONAL].sort())
  })

  it('has no required list: the file is partial and defaults fill the non-optional interface fields', () => {
    expect(schema.required).toBeUndefined()
    for (const def of Object.values(schema.$defs)) expect(def.required).toBeUndefined()
  })

  it('uses only the supported keyword subset and never closes objects', () => {
    const allowed = new Set([
      '$schema',
      '$id',
      'title',
      'type',
      'properties',
      'required',
      'enum',
      'items',
      'description',
      '$defs',
      '$ref',
    ])
    const walk = (n, where) => {
      if (!n || typeof n !== 'object' || Array.isArray(n)) return
      for (const k of Object.keys(n)) {
        if (where === 'schema') expect(allowed.has(k), k).toBe(true)
      }
      for (const [k, v] of Object.entries(n.properties || {})) walk(v, 'schema', k)
      if (n.items) walk(n.items, 'schema')
      for (const v of Object.values(n.$defs || {})) walk(v, 'schema')
    }
    walk(schema, 'schema')
  })

  it('rejects bad configs with a clear path', () => {
    expect(validate(schema, { rootDir: 5 })).toEqual(['$.rootDir: expected string, got integer'])
    expect(validate(schema, { deviceInfo: { uiResolution: '4k' } })).toEqual([
      '$.deviceInfo.uiResolution: must be one of 480p, 720p, 1080p',
    ])
    expect(validate(schema, { sourceGlobs: 'source/**/*' })).toEqual(['$.sourceGlobs: expected array, got string'])
  })

  it('takes enum values from the .d.ts comments and types whole-number keys as integer', () => {
    // The .d.ts documents each enum as a trailing comment `// 'a' | 'b'`; the schema must list the same values.
    const fromDts = {}
    for (const sec of dts.split(/(?=^export interface )/m)) {
      const iface = /^export interface (\w+)/.exec(sec)
      if (!iface) continue
      for (const m of sec.matchAll(/^\s*(\w+)\?: string;\s*\/\/\s*((?:'[^']+'(?:\s*\|\s*)?)+)/gm))
        fromDts[`${iface[1]}.${m[1]}`] = [...m[2].matchAll(/'([^']+)'/g)].map((x) => x[1])
    }
    const enums = {}
    for (const [name, def] of Object.entries(schema.$defs))
      for (const [k, v] of Object.entries(def.properties || {})) if (v.enum) enums[`${name}.${k}`] = v.enum
    expect(Object.keys(fromDts).sort()).toEqual(Object.keys(enums).sort())
    for (const k of Object.keys(enums)) expect(enums[k], k).toEqual(fromDts[k])

    // Keys that lib/config.js reads as integers (it rejects fractions) must be typed integer.
    expect(schema.properties.deviceIdleTimeout.type).toBe('integer')
    expect(schema.properties.engineHeapMb.type).toBe('integer')
    expect(schema.properties.coverageHitCounts.enum).toEqual(['first', 'exact'])
    for (const k of ['fps', 'width', 'quality'])
      expect(schema.$defs.StudioConfig.properties.feed.properties[k].type).toBe('integer')
    const { loadConfig } = require('../lib/config')
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-schema-'))
    try {
      const load = (cfg) => {
        fs.writeFileSync(path.join(tmp, 'brighttest.json'), JSON.stringify(cfg))
        return loadConfig(tmp)
      }
      expect(() => load({ deviceIdleTimeout: 1.5 })).toThrow(/integer/)
      expect(load({ studio: { feed: { fps: 1.5 } } }).studio.feedWarning).toMatch(/integer/)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('lists every deviceLease key the loader defaults and accepts the documented instrument.state keys', () => {
    const { loadConfig } = require('../lib/config')
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-schema-'))
    try {
      fs.writeFileSync(path.join(tmp, 'brighttest.json'), '{}')
      const loaded = Object.keys(loadConfig(tmp).deviceLease).sort()
      expect(loaded).toEqual(
        Object.keys(schema.$defs.DeviceLeaseConfig.properties)
          .filter((k) => k !== 'pool')
          .sort(),
      )
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
    const state = {
      redact: { paths: ['a.b'] },
      publish: { maxBytes: 2048, intervalMs: 500 },
      callable: ['doThing'],
      dispatch: ['dispatch'],
      tasks: ['runTask'],
      registrySections: ['demo-app'],
      caps: { depth: 4, arrayItems: 10, stringBytes: 512 },
    }
    expect(validate(schema, { instrument: { state } })).toEqual([])
    expect(() => require('../lib/instrument/build').validateStateConfig({ state })).not.toThrow()
    expect(validate(schema.$defs.InstrumentStateConfig, state)).toEqual([])
    expect(validate(schema, { deviceLease: { enabled: 'no', hygiene: 'x' } })).toEqual([
      '$.deviceLease.enabled: expected boolean, got string',
      '$.deviceLease.hygiene: must be one of home, none',
    ])
  })

  it('uses the repository URL from package.json as $id', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
    const repo = String(pkg.repository.url)
      .replace(/^git\+/, '')
      .replace(/\.git$/, '')
    expect(schema.$id).toBe(repo)
  })

  it('is listed in package.json files', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
    expect(pkg.files).toContain('schema')
  })
})
