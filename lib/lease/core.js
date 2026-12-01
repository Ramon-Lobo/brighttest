// @ts-check
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns');
const { spawnSync } = require('child_process');

// Shared pieces of the device lease: constants, errors, durations, redaction, keys, process facts, sync sleep.
// See ../device-lease.js for the lease directory layout and the liveness rules.

const SCHEMA = 'brighttest-lease/v1';
const DEFAULT_ECP_PORT = 8060;
const DEFAULTS = require('../config').DEVICE_LEASE_DEFAULTS; // brighttest.json `deviceLease` defaults
const POLL_MS = 1000;
const POLL_JITTER_MS = 250;
const HEARTBEAT_MS = 15000;
const WAIT_LINE_MS = 30000;
const EXPIRE_MARGIN_MS = 5000;
const CORRUPT_GRACE_MS = 5000;
const RECLAIM_LOCK_STALE_MS = 30000;
// How long a waiter whose process died (SIGKILL, e.g. a Bash tool timeout) keeps its place in the queue: a
// restarted waiter with the same agent and purpose adopts the ticket within this window (F12, D9).
const TICKET_GRACE_MS = 60000;
const ETA_SAMPLE = 10; // median over the last N `released` events with the same command verb
const SETTLE_MS = 25;
const TOMBSTONE_TTL_MS = 24 * 3600 * 1000;
const MAX_TIMER_MS = 2 ** 31 - 1; // setTimeout overflows (and fires at once) beyond this, ~24.8 days
const EVENTS_MAX_BYTES = 1024 * 1024;

class LeaseError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'LeaseError';
    this.code = code; // BUSY | TIMEOUT | LEASE_LOST | IO | CANCELLED | USAGE
    Object.assign(this, extra);
  }
}

const LEASE_EXIT = { busy: 75, lost: 77, dir: 78 };

// Exit codes: 75 busy / wait timed out, 77 lease lost / expired / not held, 78 lease dir unusable.
function exitCodeFor(err) {
  if (!err) return 0;
  switch (err.code) {
    case 'BUSY': case 'TIMEOUT': return LEASE_EXIT.busy;
    case 'LEASE_LOST': case 'NOT_HELD': return LEASE_EXIT.lost;
    case 'IO': return LEASE_EXIT.dir;
    case 'CANCELLED': return 130;
    case 'USAGE': return 2;
    default: return 1;
  }
}

// ---- durations --------------------------------------------------------------------------------
// "90s", "10m", "1h", "250ms" or plain milliseconds. 0 means "do not wait".
function parseDuration(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.round(v);
  const s = String(v == null ? '' : v).trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(s);
  if (!m) throw new LeaseError('USAGE', `invalid duration "${v}" (use e.g. 90s, 10m, 1h or milliseconds)`);
  const n = Number(m[1]);
  const mult = { ms: 1, s: 1000, m: 60000, h: 3600000 }[m[2] || 'ms'];
  return Math.round(n * mult);
}

// A hold cap must fit a timer: the self-expiry is a setTimeout.
function checkMaxHold(ms) {
  if (ms > MAX_TIMER_MS) {
    throw new LeaseError('USAGE', `invalid --max / maxHold: ${formatDuration(ms)} is too long (the limit is ${MAX_TIMER_MS} ms, about 24.8 days; use e.g. 60m)`);
  }
  return ms;
}

function formatDuration(ms) {
  if (ms == null || !Number.isFinite(ms)) return '?';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

// ---- redaction --------------------------------------------------------------------------------
// Keep only the program name of a `-- <cmd>` child. Drop `--password <x>`, `--password=…` (and --pass), and the `:pw` part of `--host ip:pw[,ip:pw]`.
// Any literal secret passed in `secrets` is masked wherever it appears.
function redactArgv(argv, secrets = []) {
  const out = [];
  const list = Array.isArray(argv) ? argv.map(String) : String(argv || '').split(/\s+/).filter(Boolean);
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    // Everything after a bare `--` is a child command (`device with -- <cmd> …`): its arguments can carry
    // secrets in any form, so only the program name is kept.
    if (a === '--') { out.push('--'); if (i + 1 < list.length) out.push(path.basename(list[i + 1]), '…'); break; }
    if (a === '--password' || a === '--pass') { out.push(a, '***'); i++; continue; }
    if (/^--pass(word)?=/.test(a)) { out.push(a.replace(/=.*$/, '=***')); continue; }
    if (a === '--host' && i + 1 < list.length) { out.push(a, stripHostPasswords(list[++i])); continue; }
    if (a.startsWith('--host=')) { out.push('--host=' + stripHostPasswords(a.slice(7))); continue; }
    out.push(a);
  }
  return redactText(out.join(' '), secrets);
}
function stripHostPasswords(v) {
  return String(v).split(',').map((h) => {
    const t = h.trim();
    // ip:pw — an IPv4/hostname followed by one colon. Bare IPv6 (several colons) is left alone.
    const idx = t.indexOf(':');
    if (idx > 0 && t.indexOf(':', idx + 1) === -1) return t.slice(0, idx);
    return t;
  }).join(',');
}
function redactText(text, secrets = []) {
  let s = String(text == null ? '' : text);
  for (const sec of secrets) if (sec && String(sec).length >= 3) s = s.split(String(sec)).join('***');
  return s;
}
function hashSerial(serial) {
  return serial ? crypto.createHash('sha256').update(String(serial)).digest('hex').slice(0, 12) : null;
}

// ---- keys -------------------------------------------------------------------------------------
// The key is the host resolved to an IP (so `roku.local` and its address share a key), lowercased,
// with `:` → `_` for IPv6, plus `_p<port>` when the ECP port is not the default 8060 (local fakes).
// When the device identity (serial or device-id, as reported by the device-info path) is already known the
// key is `id-<hash of identity>` instead: one lease per device, whatever address or port reaches it, and two
// devices never share a lease. normalizeKey makes no device call, so callers that have not read the identity
// get the address key (the fallback below). Callers pass it as `deviceId` (acquire option / normalizeKey option).
// Known limit: the same device can get two keys, so two holders at once. (1) A hostname that does not
// resolve falls back to the literal name, while another process that resolves it (or uses the IP) keys by
// IP; `onFallback` is called so the caller can warn. (2) The ECP port is part of the key, so a lane run with
// a different ROKU_ECP_PORT than another lane keys the same box differently. Use the IP and the default port.
function keyFromAddress(addr, port) {
  let k = String(addr).trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/:/g, '_');
  k = k.replace(/[^a-z0-9._-]/g, '_');
  const p = port == null || port === '' ? DEFAULT_ECP_PORT : Number(port);
  if (p !== DEFAULT_ECP_PORT) k += `_p${p}`;
  return k;
}
const isIpLiteral = (h) => require('net').isIP(String(h).replace(/^\[|\]$/g, '')) !== 0;
function keyFromIdentity(identity) {
  return 'id-' + crypto.createHash('sha256').update(String(identity).trim()).digest('hex').slice(0, 16);
}
/** @param {string} host @param {{ port?: any, lookup?: any, onFallback?: any, deviceId?: any }} [o] */
async function normalizeKey(host, { port, lookup, onFallback, deviceId } = {}) {
  if (deviceId != null && String(deviceId).trim() !== '') return keyFromIdentity(deviceId);
  if (!host) throw new LeaseError('USAGE', 'no device host to lease (pass --host or set ROKU_HOST)');
  const h = stripHostPasswords(String(host).trim());
  let addr = h;
  try {
    const r = await (lookup || dns.promises.lookup)(h.replace(/^\[|\]$/g, ''));
    if (r && r.address) addr = r.address;
  } catch { /* unresolvable: fall back to the literal host */ }
  if (addr === h && !isIpLiteral(h) && onFallback) onFallback(h);
  return keyFromAddress(addr, port);
}

// ---- process facts ----------------------------------------------------------------------------
function isAlive(pid) {
  if (!pid || !Number.isInteger(Number(pid))) return false;
  try { process.kill(Number(pid), 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
// Process start time: Linux /proc/<pid>/stat field 22, macOS/BSD `ps -o lstart=`; null elsewhere.
// `ps` prints lstart in the caller's TZ and locale, so it runs with LC_ALL=C and TZ=UTC: a holder and a
// waiter with different TZ/LANG must read the same string for the same live process. Lookups are cached
// for PS_CACHE_MS so a waiter polling every second does not spawn a `ps` per ticket per poll.
const PS_CACHE_MS = 2000;
const psCache = new Map();
const PS_ENV = () => ({ ...process.env, LC_ALL: 'C', TZ: 'UTC' });
const defaultPsRun = (args) => (spawnSync('ps', args, { encoding: 'utf8', timeout: 2000, env: PS_ENV() }).stdout || '');
// o = { fresh, platform, run(args) -> stdout } (platform and run are test seams).
function pidStart(pid, { fresh = false, platform = process.platform, run = defaultPsRun } = {}) {
  if (!pid) return null;
  try {
    if (platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return fields[19] || null; // field 22 overall; fields[0] is field 3
    }
    if (platform === 'win32') return null;
    const t = Date.now();
    const hit = psCache.get(pid);
    if (hit && !fresh && t - hit.t < PS_CACHE_MS) return hit.v;
    const v = run(['-o', 'lstart=', '-p', String(pid)]).trim() || null;
    if (psCache.size > 256) psCache.clear();
    psCache.set(pid, { t, v });
    return v;
  } catch { return null; }
}
// One `ps` call fills the cache for every PID not already cached, so a poll over a queue of N tickets spawns
// one process, not N. A PID missing from the output is cached as gone. No-op on Linux (/proc) and Windows.
function primePidStarts(pids, { platform = process.platform, run = defaultPsRun } = {}) {
  if (platform === 'linux' || platform === 'win32') return;
  try {
    const t = Date.now();
    const need = [...new Set(pids.filter((p) => Number.isInteger(Number(p)) && Number(p) > 0))]
      .filter((p) => { const hit = psCache.get(p); return !(hit && t - hit.t < PS_CACHE_MS); });
    if (need.length < 2) return; // a single PID is the plain per-PID lookup
    const found = new Map();
    const out = run(['-o', 'pid=,lstart=', '-p', need.join(',')]); // empty = ps rejected the list (e.g. an out-of-range PID) or all are gone: let the per-PID lookup decide
    if (!out.trim()) return;
    for (const line of out.split('\n')) {
      const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
      if (m) found.set(Number(m[1]), m[2]);
    }
    if (psCache.size > 256) psCache.clear();
    for (const p of need) psCache.set(p, { t, v: found.get(Number(p)) || null });
  } catch { /* the per-PID lookup runs instead */ }
}
function clearPidStartCache() { psCache.clear(); }

// Git identity of the cwd, read once before acquiring (fail-soft to null).
function gitIdentity(cwd) {
  const git = (args) => {
    try {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
      return r.status === 0 ? (r.stdout || '').trim() || null : null;
    } catch { return null; }
  };
  return { worktree: git(['rev-parse', '--show-toplevel']), branch: git(['rev-parse', '--abbrev-ref', 'HEAD']) };
}

// ---- sync sleep (release paths run inside exit handlers) --------------------------------------
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) { Atomics.wait(sleepBuf, 0, 0, ms); }
const HOLDER_RECHECK_TRIES = 5;
const HOLDER_RECHECK_MS = 100;
const HOLDER_RECHECK_DEADLINE_MS = 1000;
const sleepAsync = (ms) => new Promise((r) => setTimeout(r, ms));

function defaultDir(env = process.env) {
  return env.BRIGHTTEST_LEASE_DIR || path.join(os.homedir(), '.brighttest', 'leases');
}

function newLeaseId() { return crypto.randomBytes(12).toString('hex'); } // 96-bit; also the session token

function defaultAgent(env) {
  let user = env.USER || env.USERNAME || 'user';
  try { user = os.userInfo().username || user; } catch { /* keep env */ }
  return `${user}@pid${process.pid}`;
}

function safeUser(env) {
  try { return os.userInfo().username; } catch { return env.USER || env.USERNAME || null; }
}

// ---- child process groups ---------------------------------------------------------------------
// Children started under a lease get their own process group (detached on POSIX) so the holder can kill
// the whole group; they are recorded in holder.childPids so a SIGKILLed wrapper whose child lives on still
// counts as alive (D8 rule 1).
function killGroup(pid, signal = 'SIGTERM') {
  if (!pid) return;
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', timeout: 5000 }); } catch { /* gone */ }
    return;
  }
  try { process.kill(-pid, signal); } catch { try { process.kill(pid, signal); } catch { /* gone */ } }
}
// SIGTERM each group, give them up to graceMs to exit, then SIGKILL what is left (sync: runs in exit paths).
function killChildren(pids, graceMs = 2000) {
  const list = (pids || []).filter(Boolean);
  if (!list.length) return;
  for (const p of list) killGroup(p, 'SIGTERM');
  const until = Date.now() + graceMs;
  while (Date.now() < until && list.some((p) => isAlive(p))) sleepSync(50);
  for (const p of list) if (isAlive(p)) killGroup(p, 'SIGKILL');
}

module.exports = {
  SCHEMA, DEFAULT_ECP_PORT, DEFAULTS, POLL_MS, POLL_JITTER_MS, HEARTBEAT_MS, WAIT_LINE_MS, EXPIRE_MARGIN_MS,
  CORRUPT_GRACE_MS, RECLAIM_LOCK_STALE_MS, TICKET_GRACE_MS, ETA_SAMPLE, SETTLE_MS, TOMBSTONE_TTL_MS, MAX_TIMER_MS,
  EVENTS_MAX_BYTES, HOLDER_RECHECK_TRIES, HOLDER_RECHECK_MS, HOLDER_RECHECK_DEADLINE_MS,
  LeaseError, LEASE_EXIT, exitCodeFor, parseDuration, checkMaxHold, formatDuration,
  redactArgv, redactText, stripHostPasswords, hashSerial,
  keyFromAddress, keyFromIdentity, normalizeKey,
  isAlive, pidStart, primePidStarts, clearPidStartCache, gitIdentity, sleepSync, sleepAsync,
  defaultDir, newLeaseId, defaultAgent, safeUser, killGroup, killChildren,
};
