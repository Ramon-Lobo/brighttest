import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fake } from './support/fake-api.js';
import { mountInto, unmountAll, q, click, settle } from './support/mount.js';
import NodeState from '../src/lib/NodeState.svelte';

vi.mock('../src/lib/api.js', async () => ({ api: (await import('./support/fake-api.js')).api }));

beforeEach(() => fake.reset());
afterEach(unmountAll);

const node = { id: 'hero', path: '0/1', attrs: { text: 'x' } };
const read = (value) => ({ ok: true, status: 200, found: true, value });

describe('NodeState', () => {
  it('renders the fields it reads for a node', async () => {
    fake.set('stateNode', read({ title: 'Hello' }));
    const { target } = await mountInto(NodeState, { node });
    expect(fake.calls('stateNode')[0].args[0]).toMatchObject({ id: 'hero', layer: 'node', raw: false });
    expect(q(target, 'node-state-rows').textContent).toContain('Hello');
  });

  it('drops a read that was started before "hide raw" was pressed', async () => {
    fake.hold('stateNode');
    const { target } = await mountInto(NodeState, { node });
    fake.pending('stateNode')[0].resolve(read({ title: 'redacted' }));
    await settle();

    await click(q(target, 'node-state-raw'));      // show raw: read #2 goes out unredacted
    await click(q(target, 'node-state-raw'));      // hide raw again: read #3
    const [, showRaw, hideRaw] = fake.pending('stateNode');
    expect(showRaw.args[0].raw).toBe(true);
    expect(hideRaw.args[0].raw).toBe(false);

    hideRaw.resolve(read({ title: 'redacted again' }));
    await settle();
    showRaw.resolve(read({ title: 'SECRET-TOKEN' }));   // the slow raw answer arrives last
    await settle();

    const text = target.textContent;
    expect(text).toContain('redacted again');
    expect(text).not.toContain('SECRET-TOKEN');
  });
});
