import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { sideload } = require('../lib/instrument/sideload')
const { collectFacts } = require('../lib/device-installed')

let tmp, zip
const buffer = Buffer.from('PK-fake-package')
const hash = crypto.createHash('sha256').update(buffer).digest('hex')
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-pkgbuf-'))
  zip = path.join(tmp, 'app.zip')
  fs.writeFileSync(zip, buffer)
})
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

const ok = { status: 200, headers: { get: () => null } }
function run(opts) {
  const seen = { facts: null, installs: [] }
  const fetch = async (url, init) => {
    if (/query\/active-app$/.test(url))
      return { ...ok, text: async () => '<active-app><app id="dev">S</app></active-app>' }
    if (/launch\/dev$/.test(url)) return { ...ok, text: async () => '' }
    if (init.headers && init.headers.Authorization) {
      seen.installs.push(init.body)
      return { ...ok, text: async () => 'Install Success' }
    }
    return { status: 401, headers: { get: () => 'Digest realm="r", nonce="n", qop="auth"' }, text: async () => '' }
  }
  const deps = {
    fetch,
    log: () => {},
    tcpProbe: async () => true,
    sleep: async () => {},
    activeTries: 2,
    collectFacts: async (a) => {
      seen.facts = a
      return { sha256: hash, size: buffer.length, manifest: {}, git: {} }
    },
    acquireForLane: async () => ({ lease: { release() {} } }),
  }
  return sideload({ rootDir: tmp }, { host: '192.0.2.5', password: 'pw', ...opts }, deps).then((code) => ({
    code,
    seen,
  }))
}
const packageReads = (spy) => spy.mock.calls.filter((c) => c[0] === zip).length

describe('sideload package buffer', () => {
  it('given { buffer, hash }, performs zero reads of the package file and passes the hash on', async () => {
    const spy = vi.spyOn(fs, 'readFileSync')
    try {
      const r = await run({ zip, pkg: { buffer, hash } })
      expect(r.code).toBe(0)
      expect(packageReads(spy)).toBe(0)
      expect(r.seen.facts.zipData).toBe(buffer)
      expect(r.seen.facts.sha256).toBe(hash)
      expect(r.seen.installs).toHaveLength(1)
    } finally {
      spy.mockRestore()
    }
  })
  it('given { buffer, hash }, does not need the file to exist', async () => {
    const r = await run({ zip: path.join(tmp, 'gone.zip'), pkg: { buffer, hash } })
    expect(r.code).toBe(0)
  })
  it('path-only call reads the package exactly once', async () => {
    const spy = vi.spyOn(fs, 'readFileSync')
    try {
      const r = await run({ zip })
      expect(r.code).toBe(0)
      expect(packageReads(spy)).toBe(1)
      expect(r.seen.facts.sha256).toBeUndefined()
    } finally {
      spy.mockRestore()
    }
  })
})

describe('collectFacts with a known hash', () => {
  it('does not hash the package again when sha256 is given, and hashes when it is not', async () => {
    const spy = vi.spyOn(crypto, 'createHash')
    try {
      const a = await collectFacts({ zipData: buffer, sha256: hash, cwd: tmp })
      expect(a.sha256).toBe(hash)
      expect(spy).not.toHaveBeenCalled()
      const b = await collectFacts({ zipData: buffer, cwd: tmp })
      expect(b.sha256).toBe(hash)
      expect(spy).toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
})
