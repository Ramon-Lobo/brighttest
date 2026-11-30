// @ts-check
'use strict';
const fs = require('fs');
const path = require('path');

// Directories never searched for specs: dependencies, tool state, VCS data and build output.
const SKIP_DIRS = new Set(['node_modules', '.brighttest', '.git', 'out', 'build', 'dist', 'roku_modules']);

/** @type {WeakMap<object, {path: string, text: string}[]>} */
const scans = new WeakMap();

// Every `*.spec.bs` under cfg.rootDir as [{ path (absolute), text }]. The tree is walked once per config object and
// the result is reused by every finder; the cache is keyed by `cfg`, so it goes away with the config and a freshly
// loaded config gets a fresh scan. Unreadable directories and files are ignored.
function scanSpecs(cfg) {
  const hit = scans.get(cfg);
  if (hit) return hit;
  const found = [];
  (function walk(dir) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(p); }
      else if (e.name.endsWith('.spec.bs')) {
        let text;
        try { text = fs.readFileSync(p, 'utf8'); } catch (err) { continue; }
        found.push({ path: p, text });
      }
    }
  })(cfg.rootDir);
  scans.set(cfg, found);
  return found;
}

// Drop the cached scan for `cfg`; call after writing or removing spec files during a run. (Nothing in the CLI
// writes specs after the config is loaded, so no internal caller needs it today.)
function invalidateSpecScan(cfg) { scans.delete(cfg); }

module.exports = { scanSpecs, invalidateSpecScan, SKIP_DIRS };
