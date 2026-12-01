// @ts-check
'use strict'

// The brighttest-mcp/v1 tool set (ADR 0003). Names and schemas are a public contract, snapshot-tested
// (test/mcp-schema.test.js). Every tool is built on the existing e2e primitives; none takes a password,
// host or absolute path. A handler is a plain function (ctx, args, call): ctx is the session coordinator
// (lib/mcp/session.js), call carries the abort signal. It returns plain data, or throws an Error whose
// `code` becomes the typed error code of the tool result. A tool may set timeoutMs, a function of the limits
// giving its run budget; without it the call gets limits.toolTimeoutMs.

const { CONTRACT, fail } = require('./common')
const { confineFlowPath } = require('./flow-path')
const deviceTools = require('./device-tools')
const netTools = require('./net-tools')
const buildsTools = require('./builds-tools')

// ---- limits (defaults; the server takes overrides for tests) ----------------------------------------
const LIMITS = {
  maxTreeNodes: 500, // nodes returned by inspect_tree before it flags truncation
  maxTreeBytes: 64 * 1024, // JSON bytes of the nodes list
  maxTextChars: 200, // per node text
  maxScreenshotBytes: 2 * 1024 * 1024,
  maxStateBytes: 128 * 1024,
  maxNetRequests: 500,
  maxNetBytes: 128 * 1024, // JSON bytes of the net_requests list
  maxNetRules: 100, // net_mock rules per session
  maxNetWildcards: 8, // `*` characters in one URL glob
  maxPressesPerSession: 500,
  maxPressesPerCall: 20,
  maxNavigatePresses: 30,
  maxFlowRunsPerSession: 10,
  queueWaitMs: 30000, // how long a device call may wait behind earlier ones before it is dropped
  pressGapMs: 250, // end-to-start gap between presses of this session
  toolTimeoutMs: 30000,
  flowTimeoutMs: 120000,
  stateConnectMs: 35000, // first state write: how long to wait for the app agent to connect to the session hub
  stateToolTimeoutMs: 45000, // app_state_set / app_state_snapshot: 35 s agent connect wait plus the step
  maxPerfSamples: 10, // perf_summary: schema max and sampling loop
  perfIntervalMs: 1000, // perf_summary: sampling cadence
  perfSampleDeadlineMs: 20000, // perf_summary: stop sampling and return truncated
  maxPerfTextures: 50, // perf_summary: schema max of topTextures
  maxPerfR2d2Chars: 8 * 1024 * 1024, // a larger r2d2-bitmaps body is not parsed for the inventory
  maxPerfBytes: 32 * 1024, // perf_summary JSON bytes
  maxDeviceTextChars: 200, // bitmap names, device messages
  maxTraceItems: 50, // perf_trace_summary: schema max of top
  maxTraceNameChars: 120, // slice, counter and instant names
  maxTraceFiles: 20, // perf_trace_summary: files list
  maxTraceBytes: 64 * 1024, // perf_trace_summary JSON bytes
}

// ---- schemas -----------------------------------------------------------------------------------------
const SELECTOR = {
  type: 'object',
  description: 'Match nodes in the live SceneGraph tree. All given keys must hold. Prefer id.',
  properties: {
    id: { type: 'string', description: 'SceneGraph node id' },
    subtype: { type: 'string', description: 'Node type, e.g. Label, RowList' },
    text: { type: 'string', description: 'Exact visible text' },
    textContains: { type: 'string', description: 'Substring of visible text' },
    uri: { type: 'string', description: 'Exact uri (posters, images)' },
    visible: { type: 'boolean' },
    focusable: { type: 'boolean' },
    focused: { type: 'boolean', description: 'Only the deepest focused node' },
    index: { type: 'integer', minimum: 0, description: 'Pick the Nth match (0-based)' },
  },
  additionalProperties: false,
  minProperties: 1,
}

const NO_ARGS = { type: 'object', properties: {}, additionalProperties: false }

const TOOLS = [
  {
    name: 'list_devices',
    description:
      'List the Roku devices brighttest knows (cached) and the one this session targets, with model, firmware and reachability. Devices come only from the brighttest resolution chain (ROKU_HOST, project .env, cache); no serial numbers or passwords are returned.',
    inputSchema: NO_ARGS,
    lease: false,
    handler: deviceTools.listDevices,
  },
  {
    name: 'device_doctor',
    description:
      'Read-only capability check of the target device (developer mode, ECP mode, firmware, video mode) with the exact fix text for anything wrong. Does not take the device lease.',
    inputSchema: NO_ARGS,
    lease: false,
    handler: deviceTools.doctor,
  },
  {
    name: 'inspect_tree',
    description:
      'Read the live SceneGraph tree. Without a selector returns a bounded depth-first node list; with a selector returns only the matching nodes. An empty match is a normal result (matches: []). Output is capped; truncated is true when the cap cut nodes.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: SELECTOR,
        maxNodes: {
          type: 'integer',
          minimum: 1,
          maximum: LIMITS.maxTreeNodes,
          description: `Nodes to return, at most ${LIMITS.maxTreeNodes}`,
        },
      },
      additionalProperties: false,
    },
    lease: true,
    handler: deviceTools.inspectTree,
  },
  {
    name: 'press',
    description:
      'Press a remote key on the device, one or more times, spaced by the ECP queue gap. Keys are the Roku remote key names (Up, Down, Left, Right, Select, Back, Home, ...) or Lit_<char> for one literal character. The session has a press cap.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Remote key name or Lit_<char>' },
        count: {
          type: 'integer',
          minimum: 1,
          maximum: LIMITS.maxPressesPerCall,
          description: `Presses, default 1, at most ${LIMITS.maxPressesPerCall} per call`,
        },
      },
      required: ['key'],
      additionalProperties: false,
    },
    lease: true,
    handler: deviceTools.press,
  },
  {
    name: 'navigate_to',
    description:
      'Move D-pad focus onto the first node matching the selector (the "click X" of a D-pad world). Returns the keys pressed and the final focused node. Fails with the last focused node when the target cannot be reached. Counts against the press cap.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: SELECTOR,
        maxPresses: {
          type: 'integer',
          minimum: 1,
          maximum: LIMITS.maxNavigatePresses,
          description: `Press budget for this move, default ${LIMITS.maxNavigatePresses}`,
        },
      },
      required: ['selector'],
      additionalProperties: false,
    },
    lease: true,
    handler: deviceTools.navigateTo,
  },
  {
    name: 'screenshot',
    description:
      'Capture a screenshot of the sideloaded app as an inline image. Needs the dev password configured out of band (ROKU_PASSWORD or the device cache); it is never a tool parameter. Only works while the dev channel is in front.',
    inputSchema: NO_ARGS,
    lease: true,
    handler: deviceTools.screenshot,
  },
  {
    name: 'app_state',
    description:
      "Read the app's self-published state from an instrumented build: the __bt_agent node (its global, scene and focus layers) first, or the legacy __bt_state node when there is no readable agent node. Errors with STATE_NOT_PUBLISHED when neither node is published (the build is not instrumented).",
    inputSchema: NO_ARGS,
    lease: true,
    handler: deviceTools.appState,
  },
  {
    name: 'run_flow',
    description:
      'Run one *.e2e.yaml flow from the project (path relative to the project root, no ".." and no absolute path) and return the per-step results. A failing flow returns isError with the failing step. The session has a flow-run cap and the call has a duration cap.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          maxLength: 512,
          description: 'Flow file relative to the project root, ending in .e2e.yaml',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    lease: true,
    timeoutMs: (limits) => limits.flowTimeoutMs,
    handler: deviceTools.runFlow,
  },
  {
    name: 'net_requests',
    description:
      "List the HTTP requests this session's net proxy has seen (newest last): method, url, status, duration, source and whether a mock answered it (mocked). Auth headers, tokens and sensitive query values are redacted. Optional filters: method, url glob, status. Output is capped by limit. The first net call opens a net window: one device lease held for the session plus a session hub that carries the app's live traffic. The window is released after 10 minutes without a device call (or earlier at session end, the lease cap, or lease loss); the result shows the hub while it is open (hub, else null; leaseId shows its first 8 characters only). The app reaches the hub only if the build and the MCP server share the hub token: set BRIGHTTEST_HUB_TOKEN in the server environment to the value used for instrument build --net. Mocks and the request list stay until the session ends.",
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', description: 'HTTP method filter, e.g. GET' },
        url: { type: 'string', maxLength: 256, description: 'URL glob filter, e.g. **/catalog' },
        status: { type: 'integer', minimum: 100, maximum: 599, description: 'Response status filter' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: LIMITS.maxNetRequests,
          description: `Entries to return (the newest), default 100, at most ${LIMITS.maxNetRequests}`,
        },
      },
      additionalProperties: false,
    },
    lease: true,
    handler: netTools.netRequests,
  },
  {
    name: 'net_mock',
    description:
      "Add a mock for matching requests: answer them with the given status and JSON or text body instead of the origin. First match wins, newest rule first. The mock lives until the MCP session ends; there is no way to make it permanent. The first net call opens a net window (one device lease held for the session, plus a session hub for the app's live traffic), released after 10 minutes without a device call, at session end, or on lease loss. Needs BRIGHTTEST_HUB_TOKEN in the server environment (the value used for instrument build --net) for the app to reach the hub. Mocks stay until the session ends even after the window is released.",
    inputSchema: {
      type: 'object',
      properties: {
        match: {
          type: 'object',
          description: 'Which requests to answer',
          properties: {
            method: { type: 'string', description: 'HTTP method, e.g. GET (any when omitted)' },
            url: { type: 'string', maxLength: 256, description: 'URL glob, e.g. **/catalog' },
          },
          required: ['url'],
          additionalProperties: false,
        },
        respond: {
          type: 'object',
          description: 'The canned response',
          properties: {
            status: { type: 'integer', minimum: 100, maximum: 599, description: 'Status code, default 200' },
            json: { description: 'JSON body (any JSON value)' },
            body: { type: 'string', maxLength: 65536, description: 'Text body, when json is not given' },
            headers: {
              type: 'object',
              description: 'Response headers (string values)',
              additionalProperties: { type: 'string', maxLength: 1024 },
            },
            delayMs: { type: 'integer', minimum: 0, maximum: 10000, description: 'Delay before answering' },
          },
          additionalProperties: false,
        },
        times: { type: 'integer', minimum: 1, maximum: 1000, description: 'Stop matching after this many hits' },
      },
      required: ['match', 'respond'],
      additionalProperties: false,
    },
    lease: true,
    handler: netTools.netMock,
  },
  {
    name: 'builds_list',
    description:
      'List the packages in the brighttest build store (built or sideloaded zips), newest first: id, title, version, kind (store or instrumented), size, date, pinned state, tags and the last install result. Read-only; takes no lease and never touches a device. Returns no host, store path, token or hub URL. To install one on a device, ask the human or run "brighttest builds install <id>" (it takes the device lease); there is no install tool.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', description: 'Only builds of this kind: store or instrumented' },
        tag: { type: 'string', description: 'Only builds carrying this tag' },
        pinned: { type: 'boolean', description: 'true: only pinned builds' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Builds to return, at most 500 (default 50)' },
      },
      additionalProperties: false,
    },
    lease: false,
    handler: buildsTools.buildsList,
  },
  ...require('./state-tools').defs(),
  ...require('./perf-tools').defs(),
]

// ---- argument validation (the schema subset used above) ----------------------------------------------
// Returns null when valid, else a message naming the field. Pure.
/** @param {import('../../types/mcp').ToolSchema} schema @param {any} value @param {string} where @returns {string | null} */
function validate(schema, value, where) {
  const t = schema.type
  const typeOk =
    t === 'object'
      ? value !== null && typeof value === 'object' && !Array.isArray(value)
      : t === 'integer'
        ? Number.isInteger(value)
        : t === 'string'
          ? typeof value === 'string'
          : t === 'boolean'
            ? typeof value === 'boolean'
            : true
  if (!typeOk) return `${where} must be ${t === 'integer' || t === 'object' ? 'an' : 'a'} ${t}`
  if (t === 'integer') {
    if (schema.minimum !== undefined && value < schema.minimum) return `${where} must be >= ${schema.minimum}`
    if (schema.maximum !== undefined && value > schema.maximum) return `${where} must be <= ${schema.maximum}`
  }
  if (t === 'string' && schema.maxLength !== undefined && value.length > schema.maxLength)
    return `${where} must be at most ${schema.maxLength} characters`
  if (t === 'object') {
    const props = schema.properties || {}
    const extra =
      schema.additionalProperties && typeof schema.additionalProperties === 'object'
        ? schema.additionalProperties
        : null
    for (const r of schema.required || []) if (value[r] === undefined) return `${where}.${r} is required`
    for (const k of Object.keys(value)) {
      if (!Object.prototype.hasOwnProperty.call(props, k)) {
        if (extra) {
          const bad = validate(extra, value[k], `${where}.${k}`)
          if (bad) return bad
        } else if (schema.additionalProperties === false) return `${where}.${k} is not a known parameter`
        continue
      }
      const bad = validate(props[k], value[k], `${where}.${k}`)
      if (bad) return bad
    }
    if (schema.minProperties !== undefined && Object.keys(value).length < schema.minProperties)
      return `${where} needs at least ${schema.minProperties} property`
  }
  return null
}

module.exports = { CONTRACT, LIMITS, TOOLS, validate, confineFlowPath, fail }
