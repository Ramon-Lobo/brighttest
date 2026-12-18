// Source only: never built here (needs `rk`, Node >= 24). Not part of the brighttest package.
// Verified shape: a roku-config.ts with `app.entryPoint` and `manifestEntries.rsg_version: "2.0"`.
// GUESSED: the `defineConfig` helper and its import path; a plain default-exported object may be what `rk` expects.
import { defineConfig } from '@roku-sdk/tooling'

export default defineConfig({
  app: {
    entryPoint: './src/CounterPanel.tsx',
  },
  manifestEntries: {
    rsg_version: '2.0',
  },
})
