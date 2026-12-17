import { defineConfig } from 'vitest/config'

// Documentation and generated-facts tests. They build or spawn to check docs and skills output rather than product
// behaviour, so they stay out of the default unit loop (vitest.config.js excludes them) and run via `npm run test:docs`
// and in CI.
export default defineConfig({
  test: {
    include: ['test/docs-agent-files.test.js', 'test/docs-seo.test.js', 'test/skills-facts.test.js'],
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
    setupFiles: [
      './test/support/no-foreground-check.js',
      './test/support/no-ambient-hub-token.js',
      './test/support/win32-long-tmpdir.js',
    ],
  },
})
