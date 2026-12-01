import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
import { Readable } from 'node:stream'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const buildsRoutes = require('../lib/studio/builds-routes.js')
const { makeZip, plainEntries } = require('./support/zipgen')

// The install job tells the server when it starts and ends (d.onActiveChange), so state reads that overlapped it are dropped.
const rec = { id: 'b1' }
function boot({ gate = async () => true, host = () => '127.0.0.1', install } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-builds-active-'))
  const zip = makeZip(plainEntries())
  const changes = []
  const b = buildsRoutes.create({
    rootDir: dir,
    env: {},
    sl: { holding: true, during: (fn) => fn(new AbortController().signal), lease: null },
    d: {
      sim: () => false,
      hasTarget: () => true,
      device: () => null,
      host,
      password: () => 'pw-fixture',
      activeRun: () => null,
      leaseDir: dir,
      onActiveChange: () => changes.push(b.active() ? 'start' : 'end'),
    },
    seams: {
      store: { get: () => rec, blob: () => zip, recordInstall: async () => {} },
      collectFacts: async () => ({}),
      installPackage: install || (async () => ({ ok: true, code: 'OK', active: true })),
    },
  })
  const res = {
    code: null,
    writeHead(c) {
      this.code = c
    },
    end() {},
  }
  const call = () =>
    b.handle({
      p: '/api/builds/b1/install',
      req: Object.assign(Readable.from([Buffer.from('{}')]), { method: 'POST' }),
      res,
      url: new URL('http://localhost/api/builds/b1/install'),
      ctx: { gate },
    })
  return { b, res, call, changes, dir }
}
const settle = async (b) => {
  for (let i = 0; i < 200 && b.active(); i++) await new Promise((r) => setTimeout(r, 10))
}

describe('install job reports active changes', () => {
  it('fires on job start and again on finish', async () => {
    const t = boot()
    await t.call()
    expect(t.res.code).toBe(202)
    await settle(t.b)
    expect(t.changes).toEqual(['start', 'end'])
    t.b.close()
  })
  it('fires when the lease gate refuses (423 already sent)', async () => {
    const t = boot({ gate: async () => false })
    await t.call()
    expect(t.changes).toEqual(['start', 'end'])
    expect(t.b.active()).toBeNull()
    t.b.close()
  })
  it('fires when the gate throws', async () => {
    const t = boot({
      gate: async () => {
        throw new Error('boom')
      },
    })
    await t.call()
    expect(t.changes).toEqual(['start', 'end'])
    expect(t.b.active()).toBeNull()
    t.b.close()
  })
  it('fires when there is no host', async () => {
    const t = boot({ host: () => null })
    await t.call()
    expect(t.res.code).toBe(400)
    expect(t.changes).toEqual(['start', 'end'])
    t.b.close()
  })
})
