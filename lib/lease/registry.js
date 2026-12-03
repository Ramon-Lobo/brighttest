// @ts-check
'use strict'
const { killChildren, LEASE_EXIT } = require('./core')

// ---- process-wide registry: held leases and waiting tickets -----------------------------------
// Installed once: on SIGINT/SIGTERM/SIGHUP kill child groups, release synchronously, drop tickets, then
// re-raise; on exit, best-effort release. SIGKILL cannot be handled: the PID check recovers it.
const waiters = new Set()
const held = new Set()
const deferred = new Set() // held leases whose owner handles SIGINT itself and releases in its own finally
let handlersInstalled = false
function registerWaiter(cleanup) {
  installProcessHandlers()
  waiters.add(cleanup)
  return () => waiters.delete(cleanup)
}
function registerHeld(lease) {
  installProcessHandlers()
  held.add(lease)
  lease._onRelease = () => held.delete(lease)
}
// Keep `lease` through SIGINT while the caller has its own SIGINT listener installed: the caller stops its work and
// releases in its own finally. With no other listener the lease is released like any other. Other signals and
// process exit always release it. Returns the function that ends the deferral; releasing the lease ends it too.
function deferSigint(lease) {
  deferred.add(lease)
  const prior = lease._onRelease
  lease._onRelease = () => {
    deferred.delete(lease)
    if (prior) prior()
  }
  return () => deferred.delete(lease)
}
/** @param {{ kill?: boolean, keep?: Set<any> | null }} [o] */
function cleanupAll({ kill, keep = null } = {}) {
  for (const w of [...waiters]) {
    try {
      w()
    } catch {
      /* best-effort */
    }
  }
  waiters.clear()
  for (const l of [...held]) {
    if (keep && keep.has(l)) continue
    if (kill) {
      try {
        killChildren(l.record.holder.childPids, 1000)
      } catch {
        /* best-effort */
      }
    }
    try {
      l.release('signal')
    } catch {
      /* best-effort */
    }
  }
  if (!keep) held.clear()
}
function installProcessHandlers() {
  if (handlersInstalled) return
  handlersInstalled = true
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const onSignal = () => {
      cleanupAll({ kill: true, keep: sig === 'SIGINT' && process.listenerCount('SIGINT') > 0 ? deferred : null })
      // Re-raise with the default disposition so the exit status reflects the signal.
      if (process.listenerCount(sig) === 0) process.kill(process.pid, sig)
    }
    process.once(sig, onSignal)
  }
  process.on('exit', () => cleanupAll({ kill: false }))
}

// Default reaction when a command lease is lost or self-expires: kill the children, say why, exit 77.
function abortProcess(lease, why) {
  try {
    killChildren(lease.record.holder.childPids, 1000)
  } catch {
    /* best-effort */
  }
  try {
    lease.release('expired')
  } catch {
    /* best-effort */
  }
  process.stderr.write(`[brighttest lease] ${why} on ${lease.key}; stopped the command (exit 77).\n`)
  process.exit(LEASE_EXIT.lost)
}

module.exports = {
  held,
  deferred,
  registerWaiter,
  registerHeld,
  deferSigint,
  cleanupAll,
  installProcessHandlers,
  abortProcess,
}
