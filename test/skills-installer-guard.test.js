import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { removeInside, INSTALL_STEPS } = require('../lib/skills/installer')

let tmp, root, outside
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-guard-'))
  root = path.join(tmp, 'root')
  outside = path.join(tmp, 'outside')
  fs.mkdirSync(root)
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'x')
  fs.writeFileSync(path.join(root, 'mine.txt'), 'x')
})
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

describe('installer delete guard', () => {
  test('removes a path inside the root', () => {
    removeInside(root, path.join(root, 'mine.txt'), { force: true })
    expect(fs.existsSync(path.join(root, 'mine.txt'))).toBe(false)
  })
  test('refuses a path outside the root and leaves it', () => {
    expect(() => removeInside(root, path.join(outside, 'keep.txt'), { force: true })).toThrow(
      /refusing to delete outside/,
    )
    expect(() => removeInside(root, path.join(root, '..', 'outside'), { recursive: true, force: true })).toThrow(
      /refusing/,
    )
    expect(fs.existsSync(path.join(outside, 'keep.txt'))).toBe(true)
  })
  test('refuses the root itself', () => {
    expect(() => removeInside(root, root, { recursive: true, force: true })).toThrow(/refusing/)
    expect(fs.existsSync(root)).toBe(true)
  })
  test('refuses a path reached through a symlinked parent that resolves outside', () => {
    fs.symlinkSync(outside, path.join(root, 'link'), 'dir')
    expect(() => removeInside(root, path.join(root, 'link', 'keep.txt'), { force: true })).toThrow(/refusing/)
    expect(fs.existsSync(path.join(outside, 'keep.txt'))).toBe(true)
  })
})

describe('install step order', () => {
  test('is a fixed list', () => {
    expect(INSTALL_STEPS).toEqual(['migrate', 'skills', 'agents', 'safety'])
  })
})
