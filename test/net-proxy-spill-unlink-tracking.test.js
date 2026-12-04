import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'module'
import fs from 'fs'
import os from 'os'
import path from 'path'

const require = createRequire(import.meta.url)
const { startHarness, request } = require('./fixtures/net/harness.js')

const cleanups = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
})

function deferred() {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('proxy spill I/O tracking', () => {
  it('settled() waits for the cleanup unlink of a body evicted before its spill write landed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-unlink-'))
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
    const bodyDir = path.join(dir, 'bodies')

    // Hold the spill write and the cleanup unlink on gates; both still do the real file work.
    const realWrite = fs.promises.writeFile
    const realUnlink = fs.promises.unlink
    const writeGate = deferred()
    const unlinkGate = deferred()
    const unlinkStarted = deferred()
    fs.promises.writeFile = async (...a) => {
      await writeGate.promise
      return realWrite.apply(fs.promises, a)
    }
    fs.promises.unlink = async (...a) => {
      unlinkStarted.resolve()
      await unlinkGate.promise
      return realUnlink.apply(fs.promises, a)
    }
    cleanups.push(() => {
      fs.promises.writeFile = realWrite
      fs.promises.unlink = realUnlink
    })

    const h = await startHarness({ bodyDir, spillBytes: 1024, ringMax: 1 })
    cleanups.push(() => h.stop())
    h.proxy.ruleSet.addConfig([
      { url: 'https://h.test/big', status: 200, body: 'r'.repeat(5 * 1024) },
      { url: 'https://h.test/small', status: 200, body: 'ok' },
    ])
    await request(`${h.base}https://h.test/big`) // spill write is now held
    await request(`${h.base}https://h.test/small`) // evicts the first entry before its write lands
    expect(h.proxy.size).toBe(1)

    let done = false
    const settled = h.proxy.settled().then(() => {
      done = true
    })
    writeGate.resolve() // the write lands on an already evicted body, so the cleanup unlink starts
    await unlinkStarted.promise
    await new Promise((r) => setImmediate(r)) // drain every queued microtask: an untracked unlink would show by now
    expect(done).toBe(false) // unlink still held: settled() must not have resolved
    unlinkGate.resolve()
    await settled
    expect(done).toBe(true)
    expect(fs.existsSync(bodyDir) ? fs.readdirSync(bodyDir) : []).toEqual([])
  })
})
