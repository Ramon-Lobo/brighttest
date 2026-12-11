'use strict'
// Heap plan of the headless engine child. Two shapes:
//   process  one `node --max-old-space-size=N` flag: every isolate (app thread, coverage task, Task hosts) gets the same
//            cap. Used when engineHeapMb is set (the explicit value wins), and for engines without per-isolate caps.
//   isolates one cap per role (BRS_APP_HEAP_MB / BRS_COVERAGE_TASK_HEAP_MB / BRS_TASK_HEAP_MB, read by the engine's
//            executeApp): V8 keeps garbage up to the cap of each isolate, so the app thread (large, test-dependent live
//            set) and the small isolates (coverage task, Task hosts) are budgeted apart. The node flag must not be set
//            then: it overrides every per-thread limit.
const { resolveEngineHeapMb, EngineHeapConfigError } = require('./config')

// Patch id of the engine's per-thread old-generation caps (fork patch queue).
const ISOLATE_HEAP_PATCH = 'BRS-28'

// Budget constants (MB), from a cap sweep on a real-shape suite (3500 tests, both lanes): the whole suite passed with
// the app isolate at 768 and the coverage task and Task hosts at 1024; the app at 512 and the others at 512 ran out of
// heap after about 250 tests. The defaults keep 2.5 to 3 times that margin. Peak memory of the coverage lane rose only
// slowly with the app cap up to 4096 and jumped at 8192, so the ceiling is 4096.
const APP_FLOOR_MB = 2048
const APP_CEIL_MB = 4096
const COVERAGE_TASK_MB = 1536
const TASK_MB = 1536
const PARENT_RESERVE_MB = 512
// Task hosts expected to run at once; the budget leaves room for them next to the app and the coverage task.
const TASKS_AT_ONCE = 2
const MIN_ISOLATE_MB = 256
const MIN_DEFAULT_MB = 512

function usableMb(deps = {}) {
  const totalmem = deps.totalmem || require('os').totalmem
  const constrained = deps.constrainedMemory || process.constrainedMemory
  const total = totalmem()
  let c
  try {
    c = typeof constrained === 'function' ? constrained() : 0
  } catch {
    c = 0
  }
  return Math.floor((c > 0 && c < total ? c : total) / 1048576)
}

// The default per-isolate budget for a machine with `memMb` of usable memory. The app isolate gets what is left of 3/4 of
// memory after the parent process, the coverage task and the Task hosts, between APP_FLOOR_MB and APP_CEIL_MB.
function defaultBudget(memMb, coverage) {
  const usable = Math.floor(0.75 * memMb)
  const left = usable - PARENT_RESERVE_MB - (coverage ? COVERAGE_TASK_MB : 0) - TASKS_AT_ONCE * TASK_MB
  // Never ask one isolate for more than 3/4 of a small machine, and keep the roles at least MIN_DEFAULT_MB.
  const cap = (mb) => Math.max(MIN_DEFAULT_MB, Math.min(mb, usable))
  return {
    appMb: cap(Math.max(APP_FLOOR_MB, Math.min(APP_CEIL_MB, left))),
    coverageMb: cap(COVERAGE_TASK_MB),
    taskMb: cap(TASK_MB),
  }
}

function validateBudget(raw) {
  if (raw === undefined || raw === null) return {}
  const bad = (m) => {
    throw new EngineHeapConfigError(m)
  }
  if (typeof raw !== 'object' || Array.isArray(raw))
    bad('engineHeapBudgetMb must be an object: { app, coverage, task } in MB')
  const out = {}
  for (const [k, to] of [
    ['app', 'appMb'],
    ['coverage', 'coverageMb'],
    ['task', 'taskMb'],
  ]) {
    if (raw[k] === undefined) continue
    if (!Number.isInteger(raw[k]) || raw[k] < MIN_ISOLATE_MB)
      bad(
        `engineHeapBudgetMb.${k} must be an integer of at least ${MIN_ISOLATE_MB} (MB) (got ${JSON.stringify(raw[k])})`,
      )
    out[to] = raw[k]
  }
  for (const k of Object.keys(raw))
    if (!['app', 'coverage', 'task'].includes(k)) bad(`engineHeapBudgetMb has no key "${k}" (use app, coverage, task)`)
  return out
}

function engineHasIsolateCaps(cfg, deps) {
  if (typeof deps.isolateCaps === 'boolean') return deps.isolateCaps
  try {
    const { engineFor } = require('./engines')
    return (deps.engineFor || engineFor)('brsNode', cfg).caps.includes(ISOLATE_HEAP_PATCH)
  } catch {
    return false
  }
}

/**
 * @param {any} cfg
 * @param {{ maxHeapMb?: number, coverage?: boolean, isolateCaps?: boolean, engineFor?: Function, totalmem?: () => number, constrainedMemory?: () => number, warn?: (m: string) => void }} [deps]
 * @returns {{ mode: 'process', heapMb: number } | { mode: 'isolates', appMb: number, coverageMb: number, taskMb: number }}
 * Throws EngineHeapConfigError for a bad engineHeapMb or engineHeapBudgetMb.
 */
function resolveHeapPlan(cfg, deps = {}) {
  const explicit = deps.maxHeapMb || (cfg && cfg.engineHeapMb)
  const warn = deps.warn || ((m) => console.error(m))
  const rawBudget = cfg && cfg.engineHeapBudgetMb
  // The budget is validated only when it will be used: an explicit engineHeapMb ignores it, whatever it holds.
  if (explicit !== undefined && explicit !== null) {
    if (rawBudget !== undefined && rawBudget !== null)
      warn('[brighttest] engineHeapMb is set, so engineHeapBudgetMb is ignored (one cap for every isolate)')
    return { mode: 'process', heapMb: resolveEngineHeapMb(cfg, deps) }
  }
  const given = validateBudget(rawBudget)
  if (!engineHasIsolateCaps(cfg, deps)) {
    if (Object.keys(given).length)
      warn(
        '[brighttest] engineHeapBudgetMb needs a patched engine with per-isolate heap caps (patch BRS-28 of @ramonlobo/brs-node); using the single default cap',
      )
    return { mode: 'process', heapMb: resolveEngineHeapMb(cfg, deps) }
  }
  // A shard of a sharded run gets its share of the machine: the shards' budgets add up to one machine's.
  const memMb = Math.floor(usableMb(deps) / (cfg && cfg.shard ? cfg.shard.count : 1))
  for (const [k, mb] of Object.entries(given))
    if (mb > memMb)
      warn(
        `[brighttest] engineHeapBudgetMb.${k.replace(/Mb$/, '')} ${mb} MB is above this machine's memory (${memMb} MB); the engine may swap or be killed`,
      )
  return { mode: 'isolates', ...defaultBudget(memMb, deps.coverage === true), ...given }
}

// The node argv prefix and environment additions for a plan.
function heapArgs(plan) {
  return plan.mode === 'process' ? [`--max-old-space-size=${plan.heapMb}`] : []
}
function heapEnv(plan) {
  if (plan.mode === 'process') return {}
  return {
    BRS_APP_HEAP_MB: String(plan.appMb),
    BRS_COVERAGE_TASK_HEAP_MB: String(plan.coverageMb),
    BRS_TASK_HEAP_MB: String(plan.taskMb),
  }
}

// The environment of the engine child in isolates mode. A --max-old-space-size in the user's NODE_OPTIONS would override
// the engine's per-Worker resourceLimits (argv used to win over it), so it is removed there (other options stay).
// Warns once per process when the removed value differs from the app cap.
const HEAP_OPT = /(?:^|\s)--max[-_]old[-_]space[-_]size(?:=|\s+)(\S+)/g
let warnedNodeOptions = false
function childEnv(plan, base = process.env, warn = (m) => console.error(m)) {
  const env = { ...base, ...heapEnv(plan) }
  if (plan.mode !== 'isolates' || typeof base.NODE_OPTIONS !== 'string') return env
  const removed = []
  const stripped = base.NODE_OPTIONS.replace(HEAP_OPT, (_all, v) => {
    removed.push(v)
    return ' '
  })
    .replace(/\s+/g, ' ')
    .trim()
  if (!removed.length) return env
  if (stripped) env.NODE_OPTIONS = stripped
  else delete env.NODE_OPTIONS
  if (!warnedNodeOptions && removed.some((v) => v !== String(plan.appMb))) {
    warnedNodeOptions = true
    warn(
      `[brighttest] ignoring --max-old-space-size=${removed[removed.length - 1]} in NODE_OPTIONS: the per-isolate heap budget applies (app ${plan.appMb} MB); set engineHeapMb or engineHeapBudgetMb in brighttest.json to change it`,
    )
  }
  return env
}
function resetNodeOptionsWarning() {
  warnedNodeOptions = false
}

// One phrase for messages: what the engine was given.
function describePlan(plan) {
  return plan.mode === 'process'
    ? `engineHeapMb ${plan.heapMb} per isolate`
    : `heap budget: app ${plan.appMb} MB, coverage task ${plan.coverageMb} MB, Task hosts ${plan.taskMb} MB each`
}

module.exports = {
  resolveHeapPlan,
  heapArgs,
  heapEnv,
  childEnv,
  resetNodeOptionsWarning,
  describePlan,
  defaultBudget,
  ISOLATE_HEAP_PATCH,
}
