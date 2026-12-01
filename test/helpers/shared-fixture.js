import { createRequire } from 'module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)

// Build an expensive fixture tree once per test process and hand every caller the same read-only root.
// Callers must not write into it; tests that edit a prepared app build their own tree instead.
const built = new Map()
const dirs = []
process.once('exit', () => {
  for (const d of dirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
})

export function sharedFixture(key, build) {
  if (!built.has(key)) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-fixture-'))
    dirs.push(base, `${base}/run-baseline`)
    const root = path.join(base, 'run')
    build(root)
    built.set(key, root)
  }
  return built.get(key)
}

// The 12-cell adoption-harness tree and the 6-cell feature-tree, built once.
export const sharedPrepared = () =>
  sharedFixture('prepare', (root) => require('../../scripts/adopt-eval/prepare').prepare({ runRoot: root }))
export const sharedTree = () =>
  sharedFixture('tree', (root) => require('../../scripts/adopt-eval/prepare').prepareTree({ runRoot: root }))
