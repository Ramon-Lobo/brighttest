'use strict'
// One recursive directory walker. Returns file paths relative to `root`, with forward slashes.

const fs = require('fs')
const path = require('path')

const DEFAULT_SKIP_DIRS = new Set(['.git', 'node_modules', '.brighttest'])

/**
 * @param {string} root
 * @param {object} [o]
 * @param {Set<string>} [o.skipDirs]   directory names not entered (default: .git, node_modules, .brighttest)
 * @param {Set<string>} [o.skipAbs]    absolute paths (files or folders) left out
 * @param {boolean} [o.skipDot]        leave out every entry whose name starts with a dot
 * @param {boolean} [o.sort]           visit entries in name order (default true)
 * @param {(e: fs.Dirent) => boolean} [o.accept]  which non-directory entries are listed (default: all)
 * @returns {string[]}
 */
function walkFiles(root, o = {}) {
  const skipDirs = o.skipDirs || DEFAULT_SKIP_DIRS
  const skipAbs = o.skipAbs || new Set()
  const sort = o.sort !== false
  const accept = o.accept || (() => true)
  const out = []
  const visit = (rel) => {
    let ents
    try {
      ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true })
    } catch {
      return
    }
    if (sort) ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of ents) {
      if (o.skipDot && e.name.startsWith('.')) continue
      const r = rel ? `${rel}/${e.name}` : e.name
      if (skipAbs.has(path.resolve(root, r))) continue
      if (e.isDirectory()) {
        if (!skipDirs.has(e.name)) visit(r)
      } else if (accept(e)) out.push(r)
    }
  }
  visit('')
  return out
}

module.exports = { walkFiles, DEFAULT_SKIP_DIRS }
