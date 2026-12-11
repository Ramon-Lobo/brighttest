'use strict'
// CLI glue for `--shards` / config `shards` (see lib/shards.js). prepare() returns undefined when the run goes on as one
// process (the default, and a shard child after it has loaded its plan), or an exit code number when it has finished the
// run itself (a sharded run) or must stop (a bad value).
const shards = require('./shards')

async function prepare(cfg, opts, argv) {
  try {
    if (opts.shardPlan) {
      // internal: this process is one shard of a parent's run
      cfg.shard = shards.loadShard(opts.shardPlan, opts.shardIndex)
      return undefined
    }
    const fromFlag = opts.shards !== undefined
    const raw = fromFlag ? opts.shards : cfg.shards
    if (raw === undefined || raw === null) return undefined
    const want = shards.parseShards(raw, fromFlag ? '--shards' : 'shards (brighttest.json)')
    if (opts.device || opts.crossCheck) {
      if (!fromFlag) return undefined // the config key is for the headless lanes only
      console.error('[brighttest] --shards applies to the headless lanes only (not --device or --cross-check).')
      return 2
    }
    if (!want.auto && want.n === 1) return undefined
    if (opts.netRecord) {
      console.error('[brighttest] --net-record cannot be combined with --shards (one HAR file per run).')
      return 2
    }
    if (cfg.shardGroups !== undefined) shards.checkGroups(cfg.shardGroups)
    const specs = shards.listSpecs(cfg, { noSgnode: !!opts.noSgnode })
    const coverage = opts.coverage === true
    let n = want.n
    if (want.auto) {
      const m = shards.machine()
      n = shards.autoShards({ cpus: m.cpus, memMb: m.memMb, specs: specs.length, coverage })
      if (n < 2) {
        console.error(
          `[brighttest] shards: auto chose 1 (${m.cpus} CPU(s), ${m.memMb} MB, ${specs.length} spec file(s)); running in one process`,
        )
        return undefined
      }
    }
    if (specs.length < 2) {
      console.error(`[brighttest] shards: ${specs.length} spec file(s) found; running in one process`)
      return undefined
    }
    return await shards.runShards(cfg, opts, argv, Math.min(n, specs.length), specs) // undefined: run in one process
  } catch (e) {
    if (e instanceof shards.ShardConfigError) {
      console.error(`[brighttest] ${e.message}`)
      return 2
    }
    throw e
  }
}

module.exports = { prepare }
