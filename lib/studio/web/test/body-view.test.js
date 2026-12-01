import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fake } from './support/fake-api.js';
import { mountInto, unmountAll, q, click, settle } from './support/mount.js';
import BodyView from '../src/lib/BodyView.svelte';

vi.mock('../src/lib/api.js', async () => ({ api: (await import('./support/fake-api.js')).api }));

beforeEach(() => fake.reset());
afterEach(unmountAll);

const view = { kind: 'text', text: 'cat dog cat bird cat', bytes: 20 };

async function search(target, text) {
  const input = q(target, 'net-body-search');
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
}
const current = (target) => [...target.querySelectorAll('mark')].findIndex((m) => m.classList.contains('cur'));

describe('BodyView', () => {
  it('shows the body text', async () => {
    const { target } = await mountInto(BodyView, { view, side: 'res', id: 'r1' });
    expect(target.querySelector('pre.txt').textContent).toBe(view.text);
  });

  it('highlights the current match and moves it with next and previous', async () => {
    const { target } = await mountInto(BodyView, { view, side: 'res', id: 'r1' });
    await search(target, 'cat');
    expect(target.querySelectorAll('mark')).toHaveLength(3);
    expect(q(target, 'net-body-search-count').textContent).toBe('1/3');
    expect(current(target)).toBe(0);

    await click(q(target, 'net-body-search-next'));
    expect(q(target, 'net-body-search-count').textContent).toBe('2/3');
    expect(current(target)).toBe(1);

    await click(q(target, 'net-body-search-prev'));
    await click(q(target, 'net-body-search-prev'));
    expect(current(target)).toBe(2);
  });
});
