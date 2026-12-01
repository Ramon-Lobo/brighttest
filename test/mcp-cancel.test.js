import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import { PassThrough } from 'node:stream'
const require = createRequire(import.meta.url)
const { createMcpServer } = require('../lib/mcp/server')
const { TOOLS } = require('../lib/mcp/tools')

const FAKE = 'fake_cancel_wait'
const state = { started: null, stops: 0, releases: 0, release: null }

function installFake() {
  TOOLS.push({
    name: FAKE,
    description: 'test only',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    lease: false,
    handler: (_args, _s, call) =>
      new Promise((resolve) => {
        state.started()
        call.signal.addEventListener('abort', () => {
          state.stops++
          resolve({ stopped: true })
        })
      }).finally(() => {
        state.releases++
      }),
  })
}

let server, input, lines, errs
function boot() {
  input = new PassThrough()
  const output = new PassThrough()
  const errput = new PassThrough()
  lines = []
  errs = ''
  let buf = ''
  output.on('data', (d) => {
    buf += d
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      lines.push(JSON.parse(buf.slice(0, i)))
      buf = buf.slice(i + 1)
    }
  })
  errput.on('data', (d) => {
    errs += d
  })
  server = createMcpServer({ input, output, errput, env: {}, cwd: process.cwd() })
}
const send = (m) => input.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
const until = async (fn) => {
  for (let i = 0; i < 5000 && !fn(); i++) await new Promise((r) => setImmediate(r))
  expect(fn()).toBeTruthy()
}

afterEach(async () => {
  const i = TOOLS.findIndex((t) => t.name === FAKE)
  if (i >= 0) TOOLS.splice(i, 1)
  if (server) {
    input.end()
    await server.done
  }
})

async function start() {
  state.stops = 0
  state.releases = 0
  installFake()
  boot()
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
  await until(() => lines.some((m) => m.id === 1))
}

describe('notifications/cancelled', () => {
  it('stops the live call, runs its cleanup once, and sends no response for it', async () => {
    await start()
    const started = new Promise((r) => {
      state.started = r
    })
    send({ id: 7, method: 'tools/call', params: { name: FAKE, arguments: {} } })
    await started
    send({ method: 'notifications/cancelled', params: { requestId: 7 } })
    await until(() => state.releases === 1)
    send({ id: 8, method: 'ping' }) // ordering barrier: processed after the cancel
    await until(() => lines.some((m) => m.id === 8))
    expect(state.stops).toBe(1)
    expect(state.releases).toBe(1)
    expect(lines.some((m) => m.id === 7)).toBe(false)
    expect(errs).toContain('cancelling request 7')
    send({ method: 'notifications/cancelled', params: { requestId: 7 } }) // already finished: ignored
    send({ id: 9, method: 'ping' })
    await until(() => lines.some((m) => m.id === 9))
    expect(state.stops).toBe(1)
    expect(lines.some((m) => m.id === 7)).toBe(false)
  })

  it('ignores unknown ids, the initialize id and malformed params without any reply', async () => {
    await start()
    const started = new Promise((r) => {
      state.started = r
    })
    send({ id: 7, method: 'tools/call', params: { name: FAKE, arguments: {} } })
    await started
    const before = lines.length
    send({ method: 'notifications/cancelled', params: { requestId: 999 } })
    send({ method: 'notifications/cancelled', params: { requestId: 1 } })
    send({ method: 'notifications/cancelled', params: { requestId: { x: 1 } } })
    send({ method: 'notifications/cancelled', params: null })
    send({ method: 'notifications/cancelled' })
    send({ id: 8, method: 'ping' })
    await until(() => lines.some((m) => m.id === 8))
    expect(lines.length).toBe(before + 1)
    expect(state.stops).toBe(0)
    expect(errs).not.toContain('cancelling')
    send({ method: 'notifications/cancelled', params: { requestId: 7 } })
    await until(() => state.releases === 1)
  })
})
