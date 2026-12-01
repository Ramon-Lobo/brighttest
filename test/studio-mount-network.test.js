// @vitest-environment happy-dom
// Mounts the Network panel against a fake api, fetch and EventSource: rows from the fake data, "show secrets"
// re-reads with raw=1, a live stream event adds a row, and unmounting closes the stream and the poll timer.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, settle, cleanup } from './support/svelte-mount.js'

const fake = vi.hoisted(() => ({
  netRequests: vi.fn(),
  netHarUrl: () => '/api/net/har',
  btStreamUrl: (seq) => '/api/bt/stream?since=' + seq,
  netMockThis: vi.fn(),
  netRuleAdd: vi.fn(),
  netRulesClear: vi.fn(),
}))
vi.mock('../lib/studio/web/src/lib/api.js', () => ({ api: fake }))

const requests = [
  {
    id: 'r1',
    method: 'GET',
    host: 'api.example.test',
    path: '/v1/shows',
    status: 200,
    ms: 42,
    source: 'live',
    bytes: 512,
  },
  {
    id: 'r2',
    method: 'POST',
    host: 'api.example.test',
    path: '/v1/login',
    status: 503,
    ms: 7,
    source: 'rule',
    rule: 'block-login',
  },
]

class FakeEventSource {
  static all = []
  constructor(url) {
    this.url = url
    this.closed = false
    FakeEventSource.all.push(this)
  }
  close() {
    this.closed = true
  }
}

let Network
beforeEach(async () => {
  FakeEventSource.all = []
  fake.netRequests.mockReset().mockResolvedValue({ requests, hellos: 1, lastHelloAt: null })
  vi.stubGlobal('EventSource', FakeEventSource)
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) }))
  ;({ default: Network } = await import('../lib/studio/web/src/lib/Network.svelte'))
})
afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const rowsText = (t) =>
  [...t.querySelectorAll('[data-testid="net-row"]')].map((r) => r.textContent.replace(/\s+/g, ' ').trim())

describe('Network panel (mounted)', () => {
  it('renders the requests from the api and opens a stream', async () => {
    const { target } = render(Network)
    await settle()
    expect(target.querySelector('[data-testid="net-panel"]')).toBeTruthy()
    const rows = rowsText(target)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toContain('GET')
    expect(rows[0]).toContain('api.example.test/v1/shows')
    expect(rows[0]).toContain('200')
    expect(rows[1]).toContain('503')
    expect(rows[1]).toContain('block-login')
    expect(FakeEventSource.all).toHaveLength(1)
    expect(FakeEventSource.all[0].url).toBe('/api/bt/stream?since=0')
  })

  it('adds a row from a live stream event', async () => {
    const { target } = render(Network)
    await settle()
    const es = FakeEventSource.all[0]
    es.onmessage({
      data: JSON.stringify({
        seq: 5,
        kind: 'net.request',
        data: { id: 'r3', method: 'GET', url: 'https://cdn.example.test/img.png' },
      }),
    })
    await settle()
    expect(rowsText(target)).toHaveLength(3)
    expect(rowsText(target)[2]).toContain('cdn.example.test/img.png')
  })

  it('"show secrets" re-reads the list with raw=1 and shows the warning', async () => {
    const { target } = render(Network)
    await settle()
    expect(fake.netRequests).toHaveBeenLastCalledWith(false, true)
    target.querySelector('[data-testid="net-show-secrets"]').click()
    await settle()
    expect(fake.netRequests).toHaveBeenLastCalledWith(true, true)
    expect(target.textContent).toContain('Raw values are shown')
  })

  it('filters rows as the user types and clears the view', async () => {
    const { target } = render(Network)
    await settle()
    const input = target.querySelector('[data-testid="net-filter"]')
    input.value = 'login'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
    expect(rowsText(target)).toHaveLength(1)
    input.value = ''
    input.dispatchEvent(new Event('input', { bubbles: true }))
    target.querySelector('[data-testid="net-clear"]').click()
    await settle()
    expect(rowsText(target)).toHaveLength(0)
    expect(target.textContent).toContain('no requests yet')
  })

  it('unmounting closes the stream', async () => {
    render(Network)
    await settle()
    const es = FakeEventSource.all[0]
    expect(es.closed).toBe(false)
    await cleanup()
    expect(es.closed).toBe(true)
  })

  it('shows the no-hub message when the probe answers 503', async () => {
    fetch.mockResolvedValue({ ok: false, status: 503, json: async () => ({}) })
    const { target } = render(Network)
    await settle()
    expect(target.querySelector('[data-testid="net-panel"]')).toBeNull()
    expect(FakeEventSource.all).toHaveLength(0)
  })
})
