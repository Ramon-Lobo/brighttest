import { defineConfig } from 'vitest/config'
import { svelteForTests } from './test/support/svelte-plugin.mjs'

// Unit tests for brighttest's own logic (config, coverage parsing, reporter, CLI args).
// The lib/ modules are CommonJS; Vitest imports them via interop. Fast, no compile/simulator.
// Integration tests live under test/integration/ and run via vitest.integration.config.mjs.
export default defineConfig({
  plugins: [svelteForTests()],
  // Svelte resolves to its server build under Node; mounting needs the browser build (only the files that ask for
  // `// @vitest-environment happy-dom` run in a DOM).
  // `dedupe` keeps a single copy of svelte: after `npm run studio:build` the web client has its own node_modules/svelte,
  // and two copies make mounting fail with effect_orphan.
  resolve: { conditions: ['browser'], dedupe: ['svelte'] },
  test: {
    include: ['test/*.test.js'],
    // Documentation and generated-facts tests run through `npm run test:docs` (vitest.docs.config.mjs).
    exclude: [
      '**/node_modules/**',
      'test/docs-agent-files.test.js',
      'test/docs-seo.test.js',
      'test/skills-facts.test.js',
    ],
    environment: 'node',
    // Many files compile with bsc or spawn the CLI; the 5s default flakes when the suite runs files in parallel on a loaded machine.
    testTimeout: 30000,
    hookTimeout: 30000,
    setupFiles: [
      './test/support/no-foreground-check.js',
      './test/support/no-ambient-hub-token.js',
      './test/support/win32-long-tmpdir.js',
    ],
    // Used by `npm run test:coverage` only. json-summary feeds scripts/coverage-floor.js (CI floor + per-file table).
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      reportsDirectory: './coverage',
      reportOnFailure: true,
      include: ['lib/**/*.js', 'bin/**/*.js'],
      exclude: ['lib/studio/web/**', 'lib/studio/public/**'],
    },
  },
})
