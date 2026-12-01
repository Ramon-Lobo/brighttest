import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const sg = require('../lib/e2e/sgnodes.js')
const studio = require('../lib/studio/server.js')
const { createFakeRoku } = require('./fixtures/fake-roku/server.js')

// /api/tree carries the tree read's dropped-tag warnings (array of strings, as the e2e output shows them);
// the field is absent when the read dropped nothing.
let dir, fake, server, port, prevPort, origFetch, extra
function get(p) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: p }, (res) => {
        let b = ''
        res.on('data', (c) => (b += c))
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b) }))
      })
      .on('error', reject)
  })
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-tree-warn-'))
  fake = createFakeRoku({ scenario: 'healthy', ecpPort: 0, installerPort: 0, consolePort: 0, debugPort: 0 })
  const a = await fake.start()
  prevPort = process.env.ROKU_ECP_PORT
  process.env.ROKU_ECP_PORT = String(a.ecpPort)
  process.env.BRIGHTTEST_LEASE_DIR = dir
  process.env.BRIGHTTEST_CACHE = path.join(dir, 'devices.json')
  origFetch = sg.fetchTree
  extra = undefined
  sg.fetchTree = async (...args) => {
    const t = await origFetch(...args)
    return extra ? { ...t, warnings: extra } : t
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
  sg.fetchTree = origFetch
  server.close()
  await fake.stop()
  if (prevPort === undefined) delete process.env.ROKU_ECP_PORT
  else process.env.ROKU_ECP_PORT = prevPort
  delete process.env.BRIGHTTEST_LEASE_DIR
  delete process.env.BRIGHTTEST_CACHE
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('/api/tree warnings', () => {
  it('passes a dropped-tag warning through to the tree response', async () => {
    extra = ['1 element tag(s) could not be parsed and were dropped']
    const r = await get('/api/tree')
    expect(r.status).toBe(200)
    expect(r.json.warnings).toEqual(extra)
  })
  it('omits the field when the read dropped nothing', async () => {
    const r = await get('/api/tree')
    expect(r.status).toBe(200)
    expect(r.json).not.toHaveProperty('warnings')
  })
})
