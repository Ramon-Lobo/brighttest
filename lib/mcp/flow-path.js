// @ts-check
'use strict'
const fs = require('fs')
const path = require('path')
const { fail } = require('./common')

// ---- path confinement (run_flow) ---------------------------------------------------------------------
// Rejects before any file content is read or any device call is made. Returns the real absolute path.
function confineFlowPath(root, rel) {
  const reject = (rule) => fail('PATH_REJECTED', `run_flow path rejected: ${rule}`, { rule })
  if (typeof rel !== 'string' || rel === '' || rel.includes('\0')) throw reject('path must be a non-empty string')
  if (path.isAbsolute(rel) || path.win32.isAbsolute(rel) || /^[a-z]:/i.test(rel))
    throw reject('absolute paths are not allowed; use a path relative to the project root')
  if (rel.split(/[\\/]+/).includes('..')) throw reject('".." segments are not allowed')
  if (!/\.e2e\.ya?ml$/i.test(rel)) throw reject('only *.e2e.yaml (or .yml) files can be run')
  let realRoot
  try {
    realRoot = fs.realpathSync(root)
  } catch (e) {
    throw fail('PATH_REJECTED', 'project root is not readable', { rule: 'root' })
  }
  const full = path.resolve(realRoot, rel)
  if (full !== realRoot && !full.startsWith(realRoot + path.sep)) throw reject('path is outside the project root')
  let real
  try {
    real = fs.realpathSync(full)
  } catch (e) {
    throw fail('FLOW_NOT_FOUND', `no such flow: ${rel}`)
  }
  if (!real.startsWith(realRoot + path.sep)) throw reject('path resolves outside the project root (symlink)')
  let st
  try {
    st = fs.statSync(real)
  } catch (e) {
    throw fail('FLOW_NOT_FOUND', `no such flow: ${rel}`)
  }
  if (!st.isFile()) throw reject('path is not a file')
  return real
}

module.exports = { confineFlowPath }
