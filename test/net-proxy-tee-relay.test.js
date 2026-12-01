import { describe, it, expect, afterEach, vi } from 'vitest';
import http from 'http';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { startHarness, request } = require('./fixtures/net/harness.js');
const { createOrigin } = require('./fixtures/fake-origin/server.js');

const cleanups = [];
afterEach(async () => { vi.restoreAllMocks(); while (cleanups.length) await cleanups.pop()(); });

async function setup() {
  const o = createOrigin({ port: 0 });
  const info = await o.start();
  cleanups.push(() => o.stop());
  const h = await startHarness({ upstreamHosts: [`127.0.0.1:${info.port}`], unmatched: 'passthrough', record: true });
  cleanups.push(() => h.stop());
  return { h, info };
}

describe('passthrough relay tee', () => {
  it('gives the client and the capture buffer identical bytes from one pipe of the upstream body', async () => {
    const { h, info } = await setup();
    const pipes = [];
    const orig = http.IncomingMessage.prototype.pipe;
    vi.spyOn(http.IncomingMessage.prototype, 'pipe').mockImplementation(function (dest, opts) {
      pipes.push(this);
      return orig.call(this, dest, opts);
    });
    const r = await request(`${h.base}${info.url}/large?kb=300`);
    await h.proxy.settled();
    const ev = h.events.find((e) => e.kind === 'net.response').data;
    const captured = h.proxy.getBody(ev.bodyRef);
    expect(r.body).toBe(captured.toString());
    expect(captured.length).toBe(300 * 1024);
    expect(captured.every((b) => b === 0x61)).toBe(true);
    // The upstream response is read through exactly one pipe, and no manual data listener is attached.
    const upstream = pipes.filter((s) => s.statusCode !== undefined && s.headers && s.headers['content-length'] === String(300 * 1024));
    expect(upstream).toHaveLength(1);
    expect(upstream[0].listenerCount('data')).toBeLessThanOrEqual(1); // the pipe's own
  });
});
