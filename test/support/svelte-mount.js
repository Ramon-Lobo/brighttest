// Mount helper for Studio component tests: mounts into document.body, flushes Svelte's microtask queue, and
// unmounts everything it mounted (call cleanup() in afterEach).
import { mount, unmount, flushSync, tick } from 'svelte'

const live = []

export function render(Component, props = {}) {
  const target = document.createElement('div')
  document.body.appendChild(target)
  const instance = mount(Component, { target, props })
  live.push({ instance, target })
  flushSync()
  return { target, instance }
}

// Let pending promises (fake api answers) and the resulting DOM updates settle.
export async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
    await tick()
  }
  flushSync()
}

export async function cleanup() {
  while (live.length) {
    const { instance, target } = live.pop()
    await unmount(instance)
    target.remove()
  }
}
