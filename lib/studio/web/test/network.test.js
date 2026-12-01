import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fake } from './support/fake-api.js';
import { mountInto, unmountAll, q, qa, click, settle } from './support/mount.js';
import Network from '../src/lib/Network.svelte';

vi.mock('../src/lib/api.js', async () => ({ api: (await import('./support/fake-api.js')).api }));

// Stand-in for the browser's EventSource: records every stream and whether it is still open.
class FakeEventSource {
  static all = [];
  constructor(url) { this.url = url; this.closed = false; FakeEventSource.all.push(this); }
  close() { this.closed = true; }
}
const open = () => FakeEventSource.all.filter((s) => !s.closed);

// fetch() is used for the one probe GET; each call is a held promise the test answers.
let probes;
const answer = (i, status = 200, body = {}) => probes[i].resolve({ status, ok: status < 400, json: async () => body });

beforeEach(() => {
  fake.reset();
  FakeEventSource.all = [];
  probes = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('fetch', () => new Promise((resolve, reject) => probes.push({ resolve, reject })));
  fake.set('netRequests', { requests: [], hellos: 1, lastHelloAt: 1 });
});
afterEach(async () => { await unmountAll(); vi.unstubAllGlobals(); });

describe('Network', () => {
  it('lists the requests the server reports and opens one stream', async () => {
    fake.set('netRequests', { requests: [{ id: 'r1', method: 'GET', host: 'api.test', path: '/a', status: 200 }], hellos: 1 });
    const { target } = await mountInto(Network);
    answer(0);
    await settle();
    expect(qa(target, 'net-row').map((r) => r.textContent)).toEqual([expect.stringContaining('/a')]);
    expect(open()).toHaveLength(1);
  });

  it('keeps a single stream when Reconnect overlaps a connect that is still probing', async () => {
    const { target } = await mountInto(Network);
    answer(0);                                   // connect #1 completes: stream A
    await settle();
    expect(open()).toHaveLength(1);

    FakeEventSource.all[0].onerror();            // the stream drops: the Reconnect link shows
    await settle();
    await click(target.querySelector('.empty.err button'));   // connect #2 probes (held)
    FakeEventSource.all[0].onerror();            // a late error from the old stream shows the link again
    await settle();
    await click(target.querySelector('.empty.err button'));   // connect #3 probes (held)
    expect(probes).toHaveLength(3);

    answer(2);                                   // #3 finishes first and opens stream B
    await settle();
    answer(1);                                   // the older #2 finishes last
    await settle();

    expect(open()).toHaveLength(1);
    expect(FakeEventSource.all.length).toBeLessThanOrEqual(2);
  });

  it('opens no stream when it is unmounted while still probing', async () => {
    await mountInto(Network);
    await unmountAll();
    answer(0);
    await settle();
    expect(open()).toHaveLength(0);
  });
});
