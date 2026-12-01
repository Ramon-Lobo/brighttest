'use strict'
// One reader for Roku manifest `key=value` lines. A key starts with a character that is not `=`, `#` or whitespace;
// comment lines and blank lines never match.

const LINE = /^\s*([^=#\s][^=]*?)\s*=(.*)$/

/** Parse one manifest line into { key, value } (key as written, value untrimmed), or null. */
function parseManifestLine(line) {
  const m = LINE.exec(String(line))
  return m ? { key: m[1], value: m[2] } : null
}

/** The lowercased key of a manifest line, or null. */
function manifestKey(line) {
  const m = parseManifestLine(line)
  return m ? m.key.toLowerCase() : null
}

/** Parse manifest text into an object keyed by lowercased key; values are trimmed. Later lines win. */
function parseManifest(text) {
  const kv = {}
  for (const line of String(text).split(/\r?\n/)) {
    const m = parseManifestLine(line)
    if (m) kv[m.key.toLowerCase()] = m.value.trim()
  }
  return kv
}

module.exports = { parseManifestLine, manifestKey, parseManifest }
