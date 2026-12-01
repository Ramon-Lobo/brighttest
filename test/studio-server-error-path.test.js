import { describe, it, expect, vi } from 'vitest'
import { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
process.env.BRIGHTTEST_CACHE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-err-cache-')), 'devices.json')
const studio = require('../lib/studio/server.js')
const { failResponse, installProcessGuards } = studio._test

const fakeRes = (over = {}) => ({
  headersSent: false,
  writableEnded: false,
  writable: true,
  destroyed: false,
  writeHead: vi.fn(function () {
    this.headersSent = true
  }),
  end: vi.fn(function () {
    this.writableEnded = true
  }),
  destroy: vi.fn(),
  ...over,
})

describe('studio server error path', () => {
  it('a throw after writeHead ends the stream without a second writeHead', () => {
    const res = fakeRes()
    const log = vi.fn()
    res.writeHead(200, {})
    expect(() => failResponse(res, new Error('boom'), log)).not.toThrow()
    expect(res.writeHead).toHaveBeenCalledTimes(1)
    expect(res.end).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledTimes(1)
  })
  it('headersSent on a no-longer-writable response destroys the socket', () => {
    const res = fakeRes({ headersSent: true, writable: false })
    const log = vi.fn()
    failResponse(res, new Error('late'), log)
    expect(res.destroy).toHaveBeenCalledTimes(1)
    expect(res.writeHead).not.toHaveBeenCalled()
  })
  it('before headers it answers a JSON error', () => {
    const res = fakeRes()
    failResponse(res, Object.assign(new Error('nope'), { code: 'X' }), vi.fn())
    expect(res.writeHead).toHaveBeenCalledWith(502, expect.any(Object))
    expect(JSON.parse(res.end.mock.calls[0][0])).toEqual({ error: 'nope', code: 'X' })
  })
  it('never throws even when the response itself throws', () => {
    const res = fakeRes({
      headersSent: true,
      end: () => {
        throw new Error('x')
      },
    })
    expect(() => failResponse(res, new Error('e'), vi.fn())).not.toThrow()
  })

  const setup = () => {
    const proc = new EventEmitter()
    const log = vi.fn()
    const release = vi.fn(() => Promise.resolve())
    const exit = vi.fn()
    const timers = []
    const setTimer = (fn) => {
      timers.push(fn)
      return 0
    }
    const remove = installProcessGuards({ proc, log, release, exit, setTimer, timeoutMs: 10 })
    return { proc, log, release, exit, timers, remove }
  }
  it('an uncaught exception logs, releases once and exits once', async () => {
    const t = setup()
    t.proc.emit('uncaughtException', new Error('crash'))
    t.proc.emit('unhandledRejection', new Error('again'))
    await Promise.resolve()
    await Promise.resolve()
    expect(t.log).toHaveBeenCalledTimes(1)
    expect(t.release).toHaveBeenCalledTimes(1)
    expect(t.exit).toHaveBeenCalledTimes(1)
    expect(t.exit).toHaveBeenCalledWith(1)
  })
  it('a hung release is bounded by the timer', () => {
    const t = setup()
    t.release.mockReturnValue(new Promise(() => {}))
    t.proc.emit('unhandledRejection', new Error('r'))
    expect(t.exit).not.toHaveBeenCalled()
    t.timers[0]()
    expect(t.exit).toHaveBeenCalledTimes(1)
  })
  it('the handlers are removed on stop', () => {
    const t = setup()
    expect(t.proc.listenerCount('uncaughtException')).toBe(1)
    t.remove()
    expect(t.proc.listenerCount('uncaughtException')).toBe(0)
    expect(t.proc.listenerCount('unhandledRejection')).toBe(0)
  })
  it('a started server installs the guards and removes them when it closes', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-err-root-'))
    const proc = new EventEmitter()
    const server = await studio.start({
      host: '127.0.0.1',
      password: 'rokudev-test',
      port: 0,
      rootDir: root,
      processGuardOpts: { proc, exit: vi.fn() },
      leaseOpts: {
        acquireOpts: { dir: path.join(root, 'lease'), timers: false, identity: {}, foregroundCheck: false },
      },
    })
    expect(proc.listenerCount('uncaughtException')).toBe(1)
    await new Promise((r) => server.close(r))
    expect(proc.listenerCount('uncaughtException')).toBe(0)
    fs.rmSync(root, { recursive: true, force: true })
  })
})
