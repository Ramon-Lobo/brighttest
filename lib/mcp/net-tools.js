// @ts-check
'use strict'
const { fail } = require('./common')
const { listRows } = require('../instrument/net-rows')

// Net tools: net_requests and net_mock. Plain functions (ctx, args, call); ctx is the session coordinator.
// Both open the session hub window (withDevice window: true) and use the session's net proxy and rule set.
const NEEDS = ['limits', 'net', 'ensureNet', 'hubInfo', 'withDevice']

// One URL glob at the MCP boundary: bounded length (schema) and wildcard count, so a hostile pattern stays cheap.
function checkGlob(ctx, url, what) {
  if (url === undefined) return
  const stars = (String(url).match(/\*/g) || []).length
  if (stars > ctx.limits.maxNetWildcards)
    throw fail(
      'NET_PATTERN_TOO_COMPLEX',
      `${what} has ${stars} "*" wildcards; at most ${ctx.limits.maxNetWildcards} are allowed`,
    )
}

function netRequests(ctx, args, call) {
  checkGlob(ctx, args.url, 'net_requests url')
  ctx.net() // a bad brighttest.json fails here with NET_CONFIG, before any lease or hub
  return ctx.withDevice(
    call,
    async () => {
      const n = ctx.net()
      ctx.ensureNet()
      const hubRec = ctx.hubInfo ? { ...ctx.hubInfo, leaseId: String(ctx.hubInfo.leaseId).slice(0, 8) } : null // the full lease id stays internal
      const filter = {}
      for (const k of ['method', 'url', 'status']) if (args[k] !== undefined) filter[k] = args[k]
      let all
      try {
        all = n.ctl.handle('requests', JSON.stringify(filter))
      } catch (e) {
        throw fail('NET_FAILED', e.message)
      }
      if (all.status !== 200) throw fail('NET_BAD_FILTER', all.json.error)
      const list = all.json.requests
      // ctl applied the filter and the reset-hidden ids; listRows shapes, limits and caps the rows like every surface.
      let listed
      try {
        listed = listRows(
          { requests: () => list, exchanges: () => n.proxy.exchanges() },
          { limit: args.limit || 100, maxBytes: ctx.limits.maxNetBytes, redactor: n.redactor },
        )
      } catch (e) {
        if (e.code === 'NET_OUTPUT_TOO_LARGE') throw fail(e.code, e.message, { data: e.data })
        throw e
      }
      const shown = listed.rows
      return {
        count: list.length,
        returned: shown.length,
        truncated: list.length > shown.length,
        hub: hubRec,
        requests: shown,
      }
    },
    { window: true },
  )
}

function netMock(ctx, args, call) {
  checkGlob(ctx, args.match.url, 'net_mock match.url')
  ctx.net() // a bad brighttest.json fails here with NET_CONFIG, before any lease or hub
  return ctx.withDevice(
    call,
    async () => {
      const n = ctx.net()
      ctx.ensureNet()
      if (n.rules >= ctx.limits.maxNetRules)
        throw fail(
          'NET_RULE_BUDGET_EXHAUSTED',
          `session net_mock cap reached (${ctx.limits.maxNetRules} rules). The cap resets only with a new MCP session.`,
          { data: { cap: ctx.limits.maxNetRules } },
        )
      const rule = { ...args.match, ...args.respond }
      if (args.times !== undefined) rule.times = args.times
      const out = n.ctl.handle('mock', JSON.stringify(rule))
      if (out.status !== 200) throw fail('NET_RULE_INVALID', out.json.error)
      n.rules++
      return { ok: true, id: out.json.id, scope: 'session' }
    },
    { window: true },
  )
}

module.exports = { NEEDS, netRequests, netMock }
