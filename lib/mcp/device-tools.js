// @ts-check
'use strict'
const fs = require('fs')
const path = require('path')
const { CONTRACT, cap, fail } = require('./common')
const { confineFlowPath } = require('./flow-path')

// Device tools: list_devices, device_doctor, inspect_tree, press, navigate_to, screenshot, app_state, run_flow.
// Plain functions (ctx, args, call); ctx is the session coordinator and only these members are used.
const NEEDS = [
  'cwd',
  'env',
  'limits',
  'devices',
  'createDevice',
  'target',
  'target0',
  'withDevice',
  'loadCfg',
  'pressed',
  'flowRuns',
  'lastPressEnd',
]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// Keys an agent may not press through MCP (conservative default; Volume* and the rest stay allowed).
const DENIED_KEY = /^(PowerOff|InputTuner|InputHDMI\d|InputAV\d)$/

// ---- tools ----
async function listDevices(ctx, args, call) {
  const t = ctx.target0()
  const cached = ctx.devices.cachedDevices().map((d) => ({
    host: d.host,
    name: d.name || null,
    hasPassword: !!d.hasPassword,
    last: !!d.last,
    active: !!(t && d.host === t.host),
  }))
  /** @type {any} */
  let active = null
  if (t) {
    if (!cached.some((d) => d.host === t.host))
      cached.push({ host: t.host, name: null, hasPassword: !!t.password, last: false, active: true })
    active = { host: t.host, source: t.source, reachable: false, model: null, firmware: null, developerEnabled: null }
    try {
      const caps = await ctx.createDevice({ host: t.host, password: null, ecpPort: t.ecpPort }).deviceCapabilities()
      Object.assign(active, {
        reachable: true,
        model: caps.model || null,
        firmware: caps.softwareVersion || null,
        developerEnabled: caps.developerEnabled,
      })
    } catch {
      /* reachable stays false */
    }
  }
  return { contract: CONTRACT, active, devices: cached }
}

async function doctor(ctx, args, call) {
  const t = ctx.target()
  const { inspectDevice } = require('../doctor')
  const r = await inspectDevice(t.host, t.ecpPort, { createDevice: ctx.createDevice })
  delete r.serial
  if (!r.reachable)
    throw fail('DEVICE_UNREACHABLE', `device ${t.host} is unreachable: ${r.error}`, { data: { checks: r.checks } })
  return r
}

function inspectTree(ctx, args, call) {
  return ctx.withDevice(call, async ({ device }) => {
    const sg = require('../e2e/sgnodes')
    const sel = require('../e2e/select')
    const max = Math.min(args.maxNodes || ctx.limits.maxTreeNodes, ctx.limits.maxTreeNodes)
    const tree = args.selector ? await sg.fetchTreeFor(device, args.selector) : await sg.fetchTree(device)
    let list
    if (args.selector) {
      try {
        list = sel.matchAll(tree.roots, args.selector).map((n) => ({ node: n, depth: null }))
      } catch (e) {
        throw fail('INVALID_SELECTOR', e.message)
      }
    } else {
      list = []
      ;(function walk(nodes, depth) {
        for (const n of nodes) {
          list.push({ node: n, depth })
          walk(n.children, depth + 1)
        }
      })(tree.roots, 0)
    }
    const out = []
    let bytes = 2
    /** @type {string | null} */
    let truncated = null
    for (const { node, depth } of list) {
      if (out.length >= max) {
        truncated = out.length >= ctx.limits.maxTreeNodes ? 'node-cap' : 'maxNodes'
        break
      }
      const item = projectNode(node, depth, ctx.limits.maxTextChars)
      const size = Buffer.byteLength(JSON.stringify(item)) + 1
      if (bytes + size > ctx.limits.maxTreeBytes) {
        truncated = 'byte-cap'
        break
      }
      bytes += size
      out.push(item)
    }
    const res = {
      totalNodes: sg.flatten(tree.roots).length,
      matched: list.length,
      returned: out.length,
      truncated: truncated !== null,
      bytes,
    }
    if (truncated) res.truncatedReason = truncated
    res[args.selector ? 'matches' : 'nodes'] = out
    return res
  })
}

async function waitPressGap(ctx, signal) {
  const wait = ctx._lastPressEnd + ctx.limits.pressGapMs - Date.now()
  if (wait > 0) await sleep(wait)
  if (signal && signal.aborted) throw new Error('aborted')
}

function press(ctx, args, call) {
  const { VALID_KEYS } = require('../e2e/flow')
  const key = args.key
  if (!(VALID_KEYS.includes(key) || /^Lit_.$/u.test(key))) {
    throw fail(
      'INVALID_KEY',
      `unknown key "${key}"; valid keys: ${VALID_KEYS.join(', ')}, or Lit_<char> for one literal character`,
      { data: { validKeys: VALID_KEYS } },
    )
  }
  if (DENIED_KEY.test(key))
    throw fail(
      'KEY_NOT_ALLOWED',
      `the key "${key}" is not allowed through MCP (power and input-switch keys are blocked by default)`,
    )
  const count = args.count || 1
  return ctx.withDevice(call, async ({ device }) => {
    checkPressBudget(ctx, count)
    let done = 0
    try {
      for (let i = 0; i < count; i++) {
        await waitPressGap(ctx, call.signal)
        try {
          await device.keypress(key)
        } finally {
          ctx._lastPressEnd = Date.now()
        }
        done++
        ctx.pressed++
      }
    } catch (e) {
      e.data = { ...(e.data || {}), pressed: done, requested: count }
      throw e
    }
    return { key, pressed: done, sessionPresses: ctx.pressed, sessionPressCap: ctx.limits.maxPressesPerSession }
  })
}

function checkPressBudget(ctx, n) {
  const left = ctx.limits.maxPressesPerSession - ctx.pressed
  if (n > left) {
    throw fail(
      'PRESS_BUDGET_EXHAUSTED',
      `session press cap reached: ${ctx.pressed} of ${ctx.limits.maxPressesPerSession} used, ${left} left, ${n} requested. The cap resets only with a new MCP session.`,
      { data: { used: ctx.pressed, cap: ctx.limits.maxPressesPerSession } },
    )
  }
}

function navigateTo(ctx, args, call) {
  return ctx.withDevice(call, async ({ device }) => {
    const sg = require('../e2e/sgnodes')
    const nav = require('../e2e/navigate')
    const left = ctx.limits.maxPressesPerSession - ctx.pressed
    const max = Math.min(args.maxPresses || ctx.limits.maxNavigatePresses, left)
    if (max < 1) checkPressBudget(ctx, 1)
    const keys = []
    const wrapper = Object.create(device)
    wrapper.keypress = async (k) => {
      await waitPressGap(ctx, call.signal)
      try {
        await device.keypress(k)
      } finally {
        ctx._lastPressEnd = Date.now()
      }
      keys.push(k)
      ctx.pressed++
    }
    const lastFocused = async () => {
      try {
        return summarizeFocus(nav.focusedNode((await sg.fetchTree(device)).roots))
      } catch {
        return null
      }
    }
    let r
    try {
      r = await nav.focusTo(wrapper, args.selector, { maxPresses: max })
    } catch (e) {
      if (e && e.code === 'FOCUS_FAILED')
        throw fail('FOCUS_FAILED', e.message, { data: { keys, lastFocused: await lastFocused() } })
      if (e && /^selector/.test(e.message || '')) throw fail('INVALID_SELECTOR', e.message)
      e.data = { ...(e.data || {}), keys }
      throw e
    }
    return { presses: r.presses, keys, focused: await lastFocused() }
  })
}

function screenshot(ctx, args, call) {
  return ctx.withDevice(call, async ({ device, target }) => {
    if (!target.password)
      throw fail(
        'NO_DEV_PASSWORD',
        'screenshots need the device dev password, configured out of band (ROKU_PASSWORD in the environment or a project .env, or the device cache); it is never a tool parameter',
      )
    const { buffer, ext } = await device.screenshot()
    if (buffer.length > ctx.limits.maxScreenshotBytes) {
      throw fail(
        'SCREENSHOT_TOO_LARGE',
        `screenshot is ${buffer.length} bytes, over the ${ctx.limits.maxScreenshotBytes}-byte cap; nothing was truncated`,
        { data: { bytes: buffer.length, cap: ctx.limits.maxScreenshotBytes } },
      )
    }
    return {
      __image: { data: buffer.toString('base64'), mimeType: ext === 'png' ? 'image/png' : 'image/jpeg' },
      bytes: buffer.length,
      format: ext,
    }
  })
}

function appState(ctx, args, call) {
  return ctx.withDevice(call, async ({ device }) => {
    const sg = require('../e2e/sgnodes')
    const appstate = require('../e2e/appstate')
    // Same lookup order as the assertState flow step: the instrumented agent node (__bt_agent, node-id fast path;
    // a miss falls back to the full tree) first, then the legacy hand-published __bt_state node from that tree.
    const tree = await sg.fetchTreeFor(device, { id: appstate.AGENT_NODE_ID })
    let res
    let agent
    try {
      agent = appstate.extractAgentState(tree.roots, { maxBytes: ctx.limits.maxStateBytes })
    } catch (e) {
      if (e && e.code === 'STATE_TOO_LARGE')
        throw fail(
          'APP_STATE_TOO_LARGE',
          `app state is over the ${ctx.limits.maxStateBytes}-byte cap; nothing was truncated`,
          { data: { cap: ctx.limits.maxStateBytes } },
        )
      throw e
    }
    if (agent.present && !agent.error) res = { state: agent.layers, raw: JSON.stringify(agent.layers) }
    else {
      res = appstate.extractAppState(tree.roots)
      if (!res.present && agent.present)
        throw fail('STATE_UNREADABLE', `the published agent state could not be read: ${agent.error}`)
      if (!res.present)
        throw fail(
          'STATE_NOT_PUBLISHED',
          'the app does not publish state: no __bt_agent or __bt_state node (the build is not instrumented)',
        )
    }
    if (res.error) throw fail('STATE_UNREADABLE', `the published state could not be read: ${res.error}`)
    const bytes = Buffer.byteLength(res.raw, 'utf8')
    if (bytes > ctx.limits.maxStateBytes)
      throw fail(
        'APP_STATE_TOO_LARGE',
        `app state is ${bytes} bytes, over the ${ctx.limits.maxStateBytes}-byte cap; nothing was truncated`,
        { data: { bytes, cap: ctx.limits.maxStateBytes } },
      )
    return { state: res.state, bytes }
  })
}

function runFlow(ctx, args, call) {
  const file = confineFlowPath(ctx.cwd, args.path) // before any read or device call
  return ctx.withDevice(call, async ({ device }) => {
    if (ctx.flowRuns >= ctx.limits.maxFlowRunsPerSession) {
      throw fail(
        'FLOW_BUDGET_EXHAUSTED',
        `session flow-run cap reached (${ctx.limits.maxFlowRunsPerSession}). The cap resets only with a new MCP session.`,
        { data: { cap: ctx.limits.maxFlowRunsPerSession } },
      )
    }
    const { loadFlow, checkRequires, FlowError } = require('../e2e/flow')
    const { execStep } = require('../e2e/run')
    let flow
    try {
      flow = loadFlow(file)
    } catch (e) {
      throw fail('FLOW_INVALID', e instanceof FlowError ? cap(e.message) : 'the flow could not be read')
    }
    ctx.flowRuns++
    const info = await device.deviceInfo()
    const steps = []
    const summary = (extra) => ({
      flow: flow.name,
      total: flow.steps.length,
      passed: steps.filter((s) => s.ok).length,
      steps,
      ...extra,
    })
    const why = flow.requires ? checkRequires(flow.requires, info) : null
    if (why) return summary({ skipped: cap(why) })
    const realRoot = fs.realpathSync(ctx.cwd)
    // Same redaction inputs as the CLI runner's makeCtx: the project config (switch and masks), env, the flow's config.
    const cfg = { ...ctx.loadCfg(), rootDir: ctx.cwd }
    const opts = { screenshotsMode: 'off', rootDir: ctx.cwd }
    const stepCtx = {
      device,
      cfg,
      opts,
      flow,
      redactState: require('../e2e/appstate').redactStateOn({ cfg, opts, flow }, ctx.env),
      stepTimeoutMs: (flow.config.timeout || 10) * 1000,
      deviceInfo: info,
      noSystemDialog: flow.config.noSystemDialog === true,
      signal: call.signal,
      // Nested runFlow files get the same confinement as the top-level path, and no parse error echoes file content.
      resolveSubflow: (resolved) => confineFlowPath(ctx.cwd, path.relative(realRoot, resolved)),
      quietSubflowErrors: true,
    }
    for (let i = 0; i < flow.steps.length; i++) {
      const step = flow.steps[i]
      try {
        const { detail } = await execStep(step, stepCtx)
        steps.push({ index: i, op: step.op, line: step.line, ok: true, ...(detail ? { detail: cap(detail) } : {}) })
      } catch (e) {
        if (e && e.code === 'REQUIRES_UNMET') return summary({ skipped: cap(e.message) })
        const msg = cap(e && e.message)
        steps.push({
          index: i,
          op: step.op,
          line: step.line,
          ok: false,
          message: msg,
          ...(e && e.code ? { code: e.code } : {}),
        })
        throw fail('FLOW_FAILED', `flow ${flow.name} failed at step ${i + 1} (${step.op}): ${msg}`, {
          data: summary({ failedStep: i }),
        })
      }
    }
    return summary({})
  })
}

function projectNode(n, depth, maxText) {
  const o = { id: n.id, subtype: n.subtype }
  if (depth !== null) o.depth = depth
  if (n.text != null) {
    o.text = n.text.length > maxText ? n.text.slice(0, maxText) : n.text
    if (n.text.length > maxText) o.textTruncated = true
  }
  if (n.bounds) o.bounds = n.bounds
  if (n.visible !== null) o.visible = n.visible
  if (n.focusable !== null) o.focusable = n.focusable
  if (n.focused) o.focused = true
  return o
}

function summarizeFocus(n) {
  return n ? { id: n.id, subtype: n.subtype, bounds: n.bounds } : null
}

module.exports = { NEEDS, listDevices, doctor, inspectTree, press, navigateTo, screenshot, appState, runFlow }
