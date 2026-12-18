// Source only: never built here (needs `rk`, Node >= 24). Not part of the brighttest package.
// Verified shape: `app.entryPoint` and `manifestEntries.rsg_version: "2.0"`.
// GUESSED: the `defineConfig` helper and its import path.
import { defineConfig } from '@roku-sdk/tooling'

export default defineConfig({
  app: {
    entryPoint: './src/index.tsx',
  },
  manifestEntries: {
    rsg_version: '2.0',
  },
})
