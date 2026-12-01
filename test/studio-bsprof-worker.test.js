import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const bsprof = require('../lib/studio/bsprof.js');
const { createPool } = require('../lib/studio/perfetto-summary-run.js');

describe('bsprof parseIsolated', () => {
  it('reports a parse error from the worker without rejecting', async () => {
    const r = await bsprof.parseIsolated(new Uint8Array(32));
    expect(r.ok).toBe(false);
    expect(r.code).toBe('PARSE');
    expect(r.message).toMatch(/bad magic/);
  });

  it('answers BUSY when the pool is full, without starting a worker', async () => {
    const pool = createPool(1);
    pool.inflight.add(() => {});
    const r = await bsprof.parseIsolated(new Uint8Array(32), { pool });
    expect(r).toEqual({ ok: false, code: 'BUSY', message: expect.any(String) });
  });

  it('leaves the pool empty after a parse', async () => {
    const pool = createPool(2);
    await bsprof.parseIsolated(new Uint8Array(32), { pool });
    expect(pool.inflight.size).toBe(0);
  });
});
