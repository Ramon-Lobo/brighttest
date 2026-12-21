'use strict'
// Runs a built bundle (one strict IIFE script, no modules) in a `vm` context that holds only `roku`: no Node or web
// globals, and code generation from strings (eval, new Function) and WebAssembly are off. `timeout` bounds the
// synchronous run of the script; work the bundle starts later is bounded by the host's per-round-trip timeout.
const fs = require('fs')
const vm = require('vm')
const { createRokuGlobals } = require('./roku-globals')

const MAX_BUNDLE_BYTES = 32 * 1024 * 1024
const LOAD_TIMEOUT_MS = 5000

function readBundle(file) {
  const stat = fs.statSync(file)
  if (!stat.isFile() || stat.size > MAX_BUNDLE_BYTES) {
    throw new Error(`rsg2-host: ${file} is not a file of at most ${MAX_BUNDLE_BYTES} bytes`)
  }
  return fs.readFileSync(file, 'utf8')
}

function runBundle(code, roku, { timeoutMs = LOAD_TIMEOUT_MS, filename = 'bundle.js' } = {}) {
  const context = vm.createContext({ roku }, { codeGeneration: { strings: false, wasm: false } })
  new vm.Script(code, { filename }).runInContext(context, { timeout: timeoutMs })
  return context
}

// Evaluates the bundle once with a recording `roku` (no thread, no engine) and returns the component declarations it made
// ({ name, extends, fields: [{ id, type, optional, output }] }). The bundle's later calls (tree edits) never happen here.
function collectDeclarations(code, options = {}) {
  const messages = []
  const globals = createRokuGlobals({ send: (m) => messages.push(m) })
  runBundle(code, globals.roku, options)
  const failure = messages.find((m) => m.t === 'error')
  if (failure) throw Object.assign(new Error(failure.message), { code: failure.code })
  return globals.declarations
}

module.exports = { readBundle, runBundle, collectDeclarations, MAX_BUNDLE_BYTES, LOAD_TIMEOUT_MS }
