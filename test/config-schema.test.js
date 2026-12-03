import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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

// Parse `export interface X { ... }` bodies into { X: [{name, optional}] } (top-level members only).
function parseInterfaces(src) {
  const out = {}
  const re = /export interface (\w+) \{/g
  let m
  while ((m = re.exec(src))) {
    let depth = 1
    let i = re.lastIndex
    let body = ''
    while (depth > 0 && i < src.length) {
      const c = src[i++]
      if (c === '{') depth++
      else if (c === '}') depth--
      if (depth > 0) body += depth === 1 ? c : c === '\n' ? c : ' '
    }
    out[m[1]] = [...body.matchAll(/^\s*(\w+)(\?)?:/gm)].map((x) => ({ name: x[1], optional: !!x[2] }))
  }
  return out
}

describe('brighttest.schema.json', () => {
  it('validates every example brighttest.json', () => {
    const dirs = fs.readdirSync(path.join(root, 'examples'))
    const files = dirs.map((d) => path.join(root, 'examples', d, 'brighttest.json')).filter((f) => fs.existsSync(f))
    expect(files.length).toBeGreaterThanOrEqual(7)
    for (const f of files) {
      expect(validate(schema, JSON.parse(fs.readFileSync(f, 'utf8'))), f).toEqual([])
    }
  })

  it('names every field of BrighttestConfig and the nested interfaces', () => {
    const ifaces = parseInterfaces(dts)
    const defFor = { BrighttestConfig: schema }
    for (const name of Object.keys(schema.$defs)) defFor[name] = schema.$defs[name]
    const covered = [
      'BrighttestConfig',
      'DeviceLeaseConfig',
      'DeviceInfoConfig',
      'BuildsConfig',
      'InstrumentNetConfig',
      'InstrumentStateConfig',
      'InstrumentConfig',
    ]
    for (const name of covered) {
      const props = Object.keys(defFor[name].properties)
      expect(props.sort(), name).toEqual(ifaces[name].map((f) => f.name).sort())
    }
    // studio is an inline type in BrighttestConfig; check its keys against the StudioConfig def.
    expect(Object.keys(schema.$defs.StudioConfig.properties).sort()).toEqual(['feed', 'feedWarning'])
    expect(Object.keys(schema.$defs.StudioConfig.properties.feed.properties).sort()).toEqual([
      'device',
      'fps',
      'quality',
      'width',
    ])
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

  it('is listed in package.json files', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
    expect(pkg.files).toContain('schema')
  })
})
