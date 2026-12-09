'use strict'
// Runs the brighterscript compiler as a child and returns what it printed, in full. spawnSync's default 1 MiB buffer kills
// the child on a large diagnostic dump and leaves only a truncated message, so the buffer is raised; when the child still
// failed to run (spawn error, buffer overflow, signal) the reason (`build.error`) is part of the returned text.
const { spawnSync } = require('child_process')
const path = require('path')

const MAX_BUFFER = 256 * 1024 * 1024

// lib/bsc-preload.js memoises bsc's hottest lookup (identical output, about a third less build CPU on a large project).
// BRIGHTTEST_BSC_MEMO=0 builds with the stock compiler instead.
const PRELOAD = path.join(__dirname, 'bsc-preload.js')

/** @param {string} bsc compiler script path  @param {string} bsconfigPath  @param {{ spawn?: Function, env?: object }} [deps] */
function runBsc(bsc, bsconfigPath, deps = {}) {
  const spawn = deps.spawn || spawnSync
  const env = deps.env || process.env
  const preload = env.BRIGHTTEST_BSC_MEMO === '0' ? [] : ['--require', PRELOAD]
  const r = spawn(process.execPath, [...preload, bsc, '--project', bsconfigPath], {
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
  })
  const stdout = r.stdout || ''
  let stderr = r.stderr || ''
  if (r.error) stderr += `${stderr && !stderr.endsWith('\n') ? '\n' : ''}[brighttest] build error: ${r.error.message}\n`
  else if (r.signal)
    stderr += `${stderr && !stderr.endsWith('\n') ? '\n' : ''}[brighttest] build was killed by ${r.signal}\n`
  return { ok: r.status === 0 && !r.error, status: r.status, stdout, stderr }
}

module.exports = { runBsc, MAX_BUFFER, PRELOAD }
