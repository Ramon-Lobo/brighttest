// Minimal Vite plugin so unit tests can import Studio's Svelte components and rune modules (*.svelte, *.svelte.js).
// It only calls Svelte's own compiler; the official Vite plugin is not used because it needs Vite 8 and the repo
// root pins Vite 6 for the docs toolchain. Styles are not emitted (the tests assert behaviour, not looks).
import { compile, compileModule } from 'svelte/compiler'

export function svelteForTests() {
  return {
    name: 'brighttest-svelte-for-tests',
    enforce: 'pre',
    transform(code, id) {
      const file = id.split('?')[0]
      if (file.endsWith('.svelte')) {
        const out = compile(code, { filename: file, generate: 'client', css: 'external', dev: false })
        return { code: out.js.code, map: out.js.map }
      }
      if (file.endsWith('.svelte.js')) {
        const out = compileModule(code, { filename: file, generate: 'client', dev: false })
        return { code: out.js.code, map: out.js.map }
      }
      return null
    },
  }
}
