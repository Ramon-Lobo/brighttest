'use strict'
// Preloaded into the bsc build child (`node -r lib/bsc-preload.js <bsc> --project ...`); never loaded by brighttest itself.
// brighterscript 0.73.x `Program.getFirstScopeForFile(file)` walks every scope and scans each one's file list. The transpiler calls it
// for every call expression it visits, so on a large project it is the hottest function of the build (about 30 % of bsc CPU).
// The answer only changes when a scope is invalidated or added, or a file is added or removed, so it is memoised per program and
// dropped on exactly those events. Scope order and the returned scope are unchanged; a miss (no scope) is never cached.
// Anything unexpected (another bsc layout or a method with other source) leaves bsc untouched.
const path = require('path')

function patch(proto, name, wrap, mustMatch) {
  const orig = proto && proto[name]
  if (typeof orig !== 'function' || orig.__btPatched) return false
  if (!mustMatch.test(Function.prototype.toString.call(orig))) return false
  const w = wrap(orig)
  w.__btPatched = true
  proto[name] = w
  return true
}

/** @param {{ Program?: any }} programModule  @param {{ Scope?: any }} scopeModule  @returns {boolean} true when memoisation is on */
function install(programModule, scopeModule) {
  const Program = programModule && programModule.Program && programModule.Program.prototype
  const Scope = scopeModule && scopeModule.Scope && scopeModule.Scope.prototype
  if (!Program || !Scope) return false
  const state = new WeakMap() // program -> { epoch, map }
  let epoch = 0
  const bump = (orig) =>
    function (...a) {
      epoch++
      return orig.apply(this, a)
    }
  const bumpAfter = (orig) =>
    function (...a) {
      try {
        return orig.apply(this, a)
      } finally {
        epoch++
      }
    }
  // check every hook point before changing any of them
  const ok =
    /for \(let key in this\.scopes\)/.test(Function.prototype.toString.call(Program.getFirstScopeForFile || '')) &&
    /hasFile\(/.test(Function.prototype.toString.call(Program.getFirstScopeForFile || '')) &&
    typeof Program.setFile === 'function' &&
    typeof Program.removeFile === 'function' &&
    typeof Program.addScope === 'function' &&
    typeof Scope.invalidate === 'function'
  if (!ok) return false
  patch(Scope, 'invalidate', bump, /isValidated/)
  patch(Program, 'addScope', bump, /this\.scopes\[/)
  patch(Program, 'setFile', bumpAfter, /./)
  patch(Program, 'removeFile', bumpAfter, /./)
  return patch(
    Program,
    'getFirstScopeForFile',
    (orig) =>
      function (file) {
        let s = state.get(this)
        if (!s || s.epoch !== epoch) {
          s = { epoch, map: new Map() }
          state.set(this, s)
        }
        const hit = s.map.get(file)
        if (hit) return hit
        const r = orig.call(this, file)
        // the lookup itself can invalidate a scope (it builds caches, never files); only cache a result found at the current epoch
        if (r && s.epoch === epoch) s.map.set(file, r)
        return r
      },
    /for \(let key in this\.scopes\)/,
  )
}

if (require.main !== module && process.argv[1]) {
  try {
    const dist = path.dirname(path.resolve(process.argv[1]))
    if (path.basename(dist) === 'dist')
      install(require(path.join(dist, 'Program.js')), require(path.join(dist, 'Scope.js')))
  } catch {
    /* leave bsc as it is */
  }
}

module.exports = { install }
