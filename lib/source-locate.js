'use strict'
// Maps a location the engine reports in the staged build (`pkg:/source/tests/X.spec.brs`, a line of the transpiled
// .brs) back to the project's own file and line, from the source maps bsc wrote next to each staged file (the build
// turns them on when the engine reports locations: lib/config.js `leftoverLocations`). Plain CommonJS, no dependency.
const fs = require('fs')
const path = require('path')

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

// Decodes a source map's `mappings` into, per generated line (index 0 = line 1), the first segment that has a source:
// [sourceIndex, originalLine] (both 0-based source index, 1-based line), or undefined for a line with none.
function decodeFirstSegments(mappings) {
  const out = []
  let src = 0
  let srcLine = 0
  for (const lineText of String(mappings || '').split(';')) {
    let hit
    for (const seg of lineText.split(',')) {
      if (!seg) continue
      const f = []
      let val = 0
      let shift = 0
      for (const ch of seg) {
        const d = B64.indexOf(ch)
        val += (d & 31) << shift
        if (d & 32) {
          shift += 5
          continue
        }
        f.push(val & 1 ? -(val >> 1) : val >> 1)
        val = 0
        shift = 0
      }
      if (f.length < 4) continue
      src += f[1]
      srcLine += f[2]
      if (!hit) hit = [src, srcLine + 1]
    }
    out.push(hit)
  }
  return out
}

// `locator(buildDir, rootDir)` returns `locate(file, line)` for a location the engine printed. It answers
// `{ file, line }` with `file` relative to rootDir (POSIX separators) when a source map places the line in a project
// file, and `{ file, line }` unchanged (the staged `pkg:/` path) when it cannot: no map, a generated line with no
// source (framework glue), or a source outside the project. Never throws.
function locator(buildDir, rootDir) {
  const maps = new Map()
  const load = (rel) => {
    if (maps.has(rel)) return maps.get(rel)
    let m = null
    try {
      const mapFile = path.join(buildDir, rel + '.map')
      const json = JSON.parse(fs.readFileSync(mapFile, 'utf8'))
      m = {
        sources: (json.sources || []).map((s) => path.resolve(path.dirname(mapFile), (json.sourceRoot || '') + s)),
        lines: decodeFirstSegments(json.mappings),
      }
    } catch {
      /* no map for this file */
    }
    maps.set(rel, m)
    return m
  }
  return (file, line) => {
    const same = { file, line }
    const m = /^pkg:\/(.+)$/.exec(String(file || ''))
    if (!m || !buildDir || !rootDir || !(line > 0)) return same
    const map = load(m[1])
    const hit = map && map.lines[line - 1]
    if (!hit || !map.sources[hit[0]]) return same
    const rel = path.relative(path.resolve(rootDir), map.sources[hit[0]])
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return same
    return { file: rel.split(path.sep).join('/'), line: hit[1] }
  }
}

module.exports = { locator, decodeFirstSegments }
