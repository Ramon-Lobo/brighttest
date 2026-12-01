import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const { createFakeRoku } = require('./fixtures/fake-roku/server.js')
const { createDevice, deviceInfoCache, DEVICE_INFO_TTL_MS } = require('../lib/e2e/ecp.js')

let fake, addr
beforeEach(async () => {
  deviceInfoCache.clear()
  fake = createFakeRoku({ scenario: 'healthy' })
  addr = await fake.start()
})
afterEach(async () => {
  await fake.stop()
  deviceInfoCache.clear()
})

const dev = (now) => createDevice({ host: '127.0.0.1', ecpPort: addr.ecpPort, now })
const infoGets = () => fake.log.filter((r) => r.endpoint === '/query/device-info').length

describe('device-info cache', () => {
  it('serves repeated reads from one GET and shares it across handles', async () => {
    let t = 1000
    const a = dev(() => t),
      b = dev(() => t)
    await a.deviceInfo()
    await a.deviceCapabilities()
    await b.deviceInfo()
    expect(infoGets()).toBe(1)
  })

  it('refetches once the TTL has passed', async () => {
    let t = 1000
    const a = dev(() => t)
    await a.deviceInfo()
    t += DEVICE_INFO_TTL_MS
    await a.deviceInfo()
    expect(infoGets()).toBe(2)
  })

  it('does not keep a failed read', async () => {
    let t = 1000
    const a = createDevice({ host: '127.0.0.1', ecpPort: 1, now: () => t })
    await expect(a.deviceInfo()).rejects.toThrow()
    expect(deviceInfoCache.size).toBe(0)
    const b = dev(() => t)
    await b.deviceInfo()
    expect(infoGets()).toBe(1)
  })
})
