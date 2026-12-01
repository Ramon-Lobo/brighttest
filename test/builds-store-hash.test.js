import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { openStore, sha256Hex } = require('../lib/builds/store')
const { inspectPackage } = require('../lib/builds/inspect')
const { makeZip, plainEntries } = require('./support/zipgen')

let tmp
let spy
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-store-hash-'))
})
afterEach(() => {
  if (spy) spy.mockRestore()
  spy = null
  fs.rmSync(tmp, { recursive: true, force: true })
})

const zip = () => makeZip(plainEntries([{ name: 'source/n.brs', data: "' sample\n" }]))
const mk = () =>
  openStore({ cfg: { builds: {} }, rootDir: null, home: tmp, env: { BRIGHTTEST_BUILDS_DIR: path.join(tmp, 's') } })
const hashCalls = () => spy.mock.calls.filter((c) => c[0] === 'sha256').length

describe('store.add known hash', () => {
  it('computes exactly one hash for a bare buffer', async () => {
    const buf = zip()
    spy = vi.spyOn(crypto, 'createHash')
    const r = await mk().add(buf, { filename: 'a.zip' })
    expect(hashCalls()).toBe(1)
    expect(r.record.sha256).toBe(sha256Hex(buf))
  })
  it('computes zero hashes when the caller passes the hash', async () => {
    const buf = zip()
    const known = sha256Hex(buf)
    spy = vi.spyOn(crypto, 'createHash')
    const r = await mk().add(buf, { filename: 'a.zip', sha256: known })
    expect(hashCalls()).toBe(0)
    expect(r.record.sha256).toBe(known)
  })
  it('ignores a malformed passed hash and computes one', async () => {
    const buf = zip()
    spy = vi.spyOn(crypto, 'createHash')
    const r = await mk().add(buf, { filename: 'a.zip', sha256: 'nope' })
    expect(hashCalls()).toBe(1)
    expect(r.record.sha256).toBe(sha256Hex(buf))
  })
  it('inspectPackage honours the option and falls back without it', async () => {
    const buf = zip()
    const known = sha256Hex(buf)
    spy = vi.spyOn(crypto, 'createHash')
    expect((await inspectPackage(buf, undefined, { sha256: known })).sha256).toBe(known)
    expect(hashCalls()).toBe(0)
    expect((await inspectPackage(buf)).sha256).toBe(known)
    expect(hashCalls()).toBe(1)
  })
})
