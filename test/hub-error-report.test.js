import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'module'
import http from 'http'

const require = createRequire(import.meta.url)
const { startHub } = require('../lib/instrument/hub.js')

const TOKEN = 'tok-abcdef0123456789'
const hubs = []
afterEach(async () => {
  while (hubs.length) await hubs.pop().stop()
})

const lease = () => {
  const l = { leaseId: 'l1', held: () => true, onLost: () => {} }
  return l
}
async function start(o = {}) {
  const hub = await startHub({ host: '127.0.0.1', port: 0, mode: 'headless', lease: lease(), tokens: [TOKEN], ...o })
  hubs.push(hub)
  return hub
}
function get(hub, p) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port: hub.port, path: p }, (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode))
      })
      .on('error', reject)
  })
}
const boomProxy = (msg) => ({
  handle: async () => {
    throw new Error(msg)
  },
})

describe('hub handler faults', () => {
  it('answers 500 and calls onError when the handler throws after the token check passed', async () => {
    const errors = []
    const hub = await start({ netProxy: boomProxy(`proxy broke for ${TOKEN}`), onError: (e) => errors.push(e) })
    expect(await get(hub, `/bt/${TOKEN}/net/;http://x.test/a`)).toBe(500)
    expect(errors).toHaveLength(1)
    expect(errors[0].message).toContain('proxy broke')
    expect(errors[0].stack).toContain('proxy broke')
    expect(errors[0].message + errors[0].stack).not.toContain(TOKEN)
  })

  it('a wrong token keeps its bare 404 and never reaches the hook', async () => {
    const errors = []
    const hub = await start({ netProxy: boomProxy('x'), onError: (e) => errors.push(e) })
    expect(await get(hub, '/bt/wrong-token/net/;http://x.test/a')).toBe(404)
    expect(await get(hub, '/bt/wrong-token/cmd')).toBe(404)
    expect(errors).toHaveLength(0)
  })

  it('writes the fault to stderr by default', async () => {
    const writes = []
    const orig = process.stderr.write
    process.stderr.write = (s) => {
      writes.push(String(s))
      return true
    }
    try {
      const hub = await start({ netProxy: boomProxy('default sink fault') })
      expect(await get(hub, `/bt/${TOKEN}/net/;http://x.test/a`)).toBe(500)
    } finally {
      process.stderr.write = orig
    }
    expect(writes.join('')).toContain('default sink fault')
  })
})
