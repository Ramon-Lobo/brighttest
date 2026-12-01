'use strict'
// One path-glob compiler. `*` stays inside a path segment, `**` crosses segments (`**/` also matches no folder),
// `?` is one non-slash character. Backslashes in the glob are read as `/`, and a path given with backslashes matches like its `/` form.

/**
 * @param {string} glob
 * @param {{ caseInsensitive?: boolean }} [opts]
 * @returns {RegExp}
 */
function globToRegExp(glob, opts = {}) {
  let re = ''
  const g = String(glob).replace(/\\/g, '/')
  for (let i = 0; i < g.length; i++) {
    const c = g[i]
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          re += '(?:.*[/\\\\])?'
          i += 2
        } else {
          re += '.*'
          i += 1
        }
      } else re += '[^/\\\\]*'
    } else if (c === '?') re += '[^/\\\\]'
    else if (c === '/') re += '[/\\\\]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp('^' + re + '$', opts.caseInsensitive ? 'i' : '')
}

module.exports = { globToRegExp }
