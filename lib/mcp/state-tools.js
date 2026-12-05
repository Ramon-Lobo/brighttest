// @ts-check
'use strict'
const { fail } = require('./common')

// MCP app state tools: app_state_get, app_state_set, app_state_snapshot.
// Validation is the flow-step validation (state-steps.normalizeStep), not a second copy: layers, paths,
// snapshot names and the node reference are checked by the same code, and writes go through the same hub command
// path (stateOps.prepare allow-list and type checks run in the hub and in the agent). The two write tools run on the
// session hub window (one session lease and one hub per MCP session, shared with the net tools): the first write waits
// for the agent's own hello (it retries every 30 s), later writes find it connected. Reads use the ECP agent node and
// need no hub and never open a window. No tool takes a host, a password or a hub token.

// Session members used: the device lane and window (withDevice), the hub, the config and the limits.
const NEEDS = ['env', 'limits', 'hub', 'agentSeen', 'withDevice', 'loadCfg']

const LAYER_DESC = 'Layer: global, scene, node or registry (set); global, scene or focus (get)'

class ArgError extends Error {
  constructor(m) {
    super(m)
    this.code = 'INVALID_ARGS'
  }
}

/** @param {string} key @param {Record<string, any>} arg @returns {any} the normalised flow step (shape owned by state-steps) */
function build(key, arg) {
  const stateSteps = require('../e2e/state-steps')
  const clean = Object.fromEntries(Object.entries(arg).filter(([, v]) => v !== undefined))
  try {
    return stateSteps.normalizeStep(key, clean, 0, ArgError)
  } catch (e) {
    throw fail('INVALID_ARGS', String(e.message).replace(/^line 0: /, ''))
  }
}

function appStateGet(ctx, args, call) {
  return ctx.withDevice(call, async ({ device }) => {
    const appstate = require('../e2e/appstate')
    const v = await appstate.readStateView(device, {
      layer: args.layer,
      path: args.path,
      maxBytes: ctx.limits.maxStateBytes,
      masks: appstate.stateMasks(ctx.loadCfg()),
    })
    return {
      source: v.source,
      ...(v.layer !== undefined ? { layer: v.layer } : {}),
      ...(v.path !== undefined ? { path: v.path } : {}),
      value: v.value,
      bytes: v.bytes,
    }
  })
}
function appStateSet(ctx, args, call) {
  const step = build('setState', {
    layer: args.layer,
    path: args.path,
    value: args.value,
    node: args.node,
    ack: args.ack,
  })
  if (!('value' in args)) throw fail('INVALID_ARGS', 'value is required')
  requireHubToken(ctx)
  return ctx.withDevice(
    call,
    async ({ device }) => {
      const r = await runStateStep({ ctx, call, device, step })
      return { ok: true, layer: step.layer, path: step.path, detail: r.detail }
    },
    { window: 'state', precheck: (dev) => requireAgentNode(ctx, dev) },
  )
}
function appStateSnapshot(ctx, args, call) {
  const step = build('snapshot', { name: args.name })
  requireHubToken(ctx)
  return ctx.withDevice(
    call,
    async ({ device }) => {
      const r = await runStateStep({
        ctx,
        call,
        device,
        step,
        after: (st) => st.hub.stateOps.getSnapshot(`${st.scope}:${step.name}`),
      })
      // Same masks as the readers: a snapshot is a copy of the published state.
      const appstate = require('../e2e/appstate')
      const raw = r.extra || {}
      const masked = appstate.maskAgent(
        { layers: Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, { state: v }])) },
        appstate.stateMasks(ctx.loadCfg()),
      )
      const layers = Object.fromEntries(Object.entries(masked.layers).map(([k, v]) => [k, v.state]))
      const bytes = Buffer.byteLength(JSON.stringify(layers), 'utf8')
      if (bytes > ctx.limits.maxStateBytes)
        throw fail(
          'APP_STATE_TOO_LARGE',
          `snapshot is ${bytes} bytes, over the ${ctx.limits.maxStateBytes}-byte cap; nothing was truncated`,
          { data: { bytes, cap: ctx.limits.maxStateBytes } },
        )
      return { name: step.name, layers, bytes, detail: r.detail }
    },
    { window: 'state', precheck: (dev) => requireAgentNode(ctx, dev) },
  )
}

// Token: the hub only accepts the build's baked token when it is the operator's BRIGHTTEST_HUB_TOKEN. Checked before
// any lease is taken; the value itself is never read into a message.
function requireHubToken(ctx) {
  if (!require('../instrument/hub').hubTokenFromEnv(ctx.env)) {
    throw fail(
      'STATE_NO_HUB_TOKEN',
      'app_state_set and app_state_snapshot need BRIGHTTEST_HUB_TOKEN (32 hex characters) in the MCP server environment: the same value the app was built with (brighttest instrument build --net). No device request was sent.',
    )
  }
}

// Agent node: checked under a command lease before the window opens, so a missing node starts no hub and holds no
// session lease. Shared with the CLI (lib/e2e/state-once.js).
function requireAgentNode(ctx, { device }) {
  return require('../e2e/state-once').requireAgentNode(device, { maxStateBytes: ctx.limits.maxStateBytes })
}

// One state step on the window's hub (never starts a hub). Waits up to limits.stateConnectMs for the agent to be
// connected (live), then runs the step. Returns { detail, extra }.
/** @param {{ ctx: *, call: *, device: *, step: *, after?: function }} o */
async function runStateStep({ ctx, call, device, step, after }) {
  return require('../e2e/state-once').runStateOnce({
    hub: ctx.hub,
    cfg: ctx.loadCfg(),
    device,
    step,
    signal: call.signal,
    connectMs: ctx.limits.stateConnectMs,
    stepMs: ctx.limits.stateStepMs,
    label: 'mcp',
    after,
    agentSeen: ctx.agentSeen,
    onLive: () => {
      ctx.agentSeen = true
    },
  })
}

/** @returns {import('../../types/mcp').ToolDef[]} */
function defs() {
  return [
    {
      name: 'app_state_get',
      description:
        'Read the published app state (instrumented build: __bt_agent layers; older builds: __bt_state). Optionally narrow by layer (global, scene, focus) and a dotted path (case-insensitive segments). Output is capped; errors with STATE_NOT_PUBLISHED when the build is not instrumented.',
      inputSchema: {
        type: 'object',
        properties: {
          layer: { type: 'string', maxLength: 64, description: 'Layer name, e.g. global, scene, focus' },
          path: {
            type: 'string',
            maxLength: 256,
            description: 'Dotted path inside the layer (or inside all layers when no layer is given)',
          },
        },
        additionalProperties: false,
      },
      lease: true,
      handler: appStateGet,
    },
    {
      name: 'app_state_set',
      description:
        'Set one value in the running instrumented app (the setState flow step). The agent applies only its allow-listed ops and refuses type mismatches without crashing. Runs on the session hub window: the first write opens it (one device lease held for the session, released after 10 minutes without a device call) and waits up to 35 s for the app agent to connect; later writes are fast. Needs BRIGHTTEST_HUB_TOKEN in the server environment (the value used for instrument build --net) and the instrument hub port (instrument.hub.port). The app network is not touched unless a net tool is used. Errors: STATE_NO_HUB_TOKEN, STATE_NOT_INSTRUMENTED, STATE_AGENT_UNREACHABLE, STATE_AGENT_GONE, STATE_CMD_FAILED, STATE_ACK_TIMEOUT, DEVICE_BUSY.',
      inputSchema: {
        type: 'object',
        properties: {
          layer: { type: 'string', maxLength: 16, description: LAYER_DESC + '; default global' },
          path: {
            type: 'string',
            maxLength: 256,
            description: 'Dotted path such as user.tier; for registry <section>.<key>',
          },
          value: { description: 'JSON value to write (string, number, boolean, null, array or object)' },
          node: {
            type: 'object',
            properties: { id: { type: 'string', maxLength: 128, description: 'SceneGraph node id (layer node only)' } },
            required: ['id'],
            additionalProperties: false,
          },
          ack: { type: 'string', maxLength: 16, description: 'applied (default) or reflected' },
        },
        required: ['path', 'value'],
        additionalProperties: false,
      },
      lease: true,
      timeoutMs: (limits) => limits.stateToolTimeoutMs,
      handler: appStateSet,
    },
    {
      name: 'app_state_snapshot',
      description:
        'Take a named snapshot of the app state layers through the agent and return the layers (capped, never truncated). The snapshot lives only for this call, so restore is not offered. Same session hub window, connect wait, token and errors as app_state_set.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', maxLength: 64, description: 'Snapshot name: letters, digits, "_", "-" or "."' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      lease: true,
      timeoutMs: (limits) => limits.stateToolTimeoutMs,
      handler: appStateSnapshot,
    },
  ]
}

module.exports = { NEEDS, defs, appStateGet, appStateSet, appStateSnapshot }
