import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { build } = require('../lib/instrument/build')
const { loadConfig } = require('../lib/config')

let tmp
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-readonce-'))
})
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

describe('build reads the package once', () => {
  it('reads the output package once and gives store.add and the caller the same buffer and hash', async () => {
    const dir = path.join(tmp, 'app')
    fs.mkdirSync(path.join(dir, 'source'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'manifest'), 'title=t\nmajor_version=1\nminor_version=0\nbuild_version=1\n')
    fs.writeFileSync(path.join(dir, 'source/main.brs'), 'sub main()\nend sub\n')
    const cfg = { ...loadConfig(dir), rootDir: dir, stagingDir: path.join(tmp, 'stage') }
    const out = path.join(dir, 'out.zip')
    const adds = []
    const store = {
      add: async (buf, o) => {
        adds.push({ buf, o })
        return { created: true, record: { id: 'abcd1234' } }
      },
    }
    const spy = vi.spyOn(fs, 'readFileSync')
    let r, calls
    process.env.BRIGHTTEST_HUB_TOKEN = 'a'.repeat(32)
    try {
      r = await build(cfg, { out, net: true, store, storeRootDir: tmp, log: () => {} })
    } finally {
      calls = spy.mock.calls.slice()
      spy.mockRestore()
      delete process.env.BRIGHTTEST_HUB_TOKEN
    }
    expect(r.exitCode).toBe(0)
    const zipReads = calls.filter((c) => typeof c[0] === 'string' && /\.zip$/.test(c[0])).length
    expect(zipReads).toBe(1)
    const disk = fs.readFileSync(out)
    const hash = crypto.createHash('sha256').update(disk).digest('hex')
    expect(adds).toHaveLength(1)
    expect(adds[0].o.sha256).toBe(hash)
    expect(Buffer.compare(adds[0].buf, disk)).toBe(0)
    expect(r.pkg.hash).toBe(hash)
    expect(r.pkg.buffer).toBe(adds[0].buf)
  }, 60000)
})
