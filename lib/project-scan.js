// @ts-check
'use strict'
const fs = require('fs')
const path = require('path')
const { walkFiles } = require('./common/walk')

// Directories never searched for specs: dependencies, tool state, VCS data and build output.
const SKIP_DIRS = new Set(['node_modules', '.brighttest', '.git', 'out', 'build', 'dist', 'roku_modules'])

/** @type {WeakMap<object, {path: string, text: string}[]>} */
const scans = new WeakMap()

// Every `*.spec.bs` under cfg.rootDir as [{ path (absolute), text }]. The tree is walked once per config object and
// the result is reused by every finder; the cache is keyed by `cfg`, so it goes away with the config and a freshly
// loaded config gets a fresh scan. Unreadable directories and files are ignored.
function scanSpecs(cfg) {
  const hit = scans.get(cfg)
  if (hit) return hit
  const found = []
  const rels = walkFiles(cfg.rootDir, { skipDirs: SKIP_DIRS, sort: false, accept: (e) => e.name.endsWith('.spec.bs') })
  for (const rel of rels) {
    const p = path.join(cfg.rootDir, rel)
    let text
    try {
      text = fs.readFileSync(p, 'utf8')
    } catch (err) {
      continue
    }
    found.push({ path: p, text })
  }
  scans.set(cfg, found)
  return found
}

// Drop the cached scan for `cfg`; call after writing or removing spec files during a run. (Nothing in the CLI
// writes specs after the config is loaded, so no internal caller needs it today.)
function invalidateSpecScan(cfg) {
  scans.delete(cfg)
}

module.exports = { scanSpecs, invalidateSpecScan, SKIP_DIRS }
