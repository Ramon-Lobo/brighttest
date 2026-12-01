'use strict'
const fs = require('fs')
const path = require('path')
const { walkFiles } = require('./common/walk')

// Component XML files under rootDir that declare a Task node (`<component ... extends="Task">`).
// Returned paths are rootDir-relative with forward slashes. The headless `-n` lane runs with SceneGraph off, so
// the engine cannot run Task nodes there (COV-04).
function findTaskComponents(rootDir) {
  const out = []
  const skipDirs = new Set(['node_modules', '.brighttest', '.git', 'out'])
  for (const rel of walkFiles(rootDir, { skipDirs, sort: false, accept: (e) => e.name.endsWith('.xml') })) {
    try {
      const src = fs.readFileSync(path.join(rootDir, rel), 'utf8')
      if (/<component\b[^>]*\bextends\s*=\s*["']Task["']/i.test(src)) out.push(rel)
    } catch (e2) {
      /* unreadable: ignore */
    }
  }
  return out.sort()
}

// One warning line per Task component; warn only (the run continues, exit code unchanged).
function warnTaskUsage(rootDir, log = console.error) {
  const files = findTaskComponents(rootDir)
  for (const f of files) {
    log(
      `[brighttest] warning: ${f} declares a Task node; the headless lane (-n) cannot run Task on the engine. Run it on a device (--device) instead.`,
    )
  }
  return files
}

module.exports = { findTaskComponents, warnTaskUsage }
