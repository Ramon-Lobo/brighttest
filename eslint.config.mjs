// ESLint flat config (dev-only, ADR 0062; see docs/maintainers.md "Lint and format").
// Correctness rules are errors. Hits that existed when the linter was added are listed in eslint-suppressions.json;
// fix one, then run `npx eslint --prune-suppressions` in the same change.
// Size rules are warnings with a ceiling per area, set at the worst value in the tree. Lower a ceiling in the same
// change that splits the function that set it; never raise one.
// `npm run lint` fails on any warning, so a new function over a ceiling fails CI.
import js from '@eslint/js'
import globals from 'globals'

const MAX_LEN = {
  ignoreUrls: true,
  ignoreStrings: true,
  ignoreTemplateLiterals: true,
  ignoreRegExpLiterals: true,
  ignoreComments: true,
}

// lines: max-lines-per-function (null = off), complexity, params: max-params, len: max-len code columns.
function ceilings({ lines, complexity, params, len }) {
  return {
    'max-lines-per-function':
      lines === null ? 'off' : ['warn', { max: lines, skipBlankLines: true, skipComments: true, IIFEs: true }],
    complexity: ['warn', complexity],
    'max-params': ['warn', params],
    'max-len': ['warn', { ...MAX_LEN, code: len }],
  }
}

const SVELTE_RUNES = {
  $state: 'readonly',
  $derived: 'readonly',
  $effect: 'readonly',
  $props: 'readonly',
  $bindable: 'readonly',
  $inspect: 'readonly',
  $host: 'readonly',
}

export default [
  {
    ignores: [
      'lib/studio/public/**',
      '**/fixtures/**',
      'coverage/**',
      'docs/**',
      'examples/**',
      'experiments/**',
      'scripts/bench-out/**',
    ],
  },
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },
  js.configs.recommended,
  { rules: { 'no-unused-vars': ['error', { ignoreRestSiblings: true }] } },

  // CommonJS on Node: bin/, lib/, scripts/.
  {
    files: ['**/*.js', '**/*.cjs'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs', globals: globals.node },
  },
  // ES modules on Node: *.mjs and the Vitest files.
  { files: ['**/*.mjs', 'test/**/*.js'], languageOptions: { sourceType: 'module', globals: globals.node } },
  // Studio component tests run in happy-dom (`// @vitest-environment happy-dom`), so they see the DOM globals.
  {
    files: ['test/studio-mount-*.test.js', 'test/support/svelte-mount.js'],
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
  },
  // Studio web app: browser ES modules (its tests run under happy-dom; its config files run on Node).
  {
    files: ['lib/studio/web/**/*.js'],
    languageOptions: { sourceType: 'module', globals: { ...globals.browser, ...globals.node } },
  },
  { files: ['lib/studio/web/src/**/*.svelte.js'], languageOptions: { globals: SVELTE_RUNES } },
  // Code passed to page.evaluate() runs in the browser with axe-core injected.
  { files: ['scripts/docs-a11y.js'], languageOptions: { globals: { ...globals.browser, axe: 'readonly' } } },

  // Size ceilings per area. Default: bin/, lib/ and root files.
  { rules: ceilings({ lines: 768, complexity: 192, params: 7, len: 120 }) },
  { files: ['scripts/**'], rules: ceilings({ lines: 271, complexity: 70, params: 6, len: 120 }) },
  // A describe() callback is one function, so max-lines-per-function would only measure file length in tests.
  { files: ['test/**'], rules: ceilings({ lines: null, complexity: 28, params: 6, len: 120 }) },
  { files: ['lib/studio/web/**'], rules: ceilings({ lines: 58, complexity: 23, params: 4, len: 120 }) },
]
