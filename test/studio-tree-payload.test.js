import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { createTreePayloadCache } = require('../lib/studio/tree-payload.js')
const sg = require('../lib/e2e/sgnodes.js')
const studio = require('../lib/studio/server.js')
const { createFakeRoku } = require('./fixtures/fake-roku/server.js')

describe('tree payload cache', () => {
  const mk = () => {
    let n = 0
    return {
      builds: () => n,
      build: async (t) => {
        n++
        return { nodes: t.nodes, tag: n }
      },
    }
  }

  it('builds once for the same tree object and again for a new one', async () => {
    const c = createTreePayloadCache()
    const b = mk()
    const t1 = { nodes: [1, 2] }
    const a = await c.get(t1, 's', b.build)
    expect(await c.get(t1, 's', b.build)).toBe(a)
    expect(b.builds()).toBe(1)
    await c.get({ nodes: [1, 2] }, 's', b.build)
    expect(b.builds()).toBe(2)
  })

  it('rebuilds the same tree when the extra key changes', async () => {
    const c = createTreePayloadCache()
    const b = mk()
    const t = { nodes: [] }
    await c.get(t, 'a', b.build)
    await c.get(t, 'b', b.build)
    expect(b.builds()).toBe(2)
  })

  it('concurrent requests share one build, and a failed build is not remembered', async () => {
    const c = createTreePayloadCache()
    const b = mk()
    const t = { nodes: [] }
    await Promise.all([c.get(t, 's', b.build), c.get(t, 's', b.build)])
    expect(b.builds()).toBe(1)
    const bad = {}
    await expect(
      c.get(bad, 's', async () => {
        throw new Error('x')
      }),
    ).rejects.toThrow('x')
    await expect(c.get(bad, 's', async () => ({ ok: 1 }))).resolves.toBeTruthy()
  })

  it('the body is valid JSON carrying the revision, and the revision tracks content', async () => {
    const c = createTreePayloadCache()
    const a = await c.get({}, 's', async () => ({ nodes: [1] }))
    const b = await c.get({}, 's', async () => ({ nodes: [1] }))
    const d = await c.get({}, 's', async () => ({ nodes: [2] }))
    expect(JSON.parse(a.body)).toEqual({ rev: a.rev, nodes: [1] })
    expect(b.rev).toBe(a.rev)
    expect(d.rev).not.toBe(a.rev)
    expect(JSON.parse((await c.get({}, 's', async () => ({}))).body)).toHaveProperty('rev')
  })
})

describe('/api/tree revision answers', () => {
  let dir, fake, server, port, prevPort, origFetch, reads, origStringify, stringifies
  const get = (p) =>
    new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: p }, (res) => {
          let b = ''
          res.on('data', (c) => (b += c))
          res.on('end', () => resolve({ status: res.statusCode, text: b, json: JSON.parse(b) }))
        })
        .on('error', reject)
    })
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-tree-payload-'))
    fake = createFakeRoku({ scenario: 'large-tree-6k', ecpPort: 0, installerPort: 0, consolePort: 0, debugPort: 0 })
    const a = await fake.start()
    prevPort = process.env.ROKU_ECP_PORT
    process.env.ROKU_ECP_PORT = String(a.ecpPort)
    process.env.BRIGHTTEST_LEASE_DIR = dir
    process.env.BRIGHTTEST_CACHE = path.join(dir, 'devices.json')
    origFetch = sg.fetchTree
    // One tree object for every read: the shape the large-tree cache gives the server while idle.
    let cached = null
    reads = 0
    sg.fetchTree = async (...args) => {
      reads++
      return (cached ||= await origFetch(...args))
    }
    server = await studio.start({
      host: '127.0.0.1',
      password: 'rokudev-test',
      port: 0,
      rootDir: dir,
      leaseOpts: { acquireOpts: { dir, timers: false, identity: {} }, tickMs: 20 },
    })
    port = server.address().port
  })
  afterEach(async () => {
    if (origStringify) JSON.stringify = origStringify
    sg.fetchTree = origFetch
    server.close()
    await fake.stop()
    if (prevPort === undefined) delete process.env.ROKU_ECP_PORT
    else process.env.ROKU_ECP_PORT = prevPort
    delete process.env.BRIGHTTEST_LEASE_DIR
    delete process.env.BRIGHTTEST_CACHE
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('returns a revision, answers unchanged for it, and sends the full payload for another', async () => {
    const full = await get('/api/tree')
    expect(full.status).toBe(200)
    expect(full.json.rev).toMatch(/^[\w-]{16}$/)
    expect(full.json.nodes.length).toBeGreaterThan(3000)
    const same = await get('/api/tree?have=' + full.json.rev)
    expect(same.json).toEqual({ unchanged: true, rev: full.json.rev })
    expect(same.text.length).toBeLessThan(100)
    const other = await get('/api/tree?have=nope')
    expect(other.text).toBe(full.text)
  })

  it('serialises the tree once across repeated idle polls of the large fake', async () => {
    const first = await get('/api/tree')
    origStringify = JSON.stringify
    stringifies = 0
    JSON.stringify = function (v, ...r) {
      if (v && Array.isArray(v.nodes)) stringifies++
      return origStringify.call(this, v, ...r)
    }
    for (let i = 0; i < 5; i++) await get('/api/tree?have=' + first.json.rev)
    for (let i = 0; i < 3; i++) expect((await get('/api/tree')).text).toBe(first.text)
    expect(stringifies).toBe(0)
    expect(reads).toBe(9)
  })
})
