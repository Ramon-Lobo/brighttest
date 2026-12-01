import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'module'
import http from 'http'

const require = createRequire(import.meta.url)
const { startHub } = require('../lib/instrument/hub.js')

const TOKEN = 'tok-routes-0123456789'
const cleanups = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
})

// A proxy double with a ruleSet so the control route is mounted too.
const proxy = {
  ruleSet: {},
  handle(_req, res, target) {
    res.writeHead(200)
    res.end(`proxied:${target}`)
  },
  requests() {
    return []
  },
}

async function boot({ held = { v: true }, withProxy = true, devicePeer } = {}) {
  const lease = { held: () => held.v, onLost() {}, leaseId: 'lr1' }
  const hub = await startHub({
    lease,
    tokens: [TOKEN],
    ...(withProxy ? { netProxy: proxy } : {}),
    ...(devicePeer ? { mode: 'device', devicePeer } : {}),
  })
  cleanups.push(() => hub.stop())
  return hub
}

function call(hub, method, path, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: hub.port, method, path }, (res) => {
      let data = ''
      res.on('data', (c) => {
        data += c
      })
      res.on('end', () => resolve({ status: res.statusCode, body: data }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

const BT = `/bt/${TOKEN}`

describe('hub route table: each route answers', () => {
  it('hello (GET and POST), cmd (GET), events (POST), state (GET)', async () => {
    const hub = await boot()
    const hello = await call(hub, 'GET', `${BT}/hello`)
    expect(hello.status).toBe(200)
    expect(JSON.parse(hello.body).session).toBe(hub.sessionId)
    expect((await call(hub, 'POST', `${BT}/hello`)).status).toBe(200)
    const cmd = await call(hub, 'GET', `${BT}/cmd?after=0&session=${hub.sessionId}`)
    expect([200, 204]).toContain(cmd.status)
    const ev = await call(hub, 'POST', `${BT}/events?session=${hub.sessionId}`, '')
    expect(ev.status).toBe(200)
    expect(JSON.parse(ev.body)).toEqual({ accepted: 0, rejected: 0 })
    expect((await call(hub, 'GET', `${BT}/state`)).status).not.toBe(404)
  })
  it('net proxy route hands the raw target to the proxy', async () => {
    const hub = await boot()
    const r = await call(hub, 'GET', `${BT}/net/;https://api.test/v1/a?x=1`)
    expect(r).toEqual({ status: 200, body: 'proxied:https://api.test/v1/a?x=1' })
  })
  it('net control route accepts POST and reaches the control handler', async () => {
    const hub = await boot()
    const r = await call(hub, 'POST', `${BT}/ctl/net/nosuchop`, '{}')
    expect(JSON.parse(r.body).error).toMatch(/unknown net op/) // the control handler answered, not the dispatcher
  })
  it('a stale session on cmd and events answers 409 with the resync body', async () => {
    const hub = await boot()
    for (const [m, p] of [
      ['GET', `${BT}/cmd?session=other`],
      ['POST', `${BT}/events?session=other`],
    ]) {
      const r = await call(hub, m, p, '')
      expect(r.status).toBe(409)
      expect(JSON.parse(r.body)).toEqual({ resync: true, session: hub.sessionId })
    }
  })
})

describe('hub route table: refusals answer 404 with no body', () => {
  const bad = [
    ['unknown route', 'GET', `${BT}/nope`],
    ['extra path segment', 'GET', `${BT}/hello/extra`],
    ['not under /bt', 'GET', `/other/${TOKEN}/hello`],
    ['wrong token on hello', 'GET', '/bt/wrong/hello'],
    ['wrong token on cmd', 'GET', '/bt/wrong/cmd'],
    ['wrong token on events', 'POST', '/bt/wrong/events'],
    ['wrong token on state', 'GET', '/bt/wrong/state'],
    ['wrong token on net', 'GET', '/bt/wrong/net/;https://api.test/'],
    ['wrong token on ctl', 'POST', '/bt/wrong/ctl/net/x'],
    ['wrong method on cmd', 'POST', `${BT}/cmd`],
    ['wrong method on events', 'GET', `${BT}/events`],
    ['wrong method on ctl', 'GET', `${BT}/ctl/net/x`],
    ['net with empty target', 'GET', `${BT}/net/;`],
  ]
  for (const [name, method, path] of bad) {
    it(name, async () => {
      const hub = await boot()
      const r = await call(hub, method, path, method === 'POST' ? '' : undefined)
      expect(r).toEqual({ status: 404, body: '' })
    })
  }
  it('net and control routes are 404 when no proxy is mounted', async () => {
    const hub = await boot({ withProxy: false })
    expect(await call(hub, 'GET', `${BT}/net/;https://api.test/`)).toEqual({ status: 404, body: '' })
    expect(await call(hub, 'POST', `${BT}/ctl/net/x`, '{}')).toEqual({ status: 404, body: '' })
  })
})

describe('hub route table: lease lost', () => {
  it('answers 423 on every route once peer and token pass, and 404 still for a wrong token', async () => {
    const held = { v: true }
    const hub = await boot({ held })
    held.v = false
    const cases = [
      ['GET', `${BT}/hello`],
      ['POST', `${BT}/hello`],
      ['GET', `${BT}/cmd`],
      ['POST', `${BT}/events`],
      ['GET', `${BT}/state`],
      ['GET', `${BT}/net/;https://api.test/`],
      ['POST', `${BT}/ctl/net/x`],
    ]
    for (const [m, p] of cases) {
      const r = await call(hub, m, p, m === 'POST' ? '' : undefined)
      expect({ p, status: r.status, body: r.body }).toEqual({ p, status: 423, body: '' })
    }
    expect(await call(hub, 'GET', '/bt/wrong/hello')).toEqual({ status: 404, body: '' })
    expect(await call(hub, 'GET', `${BT}/nope`)).toEqual({ status: 404, body: '' })
  })
})

describe('hub route table: wrong peer', () => {
  it('a device-mode hub refuses a non-device peer with 404 on every route', async () => {
    const hub = await boot({ devicePeer: '10.255.255.1' })
    for (const [m, p] of [
      ['GET', `${BT}/hello`],
      ['GET', `${BT}/cmd`],
      ['POST', `${BT}/events`],
      ['GET', `${BT}/net/;https://api.test/`],
    ]) {
      expect(await call(hub, m, p, m === 'POST' ? '' : undefined)).toEqual({ status: 404, body: '' })
    }
  })
})
