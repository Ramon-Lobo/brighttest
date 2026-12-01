import { describe, it, expect } from 'vitest'
import { createRequire } from 'module'
import fs from 'fs'
import os from 'os'
import path from 'path'

const require = createRequire(import.meta.url)
const { resolveEngine } = require('../lib/engines.js')

function root(pkgJson) {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-engine-'))
  const d = path.join(r, 'node_modules', 'rooibos-roku')
  fs.mkdirSync(d, { recursive: true })
  if (pkgJson !== null) fs.writeFileSync(path.join(d, 'package.json'), pkgJson)
  return r
}

describe('engine lookup', () => {
  it('reports a corrupt package.json as ENGINE_CORRUPT, naming the cause but not the content', () => {
    const r = root('{ "name": "SECRET-BODY", oops')
    try {
      let err
      try {
        resolveEngine('rooibos', 'stock', { paths: [r] })
      } catch (e) {
        err = e
      }
      expect(err && err.code).toBe('ENGINE_CORRUPT')
      expect(err.message).toContain('not valid JSON')
      expect(err.message).not.toContain('SECRET-BODY')
    } finally {
      fs.rmSync(r, { recursive: true, force: true })
    }
  })

  it('reports an absent engine as ENGINE_MISSING', () => {
    const r = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-engine-'))
    try {
      let err
      try {
        resolveEngine('rooibos', 'stock', { paths: [r] })
      } catch (e) {
        err = e
      }
      expect(err && err.code).toBe('ENGINE_MISSING')
    } finally {
      fs.rmSync(r, { recursive: true, force: true })
    }
  })

  it('an intact package still resolves', () => {
    const r = root(JSON.stringify({ name: 'rooibos-roku', version: '5.0.0', bin: 'x.js' }))
    try {
      expect(resolveEngine('rooibos', 'stock', { paths: [r] }).version).toBe('5.0.0')
    } finally {
      fs.rmSync(r, { recursive: true, force: true })
    }
  })
})
