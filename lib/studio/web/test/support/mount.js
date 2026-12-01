import { mount, unmount, tick } from 'svelte';

const mounted = [];

// Let queued promise callbacks and Svelte's effect flush run (a few turns, so chained awaits finish).
export async function settle(turns = 4) {
  for (let i = 0; i < turns; i++) { await Promise.resolve(); await tick(); }
}

// Mount a component into document.body with Svelte's own mount(); unmountAll() in afterEach removes them.
export async function mountInto(Component, props = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const app = mount(Component, { target, props });
  mounted.push({ app, target });
  await settle();
  return { target, app };
}

export async function unmountAll() {
  while (mounted.length) {
    const { app, target } = mounted.pop();
    await unmount(app);
    target.remove();
  }
}

export const q = (target, testid) => target.querySelector(`[data-testid="${testid}"]`);
export const qa = (target, testid) => [...target.querySelectorAll(`[data-testid="${testid}"]`)];
export async function click(el) { el.click(); await settle(); }
