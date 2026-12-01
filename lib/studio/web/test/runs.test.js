import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fake } from './support/fake-api.js';
import { mountInto, unmountAll, q, qa, click, settle } from './support/mount.js';
import Runs from '../src/lib/pages/Runs.svelte';

vi.mock('../src/lib/api.js', async () => ({ api: (await import('./support/fake-api.js')).api }));

beforeEach(() => {
  fake.reset();
  fake.set('runs', [
    { id: 1, flow: 'one.flow', ok: true, passed: 1, total: 1, startedAt: Date.now() },
    { id: 2, flow: 'two.flow', ok: true, passed: 2, total: 2, startedAt: Date.now() },
  ]);
  fake.set('runStep', null);
});
afterEach(unmountAll);

const detail = (flow, ops) => ({ flow, steps: ops.map((op, index) => ({ index, op, status: 'pass' })) });
const header = (target) => target.querySelector('.phead code.file')?.textContent;
const ops = (target) => qa(target, 'trace-step').map((b) => b.textContent);

describe('Runs', () => {
  it('lists past runs and opens the newest', async () => {
    fake.set('runDetail', (id) => detail(id === 1 ? 'one.flow' : 'two.flow', ['tap']));
    const { target } = await mountInto(Runs);
    expect(qa(target, 'run-history-item')).toHaveLength(2);
    expect(header(target)).toBe('one.flow');
  });

  it('shows the run that was clicked last even when an earlier run answers later', async () => {
    fake.hold('runDetail');
    const { target } = await mountInto(Runs);            // opens run 1 (held)
    await click(qa(target, 'run-history-item')[1]);      // then run 2 (held)
    const [first, second] = fake.pending('runDetail');
    expect(first.args[0]).toBe(1);
    expect(second.args[0]).toBe(2);

    second.resolve(detail('two.flow', ['press-two']));
    await settle();
    first.resolve(detail('one.flow', ['press-one']));    // the slow first answer arrives last
    await settle();

    expect(header(target)).toBe('two.flow');
    expect(ops(target).join(' ')).toContain('press-two');
    expect(ops(target).join(' ')).not.toContain('press-one');
  });
});
