// @ts-check
'use strict'

// One state step on a hub that is already running (never starts a hub), shared by the MCP state tools and the CLI
// `state set` / `state snapshot` commands. Waits up to connectMs for the app agent to be connected (live), runs the
// step, and always ends the flow and releases the hub's fast-cadence hold. Failures carry a stable `code`.

const STEP_TIMEOUT_MS = 8000
const POLL_MS = 100
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const fail = (code, message) => Object.assign(new Error(message), { code })

// Agent node: the dev app must publish the agent node (__bt_agent). Run under a lease before a hub starts, so a
// missing node starts no hub. `limits` is { maxStateBytes }.
/** @param {*} device @param {{ maxStateBytes?: number }} [limits] */
async function requireAgentNode(device, limits = {}) {
  const ag = await require('./appstate').readAgentState(device, undefined, { maxBytes: limits.maxStateBytes })
  if (!ag.present)
    throw fail(
      'STATE_NOT_INSTRUMENTED',
      'the running app does not publish the brighttest agent node (__bt_agent): it is not an instrumented build, or it is not running. Build with `brighttest instrument build --net`, sideload it and launch it.',
    )
}

// `agentSeen`: the agent was live on this hub before (changes the connect-timeout wording); `onLive` fires when it is.
// `hubLabel` names the hub in messages ("session hub" for MCP); `staysOpen` adds the MCP window sentences.
/**
 * @param {{ hub: *, cfg: *, device: *, step: *, signal?: AbortSignal, connectMs: number, stepMs?: number,
 *   label?: string, after?: function, agentSeen?: boolean, onLive?: function, hubLabel?: string, staysOpen?: boolean }} o
 * @returns {Promise<{ detail: *, extra: * }>}
 */
async function runStateOnce({
  hub,
  cfg,
  device,
  step,
  signal,
  connectMs,
  stepMs,
  label = 'mcp',
  after,
  agentSeen = false,
  onLive,
  hubLabel = 'session hub',
  staysOpen = true,
}) {
  const stateSteps = require('./state-steps')
  if (!hub) throw fail('STATE_NO_HUB', `the ${hubLabel} is not running`)
  const began = stateSteps.beginFlow({
    flow: { steps: [step], config: {}, file: label, name: label },
    hub,
    cfg,
    label,
    helloBase: 0,
  })
  if (began.error) throw fail('STATE_NO_HUB', began.error)
  const state = began.state
  const release = typeof hub.hold === 'function' ? hub.hold() : null // fast cadence for the whole step, released below
  try {
    const deadline = Date.now() + connectMs
    while (!hub.agentLive()) {
      if (signal && signal.aborted) throw new Error(String(signal.reason || 'aborted'))
      if (Date.now() >= deadline) {
        throw agentSeen
          ? fail(
              'STATE_AGENT_GONE',
              `the app agent was connected to the ${hubLabel} but is not polling any more (the app exited or restarted?). Relaunch the instrumented app; ` +
                (staysOpen
                  ? 'the session hub window stays open and the agent reconnects within about 30 seconds.'
                  : 'then run the command again.'),
            )
          : fail(
              'STATE_AGENT_UNREACHABLE',
              `the app publishes its agent node but did not connect to the ${hubLabel} within ${Math.round(connectMs / 1000)} s. Check that the build used the same BRIGHTTEST_HUB_TOKEN, hub port and a LAN address of this machine (run brighttest doctor with BRIGHTTEST_DOCTOR_HUB_PROBE=1 for the hub reach probe).` +
                (staysOpen ? ' The session hub window stays open, so a fixed build can still connect.' : ''),
            )
      }
      await sleep(POLL_MS)
    }
    if (onLive) onLive() // the agent was seen live on this hub (the caller keeps it for the next call's wording)
    let detail
    try {
      ;({ detail } = await stateSteps.execStep(step, {
        state,
        signal,
        stepTimeoutMs: stepMs || STEP_TIMEOUT_MS,
        device,
      }))
    } catch (e) {
      if (e && e.code === 'STATE_ACK_TIMEOUT' && !hub.agentLive())
        throw fail(
          'STATE_AGENT_GONE',
          `the app agent stopped polling the ${hubLabel} before it acknowledged the command (the app exited or restarted?). Relaunch the instrumented app and retry.`,
        )
      throw e
    }
    return { detail, extra: after ? after(state) : null }
  } finally {
    if (release) release()
    stateSteps.endFlow(state)
  }
}

module.exports = { runStateOnce, requireAgentNode, STEP_TIMEOUT_MS }
