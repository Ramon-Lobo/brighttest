#!/usr/bin/env node
'use strict'
// A stand-in for the project's Jest, for the TypeScript lane's tests. It does what the lane relies on: reads
// --json/--outputFile/--coverage/--coverageDirectory, writes a results file (and lcov.info), exits with a chosen
// code. It runs no tests. Behaviour comes from FAKE_JEST_MODE:
//   pass | fail | runtime-error | no-tests | no-file | bad-json | threshold | no-lcov | abs-lcov | hang | crash
// FAKE_JEST_ARGS_OUT names a file that receives { argv, cwd, node } as JSON.
const fs = require('fs')
const path = require('path')

const argv = process.argv.slice(2)
const arg = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const mode = process.env.FAKE_JEST_MODE || 'pass'
const samples = path.join(__dirname, '..', 'jest-results')

if (argv.includes('--version')) {
  console.log('30.5.2')
  process.exit(0)
}
if (process.env.FAKE_JEST_ARGS_OUT)
  fs.writeFileSync(
    process.env.FAKE_JEST_ARGS_OUT,
    JSON.stringify({ argv, cwd: process.cwd(), node: process.version }),
  )

console.error(`fake jest: mode ${mode}`)
if (mode === 'hang') setInterval(() => {}, 1000)
else if (mode === 'crash') process.exit(134)
else run()

function run() {
  const out = arg('--outputFile')
  const sample = { pass: 'passing', threshold: 'passing', 'no-lcov': 'passing', 'abs-lcov': 'passing' }[mode]
  const file = sample || { fail: 'mixed-with-runtime-error', 'runtime-error': 'mixed-with-runtime-error', 'no-tests': 'no-tests' }[mode]
  if (out && mode === 'bad-json') fs.writeFileSync(out, '{ not json')
  else if (out && file) {
    let json = JSON.parse(fs.readFileSync(path.join(samples, file + '.json'), 'utf8'))
    if (mode === 'no-tests' && !argv.includes('--passWithNoTests')) json = null // real Jest writes no file here
    if (json) fs.writeFileSync(out, JSON.stringify(json))
  }
  const covDir = arg('--coverageDirectory')
  if (argv.includes('--coverage') && covDir && mode !== 'no-lcov') {
    fs.mkdirSync(covDir, { recursive: true })
    let lcov = fs.readFileSync(path.join(samples, 'lcov-relative.info'), 'utf8')
    if (mode === 'abs-lcov') lcov = lcov.replace('SF:src/', `SF:${process.cwd()}/src/`)
    fs.writeFileSync(path.join(covDir, 'lcov.info'), lcov)
  }
  const exit = { pass: 0, fail: 1, 'runtime-error': 1, 'no-tests': argv.includes('--passWithNoTests') ? 0 : 1, 'no-file': 0, threshold: 1 }
  process.exit(exit[mode] ?? 0)
}
