import { defineConfig } from 'vitest/config';
import { svelte } from '@sveltejs/vite-plugin-svelte';

// Component tests for the Studio web client: Svelte's own mount() on happy-dom, run from this package so the
// Svelte plugin and the DOM come from the same install. Nothing here ships; only the build in ../public does.
export default defineConfig({
  plugins: [svelte()],
  // Resolve Svelte's client build (not the server one) while testing.
  resolve: { conditions: process.env.VITEST ? ['browser'] : [] },
  test: {
    environment: 'happy-dom',
    include: ['test/**/*.test.js'],
    testTimeout: 15000,
  },
});
