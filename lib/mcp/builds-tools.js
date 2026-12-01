// @ts-check
'use strict'
const { CONTRACT, fail } = require('./common')

// Build store tool: builds_list. A plain function (ctx, args, call); ctx is the session coordinator.
const NEEDS = ['cwd', 'env', 'loadCfg']

function buildsList(ctx, args) {
  if (args.kind !== undefined && args.kind !== 'store' && args.kind !== 'instrumented')
    throw fail('INVALID_ARGUMENT', 'kind must be "store" or "instrumented"')
  let all
  try {
    const store = require('../builds/store').openStore({ cfg: ctx.loadCfg(), rootDir: ctx.cwd, env: ctx.env })
    all = store.list().builds
  } catch (e) {
    throw fail('BUILD_STORE_UNAVAILABLE', 'the build store could not be read')
  }
  const hits = all
    .filter(
      (b) =>
        (!args.kind || b.kind === args.kind) && (!args.tag || b.tags.includes(args.tag)) && (!args.pinned || b.pinned),
    )
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  const limit = args.limit || 50
  const builds = hits.slice(0, limit).map((b) => ({
    id: b.id,
    title: (b.manifest && b.manifest.title) || null,
    version: (b.manifest && b.manifest.version) || null,
    label: b.label,
    kind: b.kind,
    size: b.size,
    createdAt: b.createdAt,
    pinned: !!b.pinned,
    tags: b.tags,
    installCount: b.installCount,
    lastInstall: b.lastInstall ? { at: b.lastInstall.at, ok: !!b.lastInstall.ok } : null,
  }))
  return { contract: CONTRACT, total: all.length, matched: hits.length, truncated: hits.length > builds.length, builds }
}

module.exports = { NEEDS, buildsList }
