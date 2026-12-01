'use strict'
const path = require('path')

// Shared by the skills installer, the manifest generator and the facts gate: paths, the version, and the
// small pure helpers all three use.

const SKILLS_DIR = path.join(__dirname, '..', '..', 'skills')
const VERSION = require('../../package.json').version

// ---- content transforms ----------------------------------------------------

function parseFrontmatter(md) {
  const fm = {}
  let body = md
  const m = md.match(/^---\n([\s\S]*?)\n---\n?/)
  if (m) {
    for (const line of m[1].split('\n')) {
      const kv = line.match(/^(\w[\w-]*):\s*(.*)$/)
      if (kv && kv[2] !== '') fm[kv[1]] = kv[2].trim()
    }
    body = md.slice(m[0].length)
  }
  return { fm, body }
}

function rel(cwd, p) {
  const r = path.relative(cwd, p)
  return r.startsWith('..') ? p : r
}

function userError(msg) {
  const e = new Error(msg)
  e.userFacing = true
  return e
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function safetyText(safety, version) {
  return safety.replace(/<version>/g, version).trim()
}

function sortDeep(v) {
  if (Array.isArray(v)) return v.map(sortDeep)
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, sortDeep(v[k])]),
    )
  return v
}

const countLines = (t) => t.replace(/\n$/, '').split('\n').length

function listField(v) {
  return String(v || '')
    .replace(/[\[\]]/g, '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
}

module.exports = {
  SKILLS_DIR,
  VERSION,
  parseFrontmatter,
  rel,
  userError,
  escapeRe,
  safetyText,
  sortDeep,
  countLines,
  listField,
}
