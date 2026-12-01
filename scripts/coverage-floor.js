#!/usr/bin/env node
'use strict'

// Coverage floor + per-file table for the unit suite.
//   node scripts/coverage-floor.js [summary.json] [floor-file]
// Reads vitest's json-summary report, prints total and the ten least-covered files (by line coverage) as
// Markdown (appended to $GITHUB_STEP_SUMMARY when set) and exits 1 when total line coverage is below the
// floor stored in docs/.coverage-floor. Raise the floor by hand when coverage grows; never lower it to pass.

const fs = require('fs')
const path = require('path')

function readFloor(file) {
  const n = Number.parseFloat(fs.readFileSync(file, 'utf8').trim())
  if (!Number.isFinite(n)) throw new Error(`coverage floor in ${file} is not a number`)
  return n
}

function leastCovered(summary, count = 10, root = process.cwd()) {
  return Object.entries(summary)
    .filter(([k]) => k !== 'total')
    .map(([file, v]) => ({
      file: path.relative(root, file).split(path.sep).join('/'),
      pct: v.lines.pct,
      lines: v.lines.total,
    }))
    .sort((a, b) => a.pct - b.pct || a.file.localeCompare(b.file))
    .slice(0, count)
}

function check(summary, floor) {
  const total = summary.total
  const pct = total.lines.pct
  return {
    ok: pct >= floor,
    pct,
    floor,
    branches: total.branches.pct,
    functions: total.functions.pct,
    worst: leastCovered(summary),
  }
}

function render(r) {
  const rows = r.worst.map((w) => `| ${w.file} | ${w.pct}% | ${w.lines} |`).join('\n')
  return [
    '### Unit coverage (V8)',
    '',
    `Lines ${r.pct}% (floor ${r.floor}%), branches ${r.branches}%, functions ${r.functions}%. ${r.ok ? 'Floor met.' : 'BELOW FLOOR.'}`,
    '',
    'Ten least-covered files (by line coverage):',
    '',
    '| File | Lines | Total lines |',
    '| --- | --- | --- |',
    rows,
    '',
  ].join('\n')
}

function main(argv) {
  const summaryFile = argv[0] || 'coverage/coverage-summary.json'
  const floorFile = argv[1] || path.join(__dirname, '..', 'docs', '.coverage-floor')
  const r = check(JSON.parse(fs.readFileSync(summaryFile, 'utf8')), readFloor(floorFile))
  const md = render(r)
  process.stdout.write(md)
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md)
  if (!r.ok) {
    process.stderr.write(`Line coverage ${r.pct}% is below the floor ${r.floor}%.\n`)
    return 1
  }
  return 0
}

if (require.main === module) process.exit(main(process.argv.slice(2)))
module.exports = { readFloor, leastCovered, check, render }
