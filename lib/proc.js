'use strict'
// One child-process implementation for the engine lanes: spawn, an overall deadline, an idle (output-silence)
// watchdog, a buffer cap, process-group kill, and a registry of live children that is reaped when this process
// is signalled or exits, so an interrupted run never leaves an engine behind.
const { spawn } = require('child_process')
const { StringDecoder } = require('string_decoder')

// Captured output per run is capped here (bytes); output past the cap is dropped and TRUNCATION_MARKER is appended.
const MAX_BUFFER_BYTES = 64 * 1024 * 1024
const TRUNCATION_MARKER = '\n[brighttest] output truncated: buffer cap reached\n'
// After a watchdog kill, wait this long for the child to close before resolving anyway (a wedged child may never close).
const KILL_GRACE_MS = 2000
const REAP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP']

// Node args that preload the engine guard (lib/engine-guard.js): the engine exits when the process that started it is gone.
const GUARD_ARGS = ['--require', require('path').join(__dirname, 'engine-guard.js')]

const live = new Set()
// Callbacks run (with the signal name) when this process is signalled, before the children are reaped and the
// signal is re-raised: a lane uses one to print what it knows. They must be quick and never throw.
const signalHooks = new Set()
let installed = false

// onSignal(fn) -> remove(): registers a signal hook; call remove() when the lane ends.
function onSignal(fn) {
  signalHooks.add(fn)
  return () => signalHooks.delete(fn)
}

// Kills the child's whole process group on POSIX (the child is spawned detached, so its pid is the group id);
// plain kill on Windows or when the group is already gone.
function killTree(child, signal = 'SIGKILL') {
  if (!child) return
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal)
    else child.kill(signal)
  } catch (e) {
    try {
      child.kill(signal)
    } catch (e2) {
      /* gone */
    }
  }
}

function reapAll() {
  for (const child of live) killTree(child)
  live.clear()
}

function install() {
  if (installed) return
  installed = true
  process.once('exit', reapAll)
  for (const sig of REAP_SIGNALS) {
    const handler = () => {
      for (const hook of [...signalHooks]) {
        try {
          hook(sig)
        } catch {
          /* a hook must not stop the reaping */
        }
      }
      reapAll()
      // Let the default behaviour run: drop our listener and re-raise so the exit status stays the signal's.
      // When another listener is registered it owns the shutdown, so it is not re-raised over its head.
      process.removeListener(sig, handler)
      if (process.listenerCount(sig) === 0) process.kill(process.pid, sig)
    }
    process.once(sig, handler)
  }
}

// spawnTracked(cmd, args, opts) -> { child, done }
//   opts: cwd, env, stdio (default ['ignore','pipe','pipe']), spawn (alternative spawner, e.g. a lease's),
//         guard (true = preload lib/engine-guard.js and tell it this pid, so the child ends itself when this process
//         dies without running any handler; the child must be a node process, and `args` are node args),
//         timeoutMs (overall), idleMs (kill after this much output silence), isProgress(text) (false = does not
//         re-arm idle), onData(text, 'stdout'|'stderr'), maxBuffer, killGraceMs, encoding ('utf8' | 'buffer').
//   done resolves { stdout, stderr, status, signal, error, timedOut, idleTimedOut, truncated }; it never rejects.
//   A deadline or idle kill resolves with timedOut / idleTimedOut set, status null and signal 'SIGKILL'.
function spawnTracked(cmd, args, opts = {}) {
  install()
  const spawnFn = opts.spawn || spawn
  const maxBuffer = opts.maxBuffer || MAX_BUFFER_BYTES
  const graceMs = opts.killGraceMs != null ? opts.killGraceMs : KILL_GRACE_MS
  const asText = opts.encoding !== 'buffer'
  const child = spawnFn(cmd, opts.guard ? [...GUARD_ARGS, ...args] : args, {
    cwd: opts.cwd,
    env: opts.guard ? { ...(opts.env || process.env), BRIGHTTEST_PARENT_PID: String(process.pid) } : opts.env,
    stdio: opts.stdio || ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })
  if (child && child.pid) live.add(child)

  const bufs = { stdout: [], stderr: [] }
  let size = 0,
    truncated = false,
    settled = false,
    timedOut = false,
    idleTimedOut = false
  let timer = null,
    idleTimer = null,
    graceTimer = null
  let resolveDone
  const done = new Promise((r) => {
    resolveDone = r
  })

  const text = (k) => {
    const b = Buffer.concat(bufs[k].map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(String(c)))))
    return asText ? b.toString('utf8') + (truncated && k === 'stderr' ? TRUNCATION_MARKER : '') : b
  }
  const finish = (r) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    clearTimeout(idleTimer)
    clearTimeout(graceTimer)
    live.delete(child)
    let result = {
      stdout: text('stdout'),
      stderr: text('stderr'),
      status: null,
      signal: null,
      error: undefined,
      timedOut,
      idleTimedOut,
      truncated,
      ...r,
    }
    if (timedOut || idleTimedOut) result = { ...result, status: null, signal: 'SIGKILL' }
    resolveDone(result)
  }
  const stop = (which) => {
    if (settled || timedOut || idleTimedOut) return
    if (which === 'idle') idleTimedOut = true
    else timedOut = true
    killTree(child)
    // Do not depend on 'close': a wedged child would otherwise hang the caller.
    graceTimer = setTimeout(() => finish({}), graceMs)
    if (graceTimer.unref) graceTimer.unref()
  }
  const armIdle = () => {
    if (!(opts.idleMs > 0) || settled) return
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => stop('idle'), opts.idleMs)
  }

  const attach = (stream, k) => {
    if (!stream) return
    const dec = new StringDecoder('utf8') // keeps a multi-byte character split across chunks intact for the callbacks
    stream.on('data', (d) => {
      const s = typeof d === 'string' ? d : dec.write(d)
      if (opts.onData && s !== '') opts.onData(s, k)
      if (s === '' || !opts.isProgress || opts.isProgress(s)) armIdle()
      const room = maxBuffer - size
      if (d.length <= room) {
        bufs[k].push(d)
        size += d.length
      } else {
        truncated = true
        if (room > 0) {
          bufs[k].push(d.slice(0, room))
          size += room
        }
      }
    })
  }
  attach(child && child.stdout, 'stdout')
  attach(child && child.stderr, 'stderr')
  if (opts.timeoutMs > 0) timer = setTimeout(() => stop('overall'), opts.timeoutMs)
  armIdle()
  child.on('error', (error) => finish({ error }))
  child.on('close', (status, signal) => finish({ status, signal }))
  return { child, done }
}

module.exports = {
  spawnTracked,
  killTree,
  reapAll,
  onSignal,
  MAX_BUFFER_BYTES,
  TRUNCATION_MARKER,
  KILL_GRACE_MS,
  GUARD_ARGS,
  _live: live,
}
