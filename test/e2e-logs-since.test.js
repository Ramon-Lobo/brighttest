import { describe, it, expect, vi } from 'vitest'
import net from 'node:net'
import { createLogs } from '../lib/e2e/logs.js'

// A console reader fed over a local socket; the first idle gap ends the replayed history.
async function feed(lineCount, ringSize) {
  const sockets = []
  const server = net.createServer((s) => {
    sockets.push(s)
    s.on('error', () => {})
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const logs = createLogs('127.0.0.1', { port: server.address().port, replayIdleMs: 20, flushMs: 20, ringSize })
  await logs.connect()
  await new Promise((r) => setTimeout(r, 80))
  const body = Array.from({ length: lineCount }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
  sockets[0].write(body)
  await logs.waitForLine(`line ${lineCount}`, 2000)
  const stop = () => {
    logs.close()
    for (const s of sockets) s.destroy()
    server.close()
  }
  return { logs, stop }
}

describe('logs.lines(since)', () => {
  it('matches the old filter for several since values, including empty and past the end', async () => {
    const { logs, stop } = await feed(120, 50) // the ring drops the oldest 70 lines
    try {
      const all = logs.all()
      expect(all.length).toBe(50)
      const first = all[0].seq
      const last = all[all.length - 1].seq
      const reference = (since) => all.filter((e) => e.seq > since)
      for (const since of [
        undefined,
        0,
        1,
        first - 1,
        first,
        first + 7,
        last - 1,
        last,
        last + 1,
        last + 1000,
        2.5,
        first + 0.5,
        -5,
      ]) {
        expect(logs.lines(since)).toEqual(reference(since === undefined ? 0 : since))
      }
      expect(logs.lines(last)).toEqual([])
      expect(logs.lines(last + 1000)).toEqual([])
      expect(logs.lines(NaN)).toEqual([])
    } finally {
      stop()
    }
  })

  it('respects the flow start', async () => {
    const { logs, stop } = await feed(30, 100)
    try {
      logs.beginFlow()
      const start = logs.nextSeq
      expect(logs.lines(0)).toEqual([])
      expect(logs.lines(start - 3)).toEqual([])
    } finally {
      stop()
    }
  })

  it('does not rescan the ring with a filter pass', async () => {
    const { logs, stop } = await feed(200, 150)
    const spy = vi.spyOn(Array.prototype, 'filter')
    try {
      const callbacks = []
      for (const since of [0, 100, 10_000]) {
        spy.mockClear()
        logs.lines(since)
        callbacks.push(spy.mock.calls.length)
      }
      expect(callbacks).toEqual([0, 0, 0])
    } finally {
      spy.mockRestore()
      stop()
    }
  })
})
