'use strict'
// Preloaded into the engine process (`node --require lib/engine-guard.js <engine cli> ...`): ends the engine and everything
// in its process group when the brighttest process that started it is gone. A killed parent (SIGKILL, a timeout wrapper,
// an OOM kill) cannot run any handler, and the engine is detached, so without this it keeps running at full CPU and
// holds several GB until someone notices. The watcher runs in its own thread, so it still fires while the engine's main
// thread is busy. It is a no-op outside the engine's main thread (engine workers inherit the preload) and when
// BRIGHTTEST_PARENT_PID is not set (a plain `node` run of the engine).
const { Worker, isMainThread, workerData } = require('worker_threads')

const DEFAULT_POLL_MS = 1000

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

// Runs inside the watcher thread. `self` is the engine's pid, `parent` the pid of the process that started it.
function watch({ parent, self, pollMs, platform = process.platform, deps = {} }) {
  const alive = deps.alive || pidAlive
  const kill = deps.kill || ((pid, sig) => process.kill(pid, sig))
  const exit = deps.exit || ((code) => process.exit(code))
  const win = platform === 'win32'
  // POSIX reparents an orphan (ppid changes), which also covers a reused parent pid; Windows only has the liveness probe.
  const ppid = deps.ppid || (() => process.ppid)
  const gone = () => !alive(parent) || (!win && ppid() !== parent)
  const check = () => {
    if (!gone()) return false
    if (win) {
      // No process groups: taskkill /T takes the engine and its children.
      try {
        if (deps.taskkill) deps.taskkill(self)
        else require('child_process').spawnSync('taskkill', ['/T', '/F', '/PID', String(self)], { stdio: 'ignore' })
      } catch {
        /* fall through */
      }
      exit(1)
      return true
    }
    // The engine is spawned detached, so its pid is its process group id: this takes its helper children too.
    try {
      kill(-self, 'SIGKILL')
    } catch {
      try {
        kill(self, 'SIGKILL')
      } catch {
        /* gone */
      }
    }
    exit(1)
    return true
  }
  const timer = setInterval(check, pollMs)
  return { timer, check }
}

function start(parent, pollMs = DEFAULT_POLL_MS) {
  const w = new Worker(__filename, { workerData: { btEngineGuard: true, parent, self: process.pid, pollMs } })
  w.unref()
  w.on('error', () => {})
  return w
}

if (!isMainThread && workerData && workerData.btEngineGuard) {
  watch(workerData)
} else if (isMainThread && require.main !== module) {
  const parent = Number(process.env.BRIGHTTEST_PARENT_PID)
  if (parent > 0) start(parent, Number(process.env.BRIGHTTEST_GUARD_POLL_MS) || DEFAULT_POLL_MS)
}

module.exports = { watch, pidAlive, DEFAULT_POLL_MS }
