import { describe, it, expect } from 'vitest'
import { createRequire } from 'module'
import fs from 'fs'
import os from 'os'
import path from 'path'

const require = createRequire(import.meta.url)
const { Session } = require('../lib/mcp/server.js')

describe('MCP config loader', () => {
  it('throws CONFIG_INVALID naming the file, without quoting its content, on a malformed brighttest.json', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-cfgload-'))
    try {
      fs.writeFileSync(path.join(cwd, 'brighttest.json'), '{ "secret": "TOP-SECRET-VALUE", oops')
      const s = new Session({ cwd })
      let err
      try {
        s.loadCfg()
      } catch (e) {
        err = e
      }
      expect(err && err.code).toBe('CONFIG_INVALID')
      expect(err.message).toContain(path.join(cwd, 'brighttest.json'))
      expect(err.message).not.toContain('TOP-SECRET-VALUE')
      expect(() => s.netRedactConfig()).toThrow(/CONFIG_INVALID|cannot load/)
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('a missing brighttest.json is the defaults', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-cfgload-'))
    try {
      expect(new Session({ cwd }).loadCfg().stagingDir).toMatch(/\.brighttest$/)
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })
})
