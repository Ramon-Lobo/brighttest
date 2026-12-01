'use strict'
// The state inspector routes of the Studio server, moved out of its request router with their behavior unchanged: the
// same statuses, headers and body shapes (bare {error} bodies and {error, code} bodies as before, 404 unknown route, 405
// with Allow, 503 NO_HUB, 413 cap). handleState decides per route when to take the lease, so the entries are registered
// ungated and use the `gate` the dispatcher hands to handlers.

const fs = require('fs')
const path = require('path')
const httpBody = require('../../http-body')
const studioErrors = require('../errors')
const stateSteps = require('../../e2e/state-steps')
const { QUIET_PREFIX } = require('../../instrument/hub')
const { redact: redactData } = require('../../instrument/events')
const { diffLayers } = require('../../instrument/state-ops')
const { defineRoute } = require('./table')
const { LEASE_METHODS } = require('./lease-settings')

// ---- State inspector -----------------------------------------------
// Routes over the in-process hub (net.hub: push, stateOps, log), all behind the device lease like the net routes:
//   GET    /api/state[?id=<cmd id>][&raw=1]   last state.snapshot, recent commands (ack phase), snapshot names, hellos
//   GET    /api/state/node?id=&layer=node|m[&path=][&depth=][&raw=1]   one node's fields or a component's m through the agent `get` op (quiet, 4 s)
//   POST   /api/state/cmd                     one edit { layer?, path, value, node?, ack? } (or { ops: [...] }); 202 {id, seq, session, step}
//   GET    /api/state/snapshots[?name=][&raw=1]   names, or one snapshot's layers (the export)
//   POST   /api/state/snapshots               { action: save|restore|import, name, layers? }
//   DELETE /api/state/snapshots?name=
//   GET    /api/state/diff?a=&b=[&raw=1]      layer-scoped diff of two stored snapshots
//   GET    /api/state/actions[?raw=1]         action log: state.action events (oldest first) with hashBefore/hashAfter and the recorded snapshot name
//   POST   /api/state/actions                 { action: record, entry? } snapshot the live state onto the newest entry
//                                             { action: travel, entry }  restore the snapshot recorded on that entry
//   GET    /api/state/fixtures                names of <root>/fixtures/state/*.json
//   POST   /api/state/fixtures                { action: save, name, snapshot?, raw? } write a stored snapshot; { action: load, name } read one back into the store
// Edits go through the flow step validator (state-steps), so Studio and flows accept the same paths, layers and sizes.
// Everything is redacted like the event stream; only ?raw=1 (the panel's "show raw" toggle) returns raw values.
const STATE_BODY_MAX = 256 * 1024
const STATE_CMDS_SHOWN = 50
const STATE_WAIT_MS = 12000
const STATE_READ_WAIT_MS = 4000 // simulator read: one hub snapshot round trip per GET /api/state
const NODE_ID_MAX = 256,
  NODE_PATH_MAX = 1024
const STATE_LAYERS = ['global', 'scene', 'node', 'registry'] // the layers restore and set accept

const STATE_ROUTES = {
  '/api/state': ['GET'],
  '/api/state/node': ['GET'],
  '/api/state/cmd': ['POST'],
  '/api/state/snapshots': ['GET', 'POST', 'DELETE'],
  '/api/state/diff': ['GET'],
  '/api/state/actions': ['GET', 'POST'],
  '/api/state/fixtures': ['GET', 'POST'],
}
const STATE_ACTIONS_SHOWN = 200
const STATE_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/
const stateNameOk = (n) => typeof n === 'string' && STATE_NAME_RE.test(n) && !/^\.+$/.test(n) && n !== '__proto__'

const readCapped = (req, max) => httpBody.readBody(req, { max })
// The agent already masks secret-looking keys with "<redacted:key>" before publishing, so a placeholder is never a real value.
const hasPlaceholder = (v) => /"<redacted:[^"]*>"/.test(JSON.stringify(v === undefined ? null : v))
const countPlaceholders = (v) => (JSON.stringify(v).match(/"<redacted:[^"]*>"/g) || []).length
const stateSleep = (ms) => new Promise((r) => setTimeout(r, ms))
const wantsFresh = (q) => q.get('fresh') === '1'
const treeAgeOf = (agent) => (agent && Number.isFinite(agent.treeAgeMs) ? agent.treeAgeMs : null)
const quoteYaml = (v) => JSON.stringify(v)

/** @typedef {{ p: string, req: object, res: object, url: URL, net: object|null, gate: function(boolean): Promise<boolean>, hubCtl: object|null, readLayers: function, extra: object, sendJson: function, maskAgent: function }} HandleStateOptions */
/** @param {HandleStateOptions} o */
async function handleState({ p, req, res, url, net, gate, hubCtl, readLayers, extra, sendJson, maskAgent }) {
  const known = STATE_ROUTES[p]
  if (!(p === '/api/state' || p.startsWith('/api/state/'))) return false
  if (!known) {
    sendJson(res, 404, { error: `unknown route ${p}`, code: 'NOT_FOUND' })
    return true
  }
  if (!known.includes(req.method)) {
    res.writeHead(405, { Allow: known.join(', '), 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'method not allowed', code: 'METHOD' }))
    return true
  }
  if ((!net || !net.hub) && hubCtl) {
    if (!(await gate(false))) return true
    await hubCtl.ready()
    net = hubCtl.net()
  }
  if (!net || !net.hub || !net.hub.stateOps) {
    sendJson(res, 503, {
      error: (hubCtl && hubCtl.message()) || 'no instrument hub is running in this Studio session',
      code: 'NO_HUB',
    })
    return true
  }
  if (!(await gate(req.method !== 'GET'))) return true
  const hub = net.hub
  const ops = hub.stateOps
  const paths = net.redactPaths || []
  const q = url.searchParams
  const raw = q.get('raw') === '1'
  const shown = (v) => (raw ? v : redactData(v, paths))
  // A command's `result` can carry whole layers (snapshot, get): mask it with the configured paths, like the log does.
  const showCmd = (c) => (raw || !c || c.result === undefined ? c : { ...c, result: redactData(c.result, paths) })
  const showLayers = (L) => {
    return raw ? L : maskAgent({ layers: L }, paths).layers
  }
  const fail = (status, code, message) => {
    sendJson(res, status, { error: message, code })
    return true
  }

  if (p === '/api/state') {
    if (typeof hub.watch === 'function') hub.watch() // a viewer is polling state: ask the agent for its fast cadence
    const timed = ops.tick(Date.now())
    const id = q.get('id')
    if (id) {
      const c = ops.get(id)
      return c
        ? (sendJson(res, 200, { session: hub.sessionId, command: showCmd(c) }), true)
        : fail(404, 'NOT_FOUND', `no command ${id}`)
    }
    // The live tree is the app's __bt_agent node read over ECP (the agent only posts acks), the same source as /api/tree.
    let agent = null,
      readFail = null
    if (readLayers) {
      try {
        agent = await readLayers({ fresh: wantsFresh(q) })
      } catch (e) {
        readFail = { message: e.message || String(e), code: e.code || null }
      }
    } else if (extra.hubRead) {
      // Simulator: there is no ECP node to read, so ask the app through the hub with its existing `snapshot` op (the one
      // the snapshot routes use). The read is quiet (`sr-` id): it is not logged, not streamed, not listed, and its record
      // is dropped once consumed, so a refresh loop cannot evict the action log or the state commands.
      const simState = typeof extra.simState === 'function' ? extra.simState() : null
      if (!(hub.hellos > 0) || (simState !== 'settling' && simState !== 'running')) {
        readFail = {
          message: `the simulator is not connected (state: ${simState || 'unknown'})`,
          code: 'SIM_NOT_CONNECTED',
        }
      } else {
        let full = null
        try {
          const d = ops.prepare({ op: 'snapshot', args: {}, ack: 'applied' })
          full = hub.push({ op: d.op, args: d.args, ack: d.ack }, { ack: d.ack, quiet: true })
          const deadline = Date.now() + STATE_READ_WAIT_MS
          let c
          for (;;) {
            ops.tick(Date.now())
            c = ops.get(full.id)
            if (c && c.status !== 'pending') break
            if (Date.now() >= deadline)
              throw Object.assign(new Error('no ack from the simulated app in time'), { code: 'ACK_TIMEOUT' })
            await stateSleep(25)
          }
          const L = c.status === 'done' && c.result && c.result.layers
          if (!L || typeof L !== 'object')
            throw Object.assign(new Error(c.error || 'the simulated app returned no layers'), { code: 'CMD_FAILED' })
          const cut = Array.isArray(c.result.truncated) ? c.result.truncated.filter((t) => typeof t === 'string') : []
          agent = {
            present: true,
            seq: null,
            error: null,
            truncated: cut,
            layers: Object.fromEntries(
              Object.entries(L).map(([k, v]) => [
                k,
                { state: v, truncated: cut.filter((t) => t.startsWith(k + '.') || t.startsWith(k + ':')) },
              ]),
            ),
          }
        } catch (e) {
          readFail = { message: e.message || String(e), code: e.code || null }
        } finally {
          if (full) ops.forget(full.id)
        }
      }
    }
    sendJson(res, 200, {
      session: hub.sessionId,
      hellos: hub.hellos || 0,
      lastHelloAt: hub.lastHelloAt == null ? null : hub.lastHelloAt,
      raw,
      timedOut: timed.length,
      layers: agent && agent.present && !agent.error ? showLayers(agent.layers || {}) : null,
      treeAgeMs: treeAgeOf(agent),
      agentError: readFail ? readFail.message : agent && agent.error ? agent.error : null,
      agentReadFailed: !!readFail,
      agentCode: readFail ? readFail.code : null,
      commands: ops
        .list()
        .filter((c) => !String(c.id).startsWith(QUIET_PREFIX))
        .slice(-STATE_CMDS_SHOWN)
        .map(showCmd),
      gaps: ops.gaps,
      snapshots: ops.listSnapshots(),
    })
    return true
  }

  // Action log: the app's state.action events (greenfield BTStore / config-named dispatch wrap), oldest first. An entry
  // knows the state hash before and after; a recorded entry also names the stored snapshot that time travel restores.
  const actionSnaps = extra.actionSnaps || (extra.actionSnaps = new Map()) // `${session}:${seq}` -> snapshot name
  const actionEntries = () => {
    const evs = hub.log && hub.log.since ? hub.log.since(0).filter((e) => e.kind === 'state.action') : []
    return evs.slice(-STATE_ACTIONS_SHOWN).map((e) => {
      const d = e.data || {}
      // BrightScript AA literal keys lose their case on a device (`hashbefore`), so accept both spellings; always answer camelCase.
      const pick = (a, b) => (d[a] !== undefined ? d[a] : d[b] !== undefined ? d[b] : null)
      const hb = pick('hashBefore', 'hashbefore'),
        ha = pick('hashAfter', 'hashafter')
      const snap = actionSnaps.get(`${e.session || hub.sessionId}:${e.seq}`) || null
      return {
        entry: e.seq,
        ts: e.ts,
        source: d.source || null,
        type: d.type === undefined ? null : d.type,
        payload: d.payload === undefined ? null : shown(d.payload),
        hashBefore: hb,
        hashAfter: ha,
        changed: hb !== null && ha !== null ? hb !== ha : null,
        snapshot: snap && ops.getSnapshot(snap) ? snap : null,
      }
    })
  }

  if (p === '/api/state/actions' && req.method === 'GET') {
    sendJson(res, 200, { session: hub.sessionId, raw, actions: actionEntries() })
    return true
  }

  const fixturesDir = path.join(extra.rootDir || process.cwd(), 'fixtures', 'state')
  if (p === '/api/state/fixtures' && req.method === 'GET') {
    let names = []
    try {
      names = fs
        .readdirSync(fixturesDir)
        .filter((f) => /\.json$/.test(f))
        .map((f) => f.slice(0, -5))
        .filter(stateNameOk)
        .sort()
    } catch {
      /* no fixtures yet */
    }
    sendJson(res, 200, { fixtures: names })
    return true
  }

  if (p === '/api/state/diff') {
    const a = q.get('a'),
      b = q.get('b')
    const la = a && ops.getSnapshot(a),
      lb = b && ops.getSnapshot(b)
    if (!la || !lb) return fail(404, 'NOT_FOUND', `snapshot not found: ${!la ? a : b}`)
    const wrap = (l) => ({ layers: shown(l) })
    sendJson(res, 200, { a, b, raw, diff: diffLayers(wrap(la).layers, wrap(lb).layers) })
    return true
  }

  let body = {}
  if (req.method === 'POST') {
    const got = await readCapped(req, STATE_BODY_MAX)
    if (got.over) return fail(413, 'STATE_TOO_LARGE', `body exceeds ${STATE_BODY_MAX} bytes`)
    const text = got.buf.toString('utf8')
    try {
      body = JSON.parse(text || '{}')
    } catch {
      return fail(400, 'BAD_COMMAND', 'body is not valid JSON')
    }
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return fail(400, 'BAD_COMMAND', 'body must be a JSON object')
  }

  // Queue a command; a wait=true caller gets the settled command back.
  const queue = (op, args, ack) => {
    const draft = ops.prepare({ op, args, ack })
    return hub.push({ op: draft.op, args: draft.args, ack: draft.ack }, { ack: draft.ack })
  }
  const settle = async (id) => {
    const deadline = Date.now() + STATE_WAIT_MS
    for (;;) {
      ops.tick(Date.now())
      const c = ops.get(id)
      if (c && c.status === 'done') return c
      if (c && c.status !== 'pending')
        throw Object.assign(new Error(`${c.error || c.status} (ack phase reached: ${c.phase || 'none'})`), {
          code: 'CMD_FAILED',
        })
      if (Date.now() >= deadline) throw Object.assign(new Error('no ack from the app in time'), { code: 'ACK_TIMEOUT' })
      await stateSleep(25)
    }
  }
  const typed = (e) => fail(studioErrors.stateWriteStatus(e), (e && e.code) || 'BAD_COMMAND', e.message)

  // One node's fields (layer node) or one component's `m`, read through the agent's existing `get` op (ADR 0048). Quiet like
  // the simulator read: not logged, not streamed, record dropped after use. No ECP request, no device-queue slot.
  if (p === '/api/state/node') {
    const id = q.get('id'),
      layer = q.get('layer'),
      pth = q.get('path'),
      depthRaw = q.get('depth')
    if (!id) return fail(400, 'BAD_COMMAND', 'id is required')
    if (id.length > NODE_ID_MAX) return fail(400, 'BAD_COMMAND', `id is over ${NODE_ID_MAX} characters`)
    if (layer !== 'node' && layer !== 'm') return fail(400, 'BAD_COMMAND', 'layer must be node or m')
    if (pth !== null && (pth.length > NODE_PATH_MAX || !pth || /(^\.|\.$|\.\.)/.test(pth)))
      return fail(
        400,
        'BAD_COMMAND',
        pth && pth.length > NODE_PATH_MAX
          ? `path is over ${NODE_PATH_MAX} characters`
          : 'path must be a dotted path like user.tier',
      )
    let depth
    if (depthRaw !== null) {
      depth = /^\d{1,3}$/.test(depthRaw) ? Number(depthRaw) : 0
      if (depth < 1) return fail(400, 'BAD_COMMAND', 'depth must be a positive integer')
    }
    if (!(hub.hellos > 0))
      return fail(
        409,
        'STATE_NOT_INSTRUMENTED',
        'no agent.hello seen: the app build is not instrumented or has not connected to the hub yet',
      )
    const args = { layer, node: { id } }
    if (pth) args.path = pth
    if (depth !== undefined) args.depth = depth
    let full = null
    try {
      const d = ops.prepare({ op: 'get', args, ack: 'applied' })
      full = hub.push({ op: d.op, args: d.args, ack: d.ack }, { ack: d.ack, quiet: true })
      const deadline = Date.now() + STATE_READ_WAIT_MS
      let c
      for (;;) {
        ops.tick(Date.now())
        c = ops.get(full.id)
        if (c && c.status !== 'pending') break
        if (Date.now() >= deadline) return fail(504, 'ACK_TIMEOUT', 'no answer from the app in time')
        await stateSleep(25)
      }
      if (c.status === 'timeout') return fail(504, 'ACK_TIMEOUT', c.error || 'no answer from the app in time')
      if (c.status !== 'done') {
        const m = /^([A-Z][A-Z0-9_]*): ?([\s\S]*)$/.exec(String(c.error || ''))
        const code = m ? m[1] : 'CMD_FAILED'
        return fail(
          m ? studioErrors.nodeRefusalStatus(code) : 502,
          code,
          m ? m[2] : String(c.error || 'the app refused the read'),
        )
      }
      const r = c.result && typeof c.result === 'object' ? c.result : {}
      const found = r.found === true
      const root = [layer, ...(pth ? pth.split('.') : [])]
      // Mask rooted the way the agent roots it (node.<path>, m.<path>) so a configured path hits the same keys here.
      const mask = (v) => {
        if (raw) return v
        let cur = redactData(
          root.reduceRight((acc, seg) => ({ [seg]: acc }), v),
          paths,
        )
        for (const seg of root) cur = cur && typeof cur === 'object' ? cur[seg] : cur
        return cur
      }
      const value = found ? mask(r.value === undefined ? null : r.value) : null
      sendJson(res, 200, {
        id,
        layer,
        path: pth || '',
        found,
        value,
        truncated: Array.isArray(r.truncated) ? r.truncated.filter((t) => typeof t === 'string') : [],
        depth: Number.isInteger(r.depth) ? r.depth : null,
        redacted: found && hasPlaceholder(value),
      })
    } catch (e) {
      return typed(e)
    } finally {
      if (full) ops.forget(full.id)
    }
    return true
  }

  if (p === '/api/state/cmd') {
    let step
    try {
      const arg = { ...body }
      if (arg.layer === undefined) arg.layer = 'global'
      step = stateSteps.normalizeStep('setState', arg, 0, class extends Error {})
    } catch (e) {
      return fail(400, 'BAD_COMMAND', String(e.message).replace(/^line 0: /, ''))
    }
    if (hasPlaceholder([step.value, step.ops]))
      return fail(
        400,
        'REDACTED_VALUE',
        'the value is a <redacted:...> placeholder (a masked field, not a real value); writing it would put that text into the app. Enter the real value',
      )
    if (step.layer === 'registry' && step.path && step.path.split('.').length !== 2)
      return fail(
        400,
        'BAD_COMMAND',
        'registry edits are one <section>.<key> value at a time; a nested path would write the wrong key. Edit the whole value instead',
      )
    if (!(hub.hellos > 0))
      return fail(
        409,
        'STATE_NOT_INSTRUMENTED',
        'no agent.hello seen: the app build is not instrumented or has not connected to the hub yet',
      )
    try {
      const cmd = stateSteps.setStateCommand(step)
      const full = queue(cmd.op, cmd.args, step.ack || 'applied')
      const { line, op, ...flow } = step
      const text = `- setState: { ${Object.entries(flow)
        .map(([k, v]) => `${k}: ${quoteYaml(v)}`)
        .join(', ')} }`
      sendJson(res, 202, { id: full.id, seq: full.seq, session: hub.sessionId, step: text })
    } catch (e) {
      return typed(e)
    }
    return true
  }

  if (p === '/api/state/actions') {
    const list = actionEntries()
    const entry = body.entry === undefined ? null : Number(body.entry)
    if (body.action === 'record') {
      const newest = list[list.length - 1]
      if (!newest) return fail(404, 'NOT_FOUND', 'the action log is empty')
      if (entry !== null && entry !== newest.entry)
        return fail(
          409,
          'STALE_ENTRY',
          `the live state is the state after the newest entry (${newest.entry}); older entries cannot be recorded now`,
        )
      if (!(hub.hellos > 0))
        return fail(
          409,
          'STATE_NOT_INSTRUMENTED',
          'no agent.hello seen: the app build is not instrumented or has not connected to the hub yet',
        )
      const snapName = `act-${newest.entry}`
      try {
        const c = await settle(queue('snapshot', { name: snapName }, 'applied').id)
        const layers = c.result && c.result.layers
        if (!layers || typeof layers !== 'object') return fail(502, 'CMD_FAILED', 'the agent returned no layers')
        ops.saveSnapshot(snapName, layers, Date.now())
      } catch (e) {
        if (e && (e.code === 'CMD_FAILED' || e.code === 'ACK_TIMEOUT')) return fail(502, e.code, e.message)
        return typed(e)
      }
      actionSnaps.set(`${hub.sessionId}:${newest.entry}`, snapName)
      sendJson(res, 200, { ok: true, entry: newest.entry, snapshot: snapName, actions: actionEntries() })
      return true
    }
    if (body.action === 'travel') {
      const found = entry !== null && list.find((a) => a.entry === entry)
      if (!found) return fail(404, 'NOT_FOUND', `no action log entry ${body.entry}`)
      if (!found.snapshot)
        return fail(
          409,
          'NO_SNAPSHOT',
          `entry ${found.entry} has no recorded snapshot; record one while it is the newest entry`,
        )
      if (!(hub.hellos > 0))
        return fail(
          409,
          'STATE_NOT_INSTRUMENTED',
          'no agent.hello seen: the app build is not instrumented or has not connected to the hub yet',
        )
      const layers = ops.getSnapshot(found.snapshot)
      const skipped = countPlaceholders(layers)
      const full = queue(
        'restore',
        { name: found.snapshot, layers },
        body.ack === 'reflected' ? 'reflected' : 'applied',
      )
      sendJson(res, 202, {
        id: full.id,
        seq: full.seq,
        session: hub.sessionId,
        entry: found.entry,
        snapshot: found.snapshot,
        hashAfter: found.hashAfter,
        note: `restores the recorded state only; effects of later actions (network, registry, tasks) are not undone${skipped ? `; ${skipped} redacted value${skipped === 1 ? '' : 's'} will be skipped` : ''}`,
      })
      return true
    }
    return fail(400, 'BAD_COMMAND', 'action must be record or travel')
  }

  if (p === '/api/state/fixtures') {
    if (!stateNameOk(body.name))
      return fail(
        400,
        'BAD_COMMAND',
        'name must be 1-64 letters, digits, "_", "-" or ".", and not "." / ".." / "__proto__"',
      )
    const file = path.join(fixturesDir, `${body.name}.json`)
    if (body.action === 'save') {
      const layers = ops.getSnapshot(body.snapshot === undefined ? body.name : body.snapshot)
      if (!layers)
        return fail(404, 'NOT_FOUND', `snapshot not found: ${body.snapshot === undefined ? body.name : body.snapshot}`)
      const out = body.raw === true ? layers : redactData({ layers }, paths).layers // redacted by default, like the export
      fs.mkdirSync(fixturesDir, { recursive: true })
      fs.writeFileSync(file, JSON.stringify({ v: 1, name: body.name, layers: out }, null, 2) + '\n')
      sendJson(res, 200, {
        ok: true,
        name: body.name,
        file: `fixtures/state/${body.name}.json`,
        redacted: body.raw !== true,
      })
      return true
    }
    if (body.action === 'load') {
      let doc
      try {
        doc = JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch (e) {
        return fail(
          404,
          'NOT_FOUND',
          e && e.code === 'ENOENT' ? `fixture not found: ${body.name}` : `fixture ${body.name} is not valid JSON`,
        )
      }
      const layers = doc && doc.layers
      if (!layers || typeof layers !== 'object' || Array.isArray(layers))
        return fail(400, 'BAD_COMMAND', `fixture ${body.name} has no layers object`)
      const bad = Object.keys(layers).filter((k) => !STATE_LAYERS.includes(k))
      if (bad.length)
        return fail(
          400,
          'BAD_COMMAND',
          `fixture: unknown layer ${bad.map((k) => JSON.stringify(k)).join(', ')} (allowed: ${STATE_LAYERS.join(', ')})`,
        )
      try {
        ops.saveSnapshot(body.name, layers, Date.now())
      } catch (e) {
        return typed(e)
      }
      sendJson(res, 200, { ok: true, name: body.name, snapshots: ops.listSnapshots() })
      return true
    }
    return fail(400, 'BAD_COMMAND', 'action must be save or load')
  }

  // /api/state/snapshots
  if (req.method === 'GET') {
    const name = q.get('name')
    if (!name) {
      sendJson(res, 200, { snapshots: ops.listSnapshots() })
      return true
    }
    const layers = ops.getSnapshot(name)
    if (!layers) return fail(404, 'NOT_FOUND', `snapshot not found: ${name}`)
    sendJson(res, 200, { name, raw, layers: shown(layers) })
    return true
  }
  if (req.method === 'DELETE') {
    const name = q.get('name')
    if (!name || !ops.deleteSnapshot(name)) return fail(404, 'NOT_FOUND', `snapshot not found: ${name}`)
    sendJson(res, 200, { ok: true, snapshots: ops.listSnapshots() })
    return true
  }
  const NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/
  const name = body.name
  if (typeof name !== 'string' || !NAME_RE.test(name) || /^\.+$/.test(name) || name === '__proto__')
    return fail(
      400,
      'BAD_COMMAND',
      'name must be 1-64 letters, digits, "_", "-" or ".", and not "." / ".." / "__proto__"',
    )
  try {
    if (body.action === 'import') {
      if (!body.layers || typeof body.layers !== 'object' || Array.isArray(body.layers))
        return fail(400, 'BAD_COMMAND', 'import needs layers: { <layer>: ... }')
      const bad = Object.keys(body.layers).filter((k) => !STATE_LAYERS.includes(k))
      if (bad.length)
        return fail(
          400,
          'BAD_COMMAND',
          `import: unknown layer ${bad.map((k) => JSON.stringify(k)).join(', ')} (allowed: ${STATE_LAYERS.join(', ')})`,
        )
      ops.saveSnapshot(name, body.layers, Date.now())
      sendJson(res, 200, { ok: true, name, snapshots: ops.listSnapshots() })
      return true
    }
    if (!(hub.hellos > 0))
      return fail(
        409,
        'STATE_NOT_INSTRUMENTED',
        'no agent.hello seen: the app build is not instrumented or has not connected to the hub yet',
      )
    if (body.action === 'save') {
      const c = await settle(queue('snapshot', { name }, 'applied').id)
      const layers = c.result && c.result.layers
      if (!layers || typeof layers !== 'object') return fail(502, 'CMD_FAILED', 'the agent returned no layers')
      ops.saveSnapshot(name, layers, Date.now())
      sendJson(res, 200, { ok: true, name, snapshots: ops.listSnapshots() })
      return true
    }
    if (body.action === 'restore') {
      const layers = ops.getSnapshot(name)
      if (!layers) return fail(404, 'NOT_FOUND', `snapshot not found: ${name}`)
      const skipped = countPlaceholders(layers)
      const full = queue('restore', { name, layers }, body.ack === 'reflected' ? 'reflected' : 'applied')
      sendJson(res, 202, {
        id: full.id,
        seq: full.seq,
        session: hub.sessionId,
        step: `- restore: ${quoteYaml(name)}`,
        ...(skipped
          ? {
              note: `${skipped} redacted value${skipped === 1 ? '' : 's'} (<redacted:...> markers) will be skipped on restore`,
            }
          : {}),
      })
      return true
    }
    return fail(400, 'BAD_COMMAND', 'action must be save, restore or import')
  } catch (e) {
    if (e && (e.code === 'CMD_FAILED' || e.code === 'ACK_TIMEOUT')) return fail(502, e.code, e.message)
    return typed(e)
  }
}

// deps: sendJson, maskAgent, net (an explicitly passed hub net or null), hubCtl (Studio's own hub or null), readLayers
// (async -> the agent layers read over ECP, or null for the simulator), extra ({ rootDir, actionSnaps, hubRead, simState }).
function buildStateRoutes(deps) {
  const { sendJson, maskAgent, net, hubCtl, readLayers, extra } = deps
  const handler = (req, res, url, gate) =>
    handleState({ p: url.pathname, req, res, url, net, gate, hubCtl, readLayers, extra, sendJson, maskAgent })
  // These answered every method before the table existed (the handler answers 405 itself); /api/state/<anything> matches by prefix.
  const anyMethod = (p, extra2 = {}) =>
    LEASE_METHODS.map((method) => defineRoute({ method, path: p, gate: 'none', handler, ...extra2 }))
  return [...anyMethod('/api/state'), ...anyMethod('/api/state/', { prefix: true })]
}

module.exports = { buildStateRoutes }
