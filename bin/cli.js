#!/usr/bin/env node
// @ts-check
'use strict'
const { loadConfig, ConfigError } = require('../lib/config')
const { parseFlags, exitAfterFlush } = require('../lib/cli-parse')

// loadConfig for command paths with no handler of their own: a bad or unreadable config prints one
// "[brighttest] <message>" line (the message names the file) and ends the command with code 2, never a stack trace.
// It throws a marker that run() turns into the exit code, so the process still ends through exitAfterFlush.
class CommandExit extends Error {
  constructor(code) {
    super(`command exited with ${code}`)
    this.name = 'CommandExit'
    this.code = code
  }
}

function loadConfigOrExit(cwd, configPath) {
  try {
    return loadConfig(cwd, configPath)
  } catch (e) {
    if (e instanceof ConfigError || (e && e.name === 'InstrumentConfigError')) {
      console.error(`[brighttest] ${e.message}`)
      throw new CommandExit(2)
    }
    throw e
  }
}

// Table-driven parse: defaults merged under the parsed values. `noPositionals` turns a stray argument into an error.
function parseWith(spec, defaults, argv, noPositionals = false) {
  const r = parseFlags(spec, argv)
  if (noPositionals) for (const p of r.positionals) r.errors.push(`unexpected argument "${p}"`)
  return { o: { ...defaults, ...r.values }, positionals: r.positionals, errors: r.errors }
}

// Print each parse error for a command and give the usage exit code.
function usageErrors(cmd, errors) {
  for (const m of errors) console.error(`[brighttest ${cmd}] ${m}`)
  console.error(`see: brighttest ${cmd} --help`)
  return 2
}

// Prompt a line from the terminal; `hidden` masks the typed characters (for passwords).
function askLine(q, hidden = false) {
  return new Promise((resolve) => {
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout, terminal: true })
    // readline has no public API to mask input; the internal fields are typed here.
    /** @typedef {{ _writeToOutput: (s: string) => void, output: NodeJS.WritableStream }} ReadlinePrivate */
    const masked = /** @type {import('readline').Interface & ReadlinePrivate} */ (rl)
    if (hidden) masked._writeToOutput = (s) => masked.output.write(s.includes(q) || s.includes('\n') ? s : '*')
    rl.question(q, (a) => {
      rl.close()
      if (hidden) process.stdout.write('\n')
      resolve(a.trim())
    })
  })
}

function parseArgs(argv) {
  const opts = { device: false, coverage: false, junit: null, host: null, password: null, config: null, lcov: null }
  const DEFAULT_LCOV = 'coverage/lcov.info'
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--device=any') {
      opts.device = true
      opts.devicePool = true
    } else if (a === '--device' || a === '-d') {
      opts.device = true
      // `--device any`: take the first free device of deviceLease.pool (an explicit --host still wins).
      if (argv[i + 1] === 'any') {
        opts.devicePool = true
        i++
      }
    } else if (a === '--host') opts.host = argv[++i]
    else if (a === '--password' || a === '--pass') opts.password = argv[++i]
    else if (a === '--junit') opts.junit = argv[++i]
    else if (a === '--config' || a === '-c') opts.config = argv[++i]
    else if (a === '--lcov') {
      const n = argv[i + 1]
      opts.lcov = n && !n.startsWith('-') ? argv[++i] : DEFAULT_LCOV
    } else if (a === '--coverage') opts.coverage = true
    else if (a === '--shards') opts.shards = argv[++i]
    else if (a.startsWith('--shards=')) opts.shards = a.slice(9)
    else if (a === '--shard-plan') opts.shardPlan = argv[++i]
    else if (a === '--shard-index') opts.shardIndex = argv[++i]
    else if (a === '--no-sgnode' || a === '--skip-sgnode') opts.noSgnode = true
    else if (a === '--leftovers') opts.leftovers = argv[++i]
    else if (a.startsWith('--leftovers=')) opts.leftovers = a.slice(12)
    else if (a === '--cross-check') opts.crossCheck = true
    else if (a === '--ts-host') opts.tsHost = true
    else if (a === '--ts') opts.ts = true
    else if (a === '--ts-lcov') opts.tsLcov = argv[++i]
    else if (a.startsWith('--ts-lcov=')) opts.tsLcov = a.slice(10)
    else if (a === '--timeout') opts.timeout = parseInt(argv[++i], 10) || undefined
    else if (a.startsWith('--timeout=')) opts.timeout = parseInt(a.slice(10), 10) || undefined
    else if (a === '--idle-timeout') opts.idleTimeout = argv[++i]
    else if (a.startsWith('--idle-timeout=')) opts.idleTimeout = a.slice(15)
    else if (a === '--help' || a === '-h') opts.help = true
    else if (a === '--version' || a === '-v') opts.version = true
    else if (a.startsWith('--host=')) opts.host = a.slice(7)
    else if (a.startsWith('--password=')) opts.password = a.slice(11)
    else if (a.startsWith('--junit=')) opts.junit = a.slice(8)
    else if (a.startsWith('--lcov=')) opts.lcov = a.slice(7)
    // device lease (device and cross-check lanes)
    else if (a === '--wait') opts.wait = argv[++i]
    else if (a.startsWith('--wait=')) opts.wait = a.slice(7)
    else if (a === '--as') opts.as = argv[++i]
    else if (a.startsWith('--as=')) opts.as = a.slice(5)
    else if (a === '--purpose') opts.purpose = argv[++i]
    else if (a.startsWith('--purpose=')) opts.purpose = a.slice(10)
    else if (a === '--no-lease') opts.noLease = true
    // headless network fixtures (instrument.net): --net-record [file] records passthrough traffic to a HAR
    else if (a === '--net-record') {
      const n = argv[i + 1]
      opts.netRecord = n && !n.startsWith('-') ? argv[++i] : true
    } else if (a.startsWith('--net-record=')) opts.netRecord = a.slice(13)
    else if (a === '--net-unmatched') opts.netUnmatched = argv[++i]
    else if (a.startsWith('--net-unmatched=')) opts.netUnmatched = a.slice(16)
    else if (a === '--instrument') opts.instrument = true
    else if (a.startsWith('--instrument=')) opts.instrumentValue = a.slice(13)
  }
  return opts
}

// `brighttest doctor [--host <ip>] [--ecp-port <n>] [--json] [--show-serial]`: read-only device check.
const DOCTOR_HELP = `
brighttest doctor — check a Roku's capabilities and print the exact fix for anything wrong

Usage: brighttest doctor [--host <ip>] [--ecp-port <n>] [--json] [--show-serial]
       brighttest doctor --engines [--json]

  --engines  Run the engine-caps probe with the resolved brs-node and print the capability table, the engine
             flavor and the probe result. BRS-02 (Label.forceUpperCase) is shown as NON-DEVICE. Exit 1 when the
             probe fails or disagrees with the package metadata. No device is contacted.

  Reads the device-info only (no password, no lease, no keypresses), except with BRIGHTTEST_DOCTOR_HUB_PROBE=1:
  that opt-in hub probe needs ROKU_PASSWORD, takes the lease and replaces the dev channel. Exit 0 when every check passes,
  1 when one fails or the device is unreachable, 2 on a usage error. The serial is hidden unless --show-serial.
`
const DOCTOR_SPEC = {
  host: { flags: ['--host'], type: 'string' },
  ecpPort: { flags: ['--ecp-port'], type: 'string' },
  json: { flags: ['--json'], type: 'boolean' },
  showSerial: { flags: ['--show-serial'], type: 'boolean' },
  engines: { flags: ['--engines'], type: 'boolean' },
  help: { flags: ['--help', '-h'], type: 'boolean' },
}
const DOCTOR_DEFAULTS = { host: null, ecpPort: null, json: false, showSerial: false, engines: false, help: false }
const doctorFlags = (rest) => parseWith(DOCTOR_SPEC, DOCTOR_DEFAULTS, rest, true)
function parseDoctorArgs(rest) {
  return doctorFlags(rest).o
}

// `brighttest ts [--coverage] [--junit <f>] [--ts-lcov <f>] [-- <jest args>]`: run the project's own Jest (TypeScript lane).
const TS_HELP = `
brighttest ts — run the project's own Jest (TypeScript components) and report the results

Usage: brighttest ts [--coverage] [--junit <file>] [--ts-lcov <file>] [--timeout <sec>] [--config <brighttest.json>] [-- <jest args>]

  Spawns the project's Jest as a child process (never imported) on the project's Node, from the project folder, with
  --json --outputFile added; results come from that file and Jest's exit code. Fails closed: a failed test, a suite that
  failed to run, a missing or unreadable results file, no tests (unless --passWithNoTests is passed to Jest) or a
  non-zero Jest exit all give exit 1.

  --coverage        Also pass --coverage and write Jest's lcov.info to --ts-lcov; prints a "Coverage: TypeScript" table
                    (its own total; it is never combined with the BrightScript table). The Jest config must write lcov.
  --ts-lcov <file>  Where to write the TypeScript LCOV (default coverage/ts/lcov.info)
  --junit <file>    Write a JUnit XML file with one <testsuite name="brighttest.ts">
  --timeout <sec>   Kill Jest after this many seconds (config: ts.timeoutSec, default 600)
  -- <jest args>     Everything after -- goes to Jest unchanged

Config (brighttest.json "ts", all optional): projectDir, node, command (replaces the whole Jest command), jestConfig,
args, timeoutSec. Without projectDir the folder is rootDir or its parent, whichever lists jest or has a roku-config file.
Exit codes: 0 pass, 1 any failure, 2 usage or setup error (no project, Jest not found, bad config), 3 --coverage and no lcov.info.
`
const TS_SPEC = {
  coverage: { flags: ['--coverage'], type: 'boolean' },
  junit: { flags: ['--junit'], type: 'string' },
  tsLcov: { flags: ['--ts-lcov'], type: 'string' },
  timeout: { flags: ['--timeout'], type: 'int' },
  config: { flags: ['--config', '-c'], type: 'string' },
  help: { flags: ['--help', '-h'], type: 'boolean' },
}
const TS_DEFAULTS = { coverage: false, junit: null, tsLcov: null, timeout: null, config: null, help: false }
// Splits at the first `--`: our flags before it, Jest's arguments after it.
function tsFlags(rest) {
  const i = rest.indexOf('--')
  const ours = i < 0 ? rest : rest.slice(0, i)
  const r = parseWith(TS_SPEC, TS_DEFAULTS, ours, true)
  return { ...r, jestArgs: i < 0 ? [] : rest.slice(i + 1) }
}

// `brighttest state get|set|snapshot`: read, change or copy the app's published state, each under a command lease.
const STATE_HELP = `
brighttest state get — read the app's published state from a running Roku, masked and capped, then exit
brighttest state set — change the running app's state through the instrumented agent (see below)
brighttest state snapshot — copy the running app's state layers, masked (see below)

Usage: brighttest state get [--layer <global|scene|focus>] [--path <dotted.path>] [--json]
                            [--host <ip>] [--ecp-port <n>] [--wait <dur>] [--as <agent>] [--purpose <text>]
       brighttest state get --studio [--studio-url <url>] [--layer <name>] [--path <dotted.path>] [--json]
                            [--host <ip>] [--ecp-port <n>]

  --layer <name>    Narrow to one layer (global, scene or focus).
  --path <a.b.c>    Narrow to a dotted path inside the layer (or inside the whole state when no layer is given).
  --json            Print the read as one JSON line on stdout; an error as {"error":{"code","message","data"}}.
  --wait <dur>      Device lease: how long to queue for the device (default 0 = exit 75 at once when busy).
  --as <agent>      Device lease: holder label (or BRIGHTTEST_AGENT).
  --purpose <text>  Device lease: what this read is for (shown in \`brighttest device status\`).
  --studio          Read through the Studio on this machine that already holds the device, instead of taking the lease.
                    Takes no lease and starts nothing; values are masked by Studio and again here. Not with --wait,
                    --as or --purpose.
  --studio-url <u>  Use that Studio (http://127.0.0.1:<port>, localhost or [::1] only); implies --studio.

  Reads what the app already publishes: no launch, no Home press (even though it takes its own short lease), no hub,
  no token. The app must be running an instrumented build.
  Sensitive keys and instrument.state.redact.paths are masked as <redacted:...>; output is capped
  at 128 KB (narrow with --layer and --path). Human mode: one header line on stderr, the value as indented JSON on stdout.
  The device is the first of --host, ROKU_HOST, the project .env or the cached device.
  Exit codes: 0 ok, 1 read failed, 2 usage error, 3 state not published (not an instrumented build, or the app
  is not running), 75 device busy, 77 lease lost, 78 lease directory unusable. With --studio also: 69 no Studio holds
  the device (it is free; run without --studio), 75 the device is held by something that is not a Studio, 1 for a
  Studio that is unreachable or has no instrument hub. Studio reads the agent node only (no legacy __bt_state).

Usage: brighttest state set --path <dotted.path> (--value <json> | --string <text> | --value-file <file|->)
                            [--layer <global|scene|node|m|registry>] [--node <id>] [--ack <applied|reflected>]
                            [--dry-run] [--yes] [--json] [--connect-timeout <dur>]
                            [--host <ip>] [--ecp-port <n>] [--wait <dur>] [--as <agent>] [--purpose <text>]
       brighttest state set --ops-file <file|-> [--layer <name>] [--node <id>] [--ack <phase>] [same flags]

  state set CHANGES THE RUNNING APP. Like state get it presses no Home. It sends one command (set, or registry.write for --layer registry) through an
  instrumented build. Nothing is sent until you confirm: run with --dry-run first to see the plan (no device, no lease),
  then confirm at the prompt, or pass --yes (required when there is no terminal).
  --value <json>       Strict JSON: '"premium"', 3, true, '{"a":1}'. Not JSON: use --string.
  --string <text>      Send this text as a string.
  --value-file <f|->   Read the JSON value from a file or stdin, so a secret never sits in argv or shell history.
  --ops-file <f|->     A JSON list of { "path", "value" } applied as one atomic batch (not for --layer registry).
  --layer <name>       global (default), scene, node, m or registry (path is <section>.<key>).
  --node <id>          SceneGraph node id (for --layer node or m).
  --dry-run            Print the plan (host, layer, paths, value types and sizes, the hub op) and exit 0.
  --yes                Confirm without the prompt. Without --yes a terminal is required (otherwise exit 2).
  --connect-timeout    How long to wait for the app agent to connect to this command's own hub (default 35s, max 2m);
                       the app dials in every 0 to 31 s, so the first command can wait that long.
  Needs BRIGHTTEST_HUB_TOKEN (the value the app was built with). The command starts its own hub for one command and stops
  it; it never goes through Studio and never touches the app's network. A value is never printed, except in the plan for
  an inline --value or --string that no mask covers (use --value-file for secrets); the audit line and lease purpose
  hold the path only. Masked values (redact.paths, sensitive keys) and file values show as <hidden> in the plan.
  There is no restore, merge or callFunc here.
  Exit codes: 0 applied, 1 cancelled or failed (ack timeout, agent unreachable or gone, hub failure), 2 usage or
  validation (placeholder value, missing token, no terminal without --yes), 3 app not instrumented, 75 device busy,
  77 lease lost, 78 lease directory unusable, 130/143 interrupted.

Usage: brighttest state snapshot [--name <name>] [--layer <name>] [--out <file.json>] [--force] [--json]
                                 [--connect-timeout <dur>] [--host <ip>] [--ecp-port <n>] [--wait <dur>]
                                 [--as <agent>] [--purpose <text>]

  Takes a named snapshot through the agent and prints the layers, masked and capped at 128 KB (never truncated).
  It does not change the app, so there is no confirmation. --out writes { "v": 1, "name", "layers" } (the masked copy,
  so not a full backup; Studio's fixture loader reads it) and refuses an existing file unless --force.
  --name defaults to cli-<yyyymmdd-hhmmss>. Same token, hub, connect wait and exit codes as state set.
`
const STATE_SPEC = {
  layer: { flags: ['--layer'], type: 'string' },
  path: { flags: ['--path'], type: 'string' },
  json: { flags: ['--json'], type: 'boolean' },
  host: { flags: ['--host'], type: 'string' },
  ecpPort: { flags: ['--ecp-port'], type: 'string' },
  wait: { flags: ['--wait'], type: 'string' },
  as: { flags: ['--as'], type: 'string' },
  purpose: { flags: ['--purpose'], type: 'string' },
  studio: { flags: ['--studio'], type: 'boolean' },
  studioUrl: { flags: ['--studio-url'], type: 'string' },
  value: { flags: ['--value'], type: 'string' },
  string: { flags: ['--string'], type: 'string' },
  valueFile: { flags: ['--value-file'], type: 'string' },
  opsFile: { flags: ['--ops-file'], type: 'string' },
  node: { flags: ['--node'], type: 'string' },
  ack: { flags: ['--ack'], type: 'string' },
  dryRun: { flags: ['--dry-run'], type: 'boolean' },
  yes: { flags: ['--yes'], type: 'boolean' },
  connectTimeout: { flags: ['--connect-timeout'], type: 'string' },
  name: { flags: ['--name'], type: 'string' },
  out: { flags: ['--out'], type: 'string' },
  force: { flags: ['--force'], type: 'boolean' },
  help: { flags: ['--help', '-h'], type: 'boolean' },
}
const STATE_DEFAULTS = {
  layer: null,
  path: null,
  json: false,
  host: null,
  ecpPort: null,
  wait: null,
  as: null,
  purpose: null,
  studio: false,
  studioUrl: null,
  value: null,
  string: null,
  valueFile: null,
  opsFile: null,
  node: null,
  ack: null,
  dryRun: false,
  yes: false,
  connectTimeout: null,
  name: null,
  out: null,
  force: false,
  help: false,
}

const STATE_WRITE_FLAGS = [
  'value',
  'string',
  'valueFile',
  'opsFile',
  'node',
  'ack',
  'dryRun',
  'yes',
  'connectTimeout',
  'name',
  'out',
  'force',
]
const STATE_OWN_FLAGS = {
  get: [],
  set: ['value', 'string', 'valueFile', 'opsFile', 'node', 'ack', 'dryRun', 'yes', 'connectTimeout'],
  snapshot: ['name', 'out', 'force', 'connectTimeout'],
}
// Flags that belong to another `state` action are a usage error; writes never go through Studio.
function stateFlagErrors(sub, o) {
  const errors = []
  for (const k of STATE_WRITE_FLAGS)
    if (o[k] !== null && o[k] !== false && !STATE_OWN_FLAGS[sub].includes(k))
      errors.push(`--${k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())} does not apply to state ${sub}`)
  if (sub === 'snapshot' && o.path !== null) errors.push('--path does not apply to state snapshot')
  if (sub !== 'get' && o.studio) errors.push(`state ${sub} never goes through Studio; use its State panel`)
  return errors
}

const DEVICES_HELP = `
brighttest devices — discover Rokus on the network and cache one's credentials

Usage:
  brighttest devices            Scan the LAN for Rokus, list them, and (in a terminal) offer to save one so commands
                                default to it (no --host needed). The dev password is prompted for, never printed.
  brighttest devices --help     Show this help (no network scan).

To see who is using a device, run: brighttest device status
`

// `brighttest setup`: find or take a Roku host, check it, and save it as ROKU_HOST in the project .env.
const SETUP_HELP = `
brighttest setup — make a Roku the project's default device (ROKU_HOST in .env)

Usage: brighttest setup [--host <ip>] [--write | --print] [--shell bash|zsh|fish|sh|powershell|cmd|all]
                        [--env-file <path>] [--ecp-port <n>] [--force] [--json]

  Without --host it discovers Rokus on the network. It checks the device like doctor (device-info only: no lease,
  no password, no keypress), then asks before writing ROKU_HOST=<ip> to ./.env and adds .env to .gitignore.
  --write saves without asking (for agents); --print never writes; with no terminal it writes only with --write.
  It prints the export line for your shell and never edits a shell profile. The dev password is never asked for,
  stored or printed: set ROKU_PASSWORD, or run brighttest devices to cache it. --force writes even when a check fails.
  Exit 0 done, 1 the device check failed (nothing written), 2 usage or no host chosen.
`
const SETUP_SPEC = {
  host: { flags: ['--host'], type: 'string' },
  shell: { flags: ['--shell'], type: 'string' },
  envFile: { flags: ['--env-file'], type: 'string' },
  ecpPort: { flags: ['--ecp-port'], type: 'string' },
  write: { flags: ['--write'], type: 'boolean' },
  print: { flags: ['--print'], type: 'boolean' },
  force: { flags: ['--force'], type: 'boolean' },
  json: { flags: ['--json'], type: 'boolean' },
  help: { flags: ['--help', '-h'], type: 'boolean' },
}
const SETUP_DEFAULTS = {
  host: null,
  write: false,
  print: false,
  shell: null,
  envFile: null,
  ecpPort: null,
  force: false,
  json: false,
  help: false,
}
const setupFlags = (rest) => parseWith(SETUP_SPEC, SETUP_DEFAULTS, rest, true)
function parseSetupArgs(rest) {
  return setupFlags(rest).o
}

// `brighttest mcp`: stdio MCP server (brighttest-mcp/v1) exposing the e2e primitives to agents.
// Tool names come from the real registry (the same list `tools/list` returns), so help cannot drift.
function mcpToolNames() {
  return require('../lib/mcp/tools')
    .TOOLS.map((t) => t.name)
    .join(', ')
}
const mcpHelp = () => `
brighttest mcp — serve brighttest's deterministic e2e primitives to an AI agent over MCP (stdio)

Usage: brighttest mcp

  Speaks newline-delimited JSON-RPC 2.0 on stdin/stdout (logs go to stderr). Tools (contract brighttest-mcp/v1):
  ${mcpToolNames()}
  (net_requests, net_mock, app_state_set and app_state_snapshot open a net window; app_state_get never does, see https://ramon-lobo.github.io/brighttest/guide/mcp).

  The device comes only from the usual resolution chain (ROKU_HOST, ROKU_PASSWORD, project .env, device cache);
  no tool takes a host, a password or an absolute path. Outside a net window each device tool call takes the device
  lease for that call only and releases it when the call ends (busy: DEVICE_BUSY at once). The first net_requests, net_mock,
  app_state_set or app_state_snapshot call opens a net window: one lease held for the session, which the other device tools reuse, released after
  up to 10 minutes without a device call, at the session lease cap (deviceLease.sessionMax, default 45 minutes), on lease loss or at session end. Per-session caps apply to
  presses and flow runs.
  Exit codes: 0 on a clean end of input, 1 on an internal error, 2 on a usage error.
`

// `brighttest net convert <file.har> [-o <rules.json>]` — HAR to hand-editable rules (NET-N-T7).
const NET_HELP = `brighttest net convert <file.har> [-o <rules.json>]
  Turn a recorded HAR into a rules file (one rule per entry, ids har-1..n). Prints to stdout without -o.
  Redacted values stay redacted. Exits 1 for an unreadable or non-HAR input.

brighttest net token --ensure
  Keep the hub token per package: reuse the token stored (0600, under .brighttest/hub-tokens/) for the latest
  \`instrument build --net\`, or generate and store one. Prints the file path, the package hash prefix and
  created or reused; never the token. Export it with: export BRIGHTTEST_HUB_TOKEN="$(node -p "require('<file>').token")"

brighttest net capture [--duration <dur>] [--out <file.ndjson>] [--har <file.har>] [--method <m>] [--url <glob>]
                       [--status <code>] [--json] [--quiet] [--host <ip>] [--ecp-port <n>] [--wait <dur>]
                       [--as <agent>] [--purpose <text>] [-- <command…>]
  Watch an app's network traffic from the CLI. Takes the device lease, serves the instrument hub with a net proxy
  for up to --duration (default 120s, capped by deviceLease.sessionMax), prints one line per request, and on stop
  writes a redacted NDJSON log as requests complete (--out, default <stagingDir>/net/capture-<time>.ndjson; no
  bodies) and, with --har, a HAR of the passthrough exchanges. The HAR keeps bodies, with only your
  instrument.net.redact bodyKeys and jsonPaths applied (a warning says when none are set); headers, query values
  and URL userinfo are always masked. --method, --url and --status only filter what is printed; the file
  keeps everything. --json prints one row per line; --quiet prints no rows. With -- <command…> the command runs under
  the same lease (BRIGHTTEST_LEASE) and the capture ends when it exits, with the command's exit code; when
  --duration ends first, the command's process group is stopped and the exit code is 1.
  Needs BRIGHTTEST_HUB_TOKEN (the value the app was built with) and a non-empty instrument.net.upstreamHosts; the
  app must be a --net build. NDJSON rows and printed lines are always masked. After it stops, relaunch the app: it may keep its capture
  settings until it is relaunched. A bare number for --duration is refused: write 60s, 2m or 500ms. A hub address baked into a
  build on one LAN is unreachable from a device on another network. The capture's own refusals start with their code (USAGE, NO_HUB_TOKEN,
  NET_CONFIG, NO_UPSTREAM_HOSTS or HUB_CONFIG).
  Exit codes: 0 ok (the command's code with --), 1 hub or file failure or the time limit stopping the command, 2 usage or
  config, 75 device busy, 77 lease lost, 78 lease directory unusable.

brighttest net list <file> [--method <m>] [--url <glob>] [--status <code>] [--limit <n>] [--json]
brighttest net show <file> <row> [--json]
brighttest net list --studio [--studio-url <url>] [--method <m>] [--url <glob>] [--status <code>] [--limit <n>]
                    [--json] [--host <ip>] [--ecp-port <n>]
  Read a capture offline (no device, no lease, no token): the NDJSON that net capture --out writes, or a HAR from
  net capture --har, recordHttp or --net-record. list prints the last --limit rows (default 100) that match the
  filters, one line each; show prints one row and its request headers by the id list shows (a HAR's ids are 1..n in file
  order). Everything is masked again when read (URL userinfo, sensitive headers and query values) and bodies are never
  printed: an NDJSON row that carries a body is refused, a HAR's bodies are ignored. There is no raw mode.
  list --studio reads the live rows from the Studio on this machine that already holds the device (no file, no
  lease, nothing started): the newest rows without bodies, masked by Studio and again here, filtered here; --limit is 1
  to 500 (default 100, the newest rows) and output over 128 KB is refused (narrow with --limit or filters). --studio-url
  (http://127.0.0.1:<port>, localhost or [::1] only) implies --studio. Not with a file, --wait, --as or --purpose,
  and only on net list.
  Exit codes: 0 ok, 1 file unreadable, of unknown shape or with bodies, or no such row (with --studio: Studio
  unreachable, no hub, or output over the cap), 2 usage, 69 no Studio holds the device, 75 the device is held by
  something that is not a Studio, 78 lease directory unusable.`
const NET_SPEC = {
  help: { flags: ['--help', '-h'], type: 'boolean' },
  ensure: { flags: ['--ensure'], type: 'boolean' },
  out: { flags: ['-o', '--out'], type: 'string' },
  duration: { flags: ['--duration'], type: 'string' },
  har: { flags: ['--har'], type: 'string' },
  method: { flags: ['--method'], type: 'string' },
  url: { flags: ['--url'], type: 'string' },
  status: { flags: ['--status'], type: 'string' },
  limit: { flags: ['--limit'], type: 'string' },
  json: { flags: ['--json'], type: 'boolean' },
  quiet: { flags: ['--quiet'], type: 'boolean' },
  host: { flags: ['--host'], type: 'string' },
  ecpPort: { flags: ['--ecp-port'], type: 'string' },
  wait: { flags: ['--wait'], type: 'string' },
  as: { flags: ['--as'], type: 'string' },
  purpose: { flags: ['--purpose'], type: 'string' },
  studio: { flags: ['--studio'], type: 'boolean' },
  studioUrl: { flags: ['--studio-url'], type: 'string' },
}
const NET_DEFAULTS = {
  action: null,
  file: null,
  row: null,
  out: null,
  help: false,
  ensure: false,
  limit: null,
  duration: null,
  har: null,
  method: null,
  url: null,
  status: null,
  json: false,
  quiet: false,
  host: null,
  ecpPort: null,
  wait: null,
  as: null,
  purpose: null,
  studio: false,
  studioUrl: null,
  cmd: [],
}
const NET_CAPTURE_ONLY = [
  'duration',
  'har',
  'method',
  'url',
  'status',
  'json',
  'quiet',
  'host',
  'ecpPort',
  'wait',
  'as',
  'purpose',
]
function netFlags(argv) {
  // Everything after the first `--` is the wrapped command (net capture only).
  const dd = argv.indexOf('--')
  const head = dd < 0 ? argv : argv.slice(0, dd)
  const r = parseWith(NET_SPEC, NET_DEFAULTS, head)
  if (dd >= 0) r.o.cmd = argv.slice(dd + 1)
  r.o.action = r.positionals[0] || null
  r.o.file = r.positionals[1] || null
  const maxPositionals = r.o.action === 'show' ? 3 : 2
  if (r.o.action === 'show') r.o.row = r.positionals[2] || null
  if (r.positionals.length > maxPositionals) r.errors.push(`unexpected argument "${r.positionals[maxPositionals]}"`)
  r.o.studio = r.o.studio || r.o.studioUrl !== null
  if (r.o.studio && r.o.action !== 'list') r.errors.push('--studio is only for net list')
  if (r.o.studio && r.o.action === 'list') {
    if (r.o.file) r.errors.push('--studio reads a running Studio: a capture file and --studio are exclusive')
    for (const k of ['wait', 'as', 'purpose'])
      if (r.o[k] !== null) r.errors.push(`--${k} does not apply with --studio (no lease is taken)`)
  }
  if (r.o.action === 'list' || r.o.action === 'show') {
    const allowed =
      r.o.action === 'list'
        ? [
            'method',
            'url',
            'status',
            'limit',
            'json',
            ...(r.o.studio ? ['host', 'ecpPort', 'wait', 'as', 'purpose'] : []),
          ]
        : ['json']
    for (const k of [...NET_CAPTURE_ONLY, 'limit', 'ensure', 'out']) {
      if (r.o[k] !== NET_DEFAULTS[k] && !allowed.includes(k)) {
        const flag = k === 'out' ? '--out' : `--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`
        r.errors.push(`${flag} does not apply to net ${r.o.action}`)
      }
    }
    if (r.o.cmd.length) r.errors.push('-- <command> is only for net capture')
  } else if (r.o.action === 'capture') {
    if (r.o.file) r.errors.push(`unexpected argument "${r.o.file}"`)
    if (dd >= 0 && !r.o.cmd.length) r.errors.push('-- needs a command to run')
    if (r.o.ensure) r.errors.push('--ensure is only for net token')
    if (r.o.limit !== null) r.errors.push('--limit is only for net list')
  } else {
    if (r.o.limit !== null) r.errors.push('--limit is only for net list')
    for (const k of NET_CAPTURE_ONLY) {
      if (r.o[k] !== NET_DEFAULTS[k])
        r.errors.push(`--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} is only for net capture`)
    }
    if (r.o.cmd.length) r.errors.push('-- <command> is only for net capture')
  }
  return r
}
function parseNetArgs(argv) {
  return netFlags(argv).o
}

// `brighttest skills [install|update|export|list|uninstall] …` — a positional subcommand with its own parser.
const SKILLS_ACTIONS = ['install', 'update', 'export', 'list', 'uninstall']
const SKILLS_SPEC = {
  agent: { flags: ['--agent'], type: 'string' },
  skill: { flags: ['--skill'], type: 'string' },
  out: { flags: ['--out', '-o'], type: 'string' },
  ref: { flags: ['--ref'], type: 'string' },
  skillsDir: { flags: ['--skills-dir'], type: 'string' },
  check: { flags: ['--check'], type: 'boolean' },
  noSafety: { flags: ['--no-safety'], type: 'boolean' },
  noAgents: { flags: ['--no-agents'], type: 'boolean' },
  withHook: { flags: ['--with-hook'], type: 'boolean' },
  withMcp: { flags: ['--with-mcp'], type: 'boolean' },
  force: { flags: ['--force', '-f'], type: 'boolean' },
  help: { flags: ['--help', '-h'], type: 'boolean' },
}
const SKILLS_DEFAULTS = {
  skillsAction: 'install',
  agent: null,
  skill: null,
  out: null,
  ref: null,
  skillsDir: null,
  force: false,
  noSafety: false,
  noAgents: false,
  withHook: false,
  withMcp: false,
  check: false,
  help: false,
}
function skillsFlags(rest) {
  const r = parseWith(SKILLS_SPEC, SKILLS_DEFAULTS, rest)
  for (const p of r.positionals) {
    if (SKILLS_ACTIONS.includes(p)) r.o.skillsAction = p
    else r.errors.push(`unexpected argument "${p}"; actions: ${SKILLS_ACTIONS.join(', ')}`)
  }
  return r
}
function parseSkillsArgs(rest) {
  return skillsFlags(rest).o
}

// `brighttest instrument build [--out <zip>] [--strict|--no-strict] [--verbose] [--config <path>]`
const INSTRUMENT_ACTIONS = ['build', 'verify', 'census']
const INSTRUMENT_SPEC = {
  json: { flags: ['--json'], type: 'boolean' },
  out: { flags: ['--out', '-o'], type: 'string' },
  strictOn: { flags: ['--strict'], type: 'boolean' },
  strictOff: { flags: ['--no-strict'], type: 'boolean' },
  failOnBsc: { flags: ['--fail-on-bsc-errors'], type: 'boolean' },
  verbose: { flags: ['--verbose'], type: 'boolean' },
  config: { flags: ['--config', '-c'], type: 'string' },
  sideload: { flags: ['--sideload'], type: 'boolean' },
  reuse: { flags: ['--reuse'], type: 'boolean' },
  net: { flags: ['--net'], type: 'boolean' },
  from: { flags: ['--from'], type: 'string' },
  host: { flags: ['--host'], type: 'string' },
  wait: { flags: ['--wait'], type: 'string' },
  max: { flags: ['--max'], type: 'string' },
  expect: { flags: ['--expect'], type: 'string' },
  as: { flags: ['--as'], type: 'string' },
  purpose: { flags: ['--purpose'], type: 'string' },
  help: { flags: ['--help', '-h'], type: 'boolean' },
}
function parseInstrumentArgs(rest) {
  const o = {
    instrumentAction: null,
    out: null,
    strict: null,
    failOnBsc: false,
    verbose: false,
    config: null,
    sideload: false,
    reuse: false,
    net: false,
    from: null,
    host: null,
    wait: null,
    max: null,
    expect: null,
    as: null,
    purpose: null,
    json: false,
    target: null,
    help: false,
    unknown: [],
  }
  // The action is the first token when it is not a flag.
  const action = rest.length && !rest[0].startsWith('-') ? rest[0] : null
  const r = parseFlags(INSTRUMENT_SPEC, action === null ? rest : rest.slice(1), { onUnknown: 'collect' })
  o.instrumentAction = action
  const { strictOn, strictOff, ...v } = r.values
  Object.assign(o, v)
  if (strictOn) o.strict = true
  if (strictOff) o.strict = false // a later flag wins in the old parser; --no-strict after --strict is the common case
  const pos = r.positionals.slice()
  if (action === 'verify' && pos.length) o.target = pos.shift()
  o.unknown = [...r.unknown, ...r.errors, ...pos]
  return o
}

// Options for studio's start(): the raw parsed flags, never a host resolved here (the server decides the device).
function studioStartOptions(o, extra) {
  return {
    host: o.host,
    password: o.password,
    app: o.app,
    flowsDir: o.flowsDir,
    simulator: o.simulator === true,
    ...(o.as ? { leaseOpts: { acquireOpts: { agent: o.as } } } : {}),
    ...extra,
  }
}

// --feed <spec> sets studio.feed.device for this run only (never written to brighttest.json); the other feed keys
// come from the config or the defaults. The spec is already validated.
function studioConfigWithFeed(cfg, spec) {
  if (spec === null || spec === undefined) return cfg
  const base = (cfg && cfg.studio && cfg.studio.feed) || require('../lib/config').resolveStudioFeed({}).feed
  const studio = { ...((cfg && cfg.studio) || {}), feed: { ...base, device: spec } }
  delete studio.feedWarning
  return { ...cfg, studio }
}

// Studio start failure -> exit code: usage mistakes and a missing UI bundle are 2, everything else 1.
function studioExitCode(e) {
  return e && (e.code === 'USAGE' || e.code === 'UI_NOT_BUILT') ? 2 : 1
}

// Banner target: the simulator engine (name@version, flavor) or the device.
function studioTargetLabel(o, sim, resolveDevice, server) {
  if (sim && typeof sim.info === 'function') {
    const e = sim.info().engine || {}
    return `simulator ${e.name}@${e.version} (${e.flavor})`
  }
  if (server && server.cachedNotice) return `no device (${server.cachedNotice})`
  const r = o.host ? { host: o.host, source: 'flag' } : resolveDevice({})
  return r.host
    ? `device ${r.host}${r.source !== 'flag' ? ` (${r.source})` : ''}`
    : 'no device — discover one in the Devices tab'
}

const INSTRUMENT_HELP = `
brighttest instrument — build an instrumented (debug-only) package of your app

  Builds the app through brighterscript with the brighttest instrument plugin into a package you can sideload for
  debugging. Your source tree is never modified: everything is written to a staged copy. NEVER ship this package:
  it carries the instrumentation runtime and a per-build token (the release gate \`instrument verify\` finds it).

Usage:
  brighttest instrument build [--out <zip>] [--strict | --no-strict] [--from <dir|zip>] [--fail-on-bsc-errors] [--net] [--sideload [--reuse]] [--verbose] [--config <path>]
  brighttest instrument verify <zip|dir>                      Release gate: exit 3 if instrumentation markers are found, 0 if clean
  brighttest instrument census [--json] [--out <dir>] [--config <path>]
                                                              Static census of the app in the current directory (no device)

Options:
  -o, --out <zip>    Where the package goes (default: <stagingDir>/instrument/app.bt-instrumented.zip). It is written
                     only after every check passed; a failed build leaves nothing new at --out and keeps an older file.
  --from <dir|zip>   Instrument an already-built package instead of the source tree (for apps with their own build step:
                     run it first). A directory needs manifest plus source/ or components/ at its top; a zip is unpacked
                     to a temp dir (no .. or absolute paths, size caps). The input is never written to.
  --net              Bake the hub token from BRIGHTTEST_HUB_TOKEN (32 hex) so the e2e run's hub accepts this build;
                     fails (exit 1) when it is unset or malformed. The run reads the same variable.
  --strict           Fail (exit 4) when something could not be instrumented, even though the build is valid.
  --no-strict        Turn strict off (overrides brighttest.json). Default: "instrument": { "strict": false }.
  --fail-on-bsc-errors  Fail on every brighterscript error. By default only plugin errors (BT9xxx), BT9003 and parse errors
                     in files the plugin may rewrite fail the build; other bsc validation errors (1104, 1140, 1067, ...) are
                     compiler checks, not Roku runtime errors, so they print as warnings with a per-code histogram and a
                     ready-to-paste \`"diagnosticFilters": [...]\` line. \`diagnosticFilters\` (brighttest.json, array of
                     bsc codes) silences those codes and also applies to the headless lanes.
  --verbose          List every informational entry and every bsc warning of the report.
  --sideload         After a successful build, install the package on the device under the device lease
                     (needs --host; the dev password comes from ROKU_PASSWORD). Retries once after Delete.
  --reuse            With --sideload: skip the rebuild and install the newest stored build when the source fingerprint,
                     flags and hub token are unchanged; rebuild only after your own code changes. Not with --from.
  --host <ip>        Device for --sideload (or ROKU_HOST in the shell or project .env; never guessed from the cache).
  --wait/--max/--expect <dur>, --as <name>, --purpose <text>   Device lease options (see: device --help).
  -c, --config <p>   Path to brighttest.json (default: ./brighttest.json).
  -h, --help         Show this help.

Package contents: everything under rootDir the Roku packager would ship (images, fonts, root files), minus dotfiles,
node_modules, tests and tool config; set "instrument": { "files": [globs] } to choose another set (sourceGlobs only
selects the headless lanes' compile set). After a build, files under rootDir that are not in the package and pkg:/ paths
in the code that point at missing files are listed as warnings. "instrument.exclude" files are not rewritten but are
still packaged (and still compiled by bsc).

Plugin order: the instrument plugin runs after the Rooibos coverage plugin; this command builds the app only (no Rooibos).
One build = one fresh Program and plugin (no watch support).

Exit codes: 0 ok, 1 build failure (bsc or plugin error, BT9003 staged-output-invalid), 2 usage,
4 strict-mode failure (a could-not-instrument entry with strict on). Exit 3 belongs to \`instrument verify\`.
With --sideload: 1 also covers auth, TCP-80 and installer failures; 75/77/78 are device-lease codes.

stderr on failure: one line per blocking item (with --fail-on-bsc-errors, every bsc error), \`BT9003 staged-output-invalid <file>:<line> (...)\` or
\`strict: <kind> <file>:<line> <reason>\`, then \`instrument build failed: N error(s), no package written\`.
`

// `brighttest e2e [run|inspect] <flow…> [options]` — the on-device UI test lane.
const E2E_ACTIONS = ['run', 'inspect', 'record', 'stamp', 'lint']
const SCREENSHOT_MODES = ['all', 'failure', 'off']
const E2E_SPEC = {
  host: { flags: ['--host'], type: 'string' },
  ecpPort: { flags: ['--ecp-port'], type: 'string' },
  password: { flags: ['--password', '--pass'], type: 'string' },
  app: { flags: ['--app'], type: 'string' },
  timeout: { flags: ['--timeout'], type: 'string' },
  screenshots: { flags: ['--screenshots'], type: 'string' },
  resetDevice: { flags: ['--reset-device'], type: 'boolean' },
  noEnterAtPrompt: { flags: ['--no-enter-at-prompt'], type: 'boolean' },
  screenshotsMode: { flags: ['--screenshots-mode'], type: 'string' },
  out: { flags: ['--out', '-o'], type: 'string' },
  contentIds: { flags: ['--content-id'], type: 'string' },
  mediaType: { flags: ['--media-type'], type: 'string' },
  video: { flags: ['--video'], type: 'string', optionalValue: true },
  selId: { flags: ['--id'], type: 'string' },
  selSubtype: { flags: ['--subtype'], type: 'string' },
  selTextContains: { flags: ['--text-contains', '--textContains'], type: 'string' },
  selText: { flags: ['--text'], type: 'string' },
  selUri: { flags: ['--uri'], type: 'string' },
  selIndex: { flags: ['--index'], type: 'string' },
  selFocused: { flags: ['--focused'], type: 'boolean' },
  assert: { flags: ['--assert'], type: 'string' },
  field: { flags: ['--field'], type: 'string' },
  wait: { flags: ['--wait'], type: 'string' },
  max: { flags: ['--max'], type: 'string' },
  expect: { flags: ['--expect'], type: 'string' },
  as: { flags: ['--as'], type: 'string' },
  purpose: { flags: ['--purpose'], type: 'string' },
  noLease: { flags: ['--no-lease'], type: 'boolean' },
  noHygiene: { flags: ['--no-hygiene'], type: 'boolean' },
  failOnSkip: { flags: ['--fail-on-skip'], type: 'boolean' },
  saveLearned: { flags: ['--save-learned'], type: 'boolean' },
  junit: { flags: ['--junit'], type: 'string' },
  help: { flags: ['--help', '-h'], type: 'boolean' },
}
// An unknown `--flag value` consumes the value unless it looks like a flow (a *.yaml/*.yml file or a directory).
const looksLikeFlow = (n) =>
  /\.ya?ml$/i.test(n) || (require('fs').existsSync(n) && require('fs').statSync(n).isDirectory())
function parseE2eArgs(rest) {
  const opts = {
    e2eAction: 'run',
    flows: [],
    host: null,
    password: null,
    ecpPort: null,
    app: null,
    timeout: undefined,
    screenshots: null,
    screenshotsMode: 'all',
    out: null,
    contentIds: null,
    mediaType: null,
    video: null,
    help: false,
    sel: {},
    assert: null,
    field: null,
  }
  const splitList = (v) =>
    String(v)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  let args = rest
  if (rest.length && E2E_ACTIONS.includes(rest[0])) {
    opts.e2eAction = rest[0]
    args = rest.slice(1)
  }
  const r = parseFlags(E2E_SPEC, args, { onUnknown: 'warn', skipValue: (n) => !looksLikeFlow(n) })
  const {
    timeout,
    contentIds,
    video,
    selId,
    selSubtype,
    selTextContains,
    selText,
    selUri,
    selIndex,
    selFocused,
    ...v
  } = r.values
  Object.assign(opts, v)
  if (timeout !== undefined) opts.timeout = parseInt(timeout, 10) || undefined
  if (contentIds !== undefined) opts.contentIds = splitList(contentIds)
  if (video !== undefined) opts.video = video === true ? 'mp4' : video
  if (selId !== undefined) opts.sel.id = selId
  if (selSubtype !== undefined) opts.sel.subtype = selSubtype
  if (selTextContains !== undefined) opts.sel.textContains = selTextContains
  if (selText !== undefined) opts.sel.text = selText
  if (selUri !== undefined) opts.sel.uri = selUri
  if (selIndex !== undefined) opts.sel.index = parseInt(selIndex, 10)
  if (selFocused) opts.sel.focused = true
  opts.flows.push(...r.positionals)
  // Explicit mode: an unknown option warns and is ignored (existing behavior); a flag missing its value is an error.
  for (const u of r.unknown) {
    if (u.endsWith(' (needs a value)'))
      (opts.parseErrors = opts.parseErrors || []).push(u.replace(' (needs a value)', ' needs a value'))
    else console.error(`[brighttest e2e] unknown option ${u.split('=')[0]} for e2e ${opts.e2eAction}; ignored`)
  }
  if (r.errors.length) opts.parseErrors = [...(opts.parseErrors || []), ...r.errors]
  return opts
}

// `brighttest e2e screens <action>` — screen maps (offline library tools). Actions are a table so more can be added.
const SCREENS_SPEC = {
  json: { flags: ['--json'], type: 'boolean' },
  name: { flags: ['--name'], type: 'string' },
  host: { flags: ['--host'], type: 'string' },
  app: { flags: ['--app'], type: 'string' },
  out: { flags: ['--out'], type: 'string' },
  update: { flags: ['--update'], type: 'string' },
  keys: { flags: ['--keys'], type: 'string' },
  via: { flags: ['--via'], type: 'string' },
  maxPresses: { flags: ['--max-presses'], type: 'int' },
  innerCap: { flags: ['--inner-cap'], type: 'int' },
  dryRun: { flags: ['--dry-run'], type: 'boolean' },
  yes: { flags: ['--yes'], type: 'boolean' },
  force: { flags: ['--force'], type: 'boolean' },
  as: { flags: ['--as'], type: 'string' },
  purpose: { flags: ['--purpose'], type: 'string' },
  wait: { flags: ['--wait'], type: 'string' },
  help: { flags: ['--help', '-h'], type: 'boolean' },
}
const SCREENS_HELP = `
brighttest e2e screens — screen maps for the focus navigator (one *.screen.json file per screen)

Usage:
  brighttest e2e screens check [<file|dir>…] [--json] [--host <ip>]
  brighttest e2e screens learn [--name <name>] [--host <ip>] [--app <id>] [--out <file>] [--dry-run] [--yes]
                               [--max-presses 150] [--keys Up,Down,Left,Right] [--inner-cap 12]
                               [--via <flow>] [--update <file>] [--force] [--as <agent>] [--purpose <text>] [--wait <dur>]

  check   Load and validate every screen map offline (no device, no lease, no network). Default path:
          flows/screens/ in the current directory (the e2e.screens setting is not read by the offline check).
          Each finding prints with its JSON pointer.
          With --host: the maps are the ones named, else the e2e.screens setting, else flows/screens/. Also one read-only tree read under the device lease (no key presses, no Home presses) that
          reports which map recognises the screen now and which of its refs do not resolve. Recognition there is
          by name only: a map is recognised when its name is the id of the outermost visible node above the focused
          one. The full match rules are not applied yet.
  learn   Capture a draft map of the screen the device is showing, using arrow keys only (never Select, Back or
          Home). Takes the device lease and sends no Home presses, so put the device on the screen first. The lease
          is released while the question waits and taken again before the first press (the app, dialog and focus
          are checked again then). With --via the question comes first, and the lease is taken once, with Home
          hygiene, and held from the flow to the draft.
          It refuses (exit 2) when the app (or --app) is not in front, a system dialog is in front, or nothing is
          focused. It prints the plan (screen label, focused node, candidates, match rule, keys, budget), then
          asks "Press arrow keys on this screen (up to <budget>)? [y/N]" on a terminal. Without a terminal it
          needs --yes. Ctrl-C stops, puts the device back and writes the partial draft. The draft has
          complete: true only when the run exhausted, had no error, left no focusable node unreached and tried
          all four arrows; otherwise complete: false. At the end it walks focus back to the node it started on
          (within the press budget) and prints returned to start: yes|no|skipped; that never changes the exit code.

Options:
  --json             (check) Print one JSON object: { ok, maps, errors, warnings } per finding, or with --host
                     { ok, host, screen, recognisedBy, map, unresolvedRefs, errors }
  --host <ip>        Device (else ROKU_HOST, or the one cached device)
  --name <name>      (learn) Screen name: lowercase letters, digits, dashes. Optional: defaults to the id of the
                     screen's outermost visible node, which is the name "check --host" matches
  --app <id>         (learn) App that must be in front (default: dev)
  --out <file>       (learn) Where to write. Default: <first e2e.screens folder>/<name>.screen.json (name as above), else
                     flows/screens/<name>.screen.json. Never overwrites without --force
  --dry-run          (learn) Stop after the plan: one tree read, no key presses; also prints the edges predicted
                     from geometry
  --yes              (learn) Do not ask for confirmation (required without a terminal)
  --max-presses <n>  (learn) Press budget, 1 to 1000 (default 150)
  --keys <list>      (learn) Arrow keys to try, comma separated (default Up,Down,Left,Right); other keys are a usage error
  --via <flow>       (learn) Run this flow first, under the same lease, to reach the screen (Home first, as e2e run).
                     One question covers the flow and the arrow keys. The flow's keys are its own; the capture
                     still presses arrow keys only. Net and state steps are refused; with --dry-run the flow runs
                     and the plan is printed, no exploration key is pressed
  --inner-cap <n>    (learn) Most presses to spend draining one inner list axis (default 12)
  --update <file>    (learn) Explore again and print the diff against that map. Writes only with --force.
                     Without --name, the name in the file is used.
                     The diff lists edges the file has and this run did not observe as "not observed": the
                     merge keeps them (an edge whose key this run saw wrap is "dropped"). Kept as they are: complete, provenance, match and nodes.
                     An unchanged edge keeps its ref and note; a changed edge and a composite this run saw replace the file's entry
                     (a changed edge loses its ref and note)
  --force            (learn) Overwrite the output file, or write the --update merge. Also overrides the refusal
                     when another map in the library already has the name (it then warns)
  --as <agent>, --purpose <text>, --wait <dur>   Device lease options (see: device --help)

A folder literally named screens must be given as ./screens (a bare "e2e screens" is this command).

Exit codes: 0 ok (a draft written after a complete run, or one that ended on the press budget, the wall clock or
              unreachable nodes, also exits 0)
            2 usage error, a path that does not exist, or a refusal (app not in front, dialog, nothing focused,
              no terminal and no --yes, output exists without --force, not confirmed; with --via also a flow that
              is missing, invalid or uses net or state steps, and a requires: the device does not meet)
            3 a map is invalid, unreadable, or a directory holds no maps; or the draft/merge failed validation
            75 the device is busy (lease wait ended)
            130 stopped with Ctrl-C (the partial draft is written first; during a --via flow nothing is written)
            1 unexpected error, or a run that stopped abnormally (it left the screen and could not return, the app
              left, a dialog or a crash appeared, focus was lost, or a device error); the draft is still written
              and the stop reason printed; a --via flow step that failed (no draft)
`
const SCREENS_ACTIONS = {
  check(args, o) {
    if (o.host !== undefined)
      return require('../lib/e2e/screens-cli').checkHost(args, o, { cfg: loadConfigOrExit(process.cwd(), null) })
    const r = require('../lib/e2e/screen-maps').checkPaths(args)
    if (r.missing.length) {
      for (const m of r.missing) console.error(`[brighttest e2e screens] no such file or directory: ${m}`)
      return 2
    }
    const ok = r.errors.length === 0
    if (o.json) {
      console.log(JSON.stringify({ ok, maps: r.maps, errors: r.errors, warnings: r.warnings }, null, 2))
      return ok ? 0 : 3
    }
    const line = (f) => `${f.file}#${f.pointer}: ${f.severity} ${f.rule}: ${f.message}`
    for (const f of r.errors) console.log(line(f))
    for (const f of r.warnings) console.log(line(f))
    const n = (c, w) => `${c} ${w}${c === 1 ? '' : 's'}`
    console.log(
      `${ok ? 'ok' : 'invalid'}: ${n(r.maps, 'valid map')}, ${n(r.errors.length, 'error')}, ${n(r.warnings.length, 'warning')}`,
    )
    return ok ? 0 : 3
  },
  learn(args, o) {
    return require('../lib/e2e/screens-cli').learn(args, o, { cfg: loadConfigOrExit(process.cwd(), null) })
  },
}
const SCREENS_ACTION_FLAGS = {
  check: ['json', 'host'],
  learn: [
    'name',
    'host',
    'app',
    'out',
    'update',
    'keys',
    'via',
    'maxPresses',
    'innerCap',
    'dryRun',
    'yes',
    'force',
    'as',
    'purpose',
    'wait',
  ],
}
function runScreens(rest) {
  const r = parseFlags(SCREENS_SPEC, rest)
  if (r.values.help) {
    console.log(SCREENS_HELP)
    return 0
  }
  const [action, ...args] = r.positionals
  const errors = [...r.errors]
  if (!action) errors.push(`needs an action: ${Object.keys(SCREENS_ACTIONS).join(', ')}`)
  else if (!Object.hasOwn(SCREENS_ACTIONS, action)) errors.push(`unknown action "${action}"`)
  if (!errors.length && Object.hasOwn(SCREENS_ACTION_FLAGS, action))
    for (const key of Object.keys(r.values))
      if (!SCREENS_ACTION_FLAGS[action].includes(key))
        errors.push(`${SCREENS_SPEC[key].flags[0]} is not an option of "${action}"`)
  if (errors.length) return usageErrors('e2e screens', errors)
  return SCREENS_ACTIONS[action](args, r.values)
}

const E2E_HELP = `
brighttest e2e — deterministic on-device UI tests (author-first, no AI in the loop)

  Drives a real Roku over ECP (launch, D-pad keypresses, text) and asserts on the live SceneGraph tree
  read via query/sgnodes. Flows are YAML files; selectors use a node's built-in id (dumped as name=),
  or text/subtype. The device must be in developer mode with ECP Network access = Permissive.

Usage:
  brighttest e2e run <flow…>        Run one or more *.e2e.yaml files (or a directory of them)
  brighttest e2e inspect            Dump a summary of the live tree (find ids/text/subtypes)
  brighttest e2e inspect --id <x>   Detail one node: every field + ready-to-paste assertions
  brighttest e2e record [-o <file>] Interactively drive the device and scaffold a flow file
  brighttest e2e lint <flow…>       Warn about selectors that cannot match (e.g. subtype: Group)
  brighttest e2e stamp <src> -o <d> Copy a project, injecting ids onto un-annotated nodes (E2E build)
  brighttest e2e screens check      Validate the screen maps offline (see: e2e screens --help)
  brighttest e2e screens learn      Capture a draft screen map from the device with arrow keys (see: e2e screens --help)

Node detail (inspect with a selector — targets a node you see on screen):
  --id <x> / --subtype <s> / --text <t> / --text-contains <t> / --uri <u> / --focused / --index <n>
                         Any combination narrows the match (AND). Prints all of the node's fields plus
                         suggested assertions built from its actual state.
  --assert <kind>        With --out, which assertion to append: visible (default) | text | focused | gone | field
  --field <name>         With --assert field, the field to capture (its current value becomes equals:)
  -o, --out <file>       Append the assertion to this flow file (created if missing)

Options:
  --host <ip[:pw][,…]>   Roku device IP(s) (or ROKU_HOST in the shell or project .env, or the one cached device). Multiple → flows shard across devices in parallel.
                         Give a per-device password inline as ip:pw (else --password/ROKU_PASSWORD applies)
  --ecp-port <n>         ECP port on the device (or ROKU_ECP_PORT; default 8060) — for stubs/fakes; --host keeps ip[:pw]
  --password <pw>        Roku dev password (or ROKU_PASSWORD) — enables screenshots; shared by hosts w/o ip:pw
  --app <id>            Channel to launch (default: dev; also the flow's appId)
  --content-id <a,b,…>   Deep-link matrix: run each flow once per contentId
  --media-type <t>       Media type paired with --content-id (e.g. movie, series)
  --timeout <sec>        Per-assertion wait timeout (default 10)
  --screenshots <dir>    Where to write screenshots (default: <stagingDir>/e2e/screenshots)
  --reset-device         Before the run, per host: installer Delete, Home, then check the app launches off Home;
                         a host that never leaves Home twice in a row is dropped and the flows run on the rest
  --screenshots-mode <m> all (per-step, default) | failure (only on fail) | off
  --video [mp4|gif]      Assemble the per-step screenshots into a session video (needs ffmpeg on PATH)
  -o, --out <file>       (record) Write the scaffolded flow here (default: stdout)
  --no-enter-at-prompt   (record) Enter at the text / screenshot-name prompt only ends the answer; no Select is sent to the device
  --wait <dur>           Device lease: how long to queue per device (default 30m; 0 = fail if busy → exit 75)
  --as <agent>           Device lease: holder label (or BRIGHTTEST_AGENT)
  --purpose <text>       Device lease: what this run is for (shown in \`brighttest device status\`)
  --no-hygiene           (run) Skip the Home ×2 press after taking the lease
  --fail-on-skip         (run) Exit 1 if any flow or step was skipped by requires: (default: skips do not fail the run)
  --save-learned         (run) Write draft screen maps from the focus moves of the run, one file per screen in the
                         first e2e.screens folder. Drafts only (never marked complete, review before use); a map
                         that already exists is never overwritten. Off by default
  --junit <file>         (run) Write JUnit XML: one testsuite per flow file, one testcase per run; failures carry the
                         step and typed error code, skips carry the reason. Exit codes are unchanged
  --no-lease             Run without the device lease (warns and is audited; not for agents)
  -h, --help             Show this help
`

// `brighttest device <action> [options] [-- <cmd…>]` — the cross-process device lease.
const DEVICE_ACTIONS = ['status', 'with', 'unlock', 'log', 'lock', 'renew', 'hook', 'reset', 'watch', 'ask-release']
const DEVICE_SPEC = {
  host: { flags: ['--host'], type: 'string' },
  password: { flags: ['--password', '--pass'], type: 'string' },
  ecpPort: { flags: ['--ecp-port'], type: 'string' },
  as: { flags: ['--as'], type: 'string' },
  purpose: { flags: ['--purpose'], type: 'string' },
  wait: { flags: ['--wait'], type: 'string' },
  max: { flags: ['--max'], type: 'string' },
  expect: { flags: ['--expect'], type: 'string' },
  idle: { flags: ['--idle'], type: 'string' },
  keepalive: { flags: ['--keepalive'], type: 'string', optionalValue: /^\d+$/ },
  tail: { flags: ['--tail'], type: 'string' },
  reason: { flags: ['--reason'], type: 'string' },
  lease: { flags: ['--lease'], type: 'string' },
  noHygiene: { flags: ['--no-hygiene'], type: 'boolean' },
  interval: { flags: ['--interval'], type: 'string', optionalValue: true },
  for: { flags: ['--for'], type: 'string' },
  once: { flags: ['--once'], type: 'boolean' },
  plain: { flags: ['--plain'], type: 'boolean' },
  all: { flags: ['--all'], type: 'boolean' },
  noProbe: { flags: ['--no-probe'], type: 'boolean' },
  json: { flags: ['--json'], type: 'boolean' },
  force: { flags: ['--force', '-f'], type: 'boolean' },
  kill: { flags: ['--kill'], type: 'boolean' },
  help: { flags: ['--help', '-h'], type: 'boolean' },
}
function parseDeviceArgs(rest) {
  const o = {
    deviceAction: null,
    host: null,
    password: null,
    ecpPort: null,
    as: null,
    purpose: null,
    wait: null,
    max: null,
    idle: null,
    expect: null,
    keepalive: null,
    noHygiene: false,
    json: false,
    tail: null,
    force: false,
    reason: null,
    kill: false,
    lease: null,
    cmd: [],
    help: false,
    unknown: [],
    once: false,
    plain: false,
    all: false,
    noProbe: false,
    interval: null,
    for: null,
    tailRaw: null,
  }
  // Everything after the first `--` is the wrapped command.
  const dd = rest.indexOf('--')
  const head = dd < 0 ? rest : rest.slice(0, dd)
  if (dd >= 0) o.cmd = rest.slice(dd + 1)
  const args = head.slice()
  if (args.length && DEVICE_ACTIONS.includes(args[0])) {
    o.deviceAction = args[0]
    args.shift()
  }
  // Device pool: `--device any`, `-d any` and `--device=any` (only the pool form exists).
  const rem = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--device=any') o.devicePool = true
    else if ((a === '--device' || a === '-d') && args[i + 1] === 'any') {
      o.devicePool = true
      i++
    } else rem.push(a)
  }
  const r = parseFlags(DEVICE_SPEC, rem, { onUnknown: 'collect' })
  const { tail, keepalive, interval, ...v } = r.values
  Object.assign(o, v)
  if (keepalive !== undefined) o.keepalive = keepalive === true ? '' : keepalive
  if (interval !== undefined) o.interval = interval === true ? '' : interval // no value after it: cmdWatch rejects it
  if (tail !== undefined) {
    o.tail = parseInt(tail, 10) || null
    o.tailRaw = tail
  }
  // device-command reports a bare trailing value flag in `unknown` as "needs a value"
  o.unknown = [...r.unknown.map((u) => u.replace(/ \(needs a value\)$/, '')), ...r.errors, ...r.positionals]
  return o
}

const DEVICE_HELP = `
brighttest device — share one Roku safely between processes, worktrees and agents (device lease)

  Every brighttest device lane (--device, --cross-check, e2e, studio) takes the lease itself. Use
  \`device with\` to wrap anything else that touches the device (curl, npx rooibos, scripts).

Usage:
  brighttest device status [--host <h>] [--json]           Who holds each device, since when, who waits
  brighttest device watch [--host <h>] [--once|--json|--plain] [--interval 2s] [--for <dur>] [--tail <n>] [--all] [--no-probe]
                                                           Live board of devices, queues and recent runs (read-only)
  brighttest device with [options] -- <cmd…>               Hold the lease while <cmd> runs (FIFO queue)
  brighttest device with --device any -- <cmd…>            Same, on the first free device of deviceLease.pool (--host wins)
  brighttest device lock [--host <h>] [options] [--json]  Take a session lease for multi-step debugging; prints the token
  brighttest device renew [--lease <token>]                Push a session's idle expiry forward (every use of the token does too)
  brighttest device unlock [--lease <token>]               Release your session (token from --lease or BRIGHTTEST_LEASE)
  brighttest device unlock --force --host <h> --reason "…" [--kill]   Human override (audited)
  brighttest device ask-release [--host <h>] [--as <agent>] Ask the holder to release (a Studio that is idle yields; nothing is forced)
  brighttest device reset [--host <ip[:pw]>] [options]     Installer Delete, Home, wait for a Home screen (under the lease)
  brighttest device hook                                   Claude Code PreToolUse Bash guard (hook JSON on stdin)
  brighttest device log [--host <h>] [--tail <n>] [--json] The lease audit log (events.log)

Options (with):
  --host <ip[:pw]>     Device (or ROKU_HOST / cached device). The child gets ROKU_HOST, ROKU_PASSWORD and
                       BRIGHTTEST_LEASE, so nested brighttest commands re-use the lease.
  --as <agent>         Holder label (or BRIGHTTEST_AGENT), e.g. dev#2, device-qa#1, ci:run-123
  --purpose <text>     What you are doing (or BRIGHTTEST_PURPOSE); default: the command
  --wait <dur>         How long to queue (or BRIGHTTEST_LEASE_WAIT; default 30m). 0 = fail if busy
  --max <dur>          Hard cap on the hold (default 60m); the command is stopped at the cap (exit 77)
  --expect <dur>       Expected hold time, shown to waiters as an ETA
  --lease <token>      (with) Run under that session lease instead of queueing (same as BRIGHTTEST_LEASE=<token>)
  --idle <dur>         (lock) Session idle TTL, renewed by every use (default 10m)
  --max <dur>          (lock) Session hard cap (default 45m)
  --no-hygiene         Skip the Home ×2 reset after acquiring
  --keepalive[=sec]    (with) Send an ECP Fwd keypress every <sec> (default 240, min 60, 0 = off) while <cmd> runs
  --ecp-port <n>       ECP port (or ROKU_ECP_PORT) — local fakes only; part of the lease key when not 8060
Durations: 90s, 10m, 1h or milliseconds.

Exit codes: the command's own code · 75 busy / wait timed out · 77 lease lost, expired or not held ·
78 lease dir unusable (BRIGHTTEST_LEASE_DIR, default ~/.brighttest/leases) · 2 usage.
`

// `brighttest studio` — visual studio (web app) for authoring & debugging e2e flows on a device.
const STUDIO_SPEC = {
  host: { flags: ['--host'], type: 'string', optionalValue: true }, // bare --host opens the device picker
  password: { flags: ['--password', '--pass'], type: 'string' },
  port: { flags: ['--port'], type: 'string' },
  app: { flags: ['--app'], type: 'string' },
  flowsDir: { flags: ['--flows-dir'], type: 'string' },
  as: { flags: ['--as'], type: 'string' },
  simulator: { flags: ['--simulator'], type: 'boolean' },
  feed: { flags: ['--feed'], type: 'string' },
  feedList: { flags: ['--feed-list'], type: 'boolean' },
  open: { flags: ['--open', '-o'], type: 'boolean' },
  help: { flags: ['--help', '-h'], type: 'boolean' },
}
function parseStudioArgs(rest) {
  const o = {
    host: null,
    pickHost: false,
    password: null,
    port: null,
    app: 'dev',
    flowsDir: null,
    open: false,
    simulator: false,
    as: null,
    feed: null,
    feedList: false,
    help: false,
    errors: [],
  }
  const bad = rest.find((a) => a.startsWith('--simulator='))
  if (bad) o.badSimulator = bad
  const r = parseFlags(
    STUDIO_SPEC,
    rest.filter((a) => a !== bad),
  )
  const { host, port, ...v } = r.values
  Object.assign(o, v)
  if (host === true || host === '') o.pickHost = true
  else if (host !== undefined) o.host = host
  if (port !== undefined) o.port = parseInt(port, 10) || null
  o.errors = r.errors
  return o
}

const STUDIO_HELP = `
brighttest studio — visual studio for authoring & debugging e2e flows on a device

  Opens a local web app that mirrors a running Roku: inspect the live SceneGraph, drive the remote,
  author flows with autocomplete, run them with a step-by-step time-travel trace, and record sessions.
  Requires a Roku in developer mode with ECP Network access = Permissive.

Usage:
  brighttest studio --host <ip> [--port 8700] [--app dev] [--as <agent>] [--flows-dir flows] [--open]
  brighttest studio --host                (no value: pick from cached + discovered devices)
  brighttest studio --simulator [--port 8700] [--flows-dir flows] [--open]
  brighttest studio --feed-list           (print the local capture devices and exit)

Options:
  --host <ip>        Roku device IP (or ROKU_HOST). Without one: the only cached device; several cached
                     or none start Studio with no device, pick one in the Devices tab.
                     --host with no value lists cached devices plus Rokus found on the network (about 3 s)
                     and asks which to use; the last choice starts Studio without a device. Without a
                     terminal it starts without a device. Cannot be combined with --simulator.
  --password <pw>    Roku dev password — discouraged (it shows in the process list); set ROKU_PASSWORD instead. Enables screenshots
  --port <n>         Local port for the studio (default 8700; if busy, the first free of 8701-8709)
  --app <id>         Channel to launch / drive (default: dev)
  --as <agent>       Device lease: holder label for this Studio (or BRIGHTTEST_AGENT), e.g. dev#2, qa:run-123
  --flows-dir <dir>  Where flows are read and written (default: ./flows)
  --simulator        Run against the local brs-node simulator instead of a device (state-only). Uses the auto
                     engine (the patched engine when installed, else the stock brs-node that ships with brighttest)
                     unless engines.brsNode or BRIGHTTEST_ENGINES picks another one.
                     Takes no value; cannot be combined with --host or a device pool.
  --feed <device>    Capture device for the live feed in this Studio run: its name as --feed-list prints it (any
                     case), or index:<n> (the device found there is remembered and looked up again at each start).
                     Overrides studio.feed.device in brighttest.json; no fallback to another device.
  --feed-list        Print the capture devices Studio can see (labels only, one per line) and exit.
                     Needs no --host and does not touch a Roku. Uses ffmpeg on macOS and Windows
                     (without it the list is empty and a note goes to stderr).
  -o, --open         Open the studio in your browser
  -h, --help         Show this help

Device lease:
  Studio holds the device lease only while you use it. It yields to a waiting session after 60 seconds
  idle and releases after 5 minutes idle; the lease record marks it interactive so waiters see that. A 423 response means another agent holds the device; use
  "Take over" in the Studio to override it explicitly.

Source checkouts:
  npm run studio:build   builds the Studio web bundle (not needed for the published package)
`

// `brighttest init [--force]`
const INIT_SPEC = {
  force: { flags: ['--force', '-f'], type: 'boolean' },
  brownfield: { flags: ['--brownfield'], type: 'boolean' },
  greenfield: { flags: ['--greenfield'], type: 'boolean' },
  dryRun: { flags: ['--dry-run'], type: 'boolean' },
  help: { flags: ['--help', '-h'], type: 'boolean' },
}
const INIT_DEFAULTS = { force: false, brownfield: false, greenfield: false, dryRun: false, help: false }
const initFlags = (rest) => parseWith(INIT_SPEC, INIT_DEFAULTS, rest, true)
function parseInitArgs(rest) {
  return initFlags(rest).o
}

const INIT_HELP = `
brighttest init — scaffold a project for testing

  Creates brighttest.json, a first spec at source/tests/Example.spec.bs, git-ignore entries, and an npm
  test script. Existing files are kept unless --force is given.

Usage:
  brighttest init [--force]
  brighttest init --brownfield [--force] [--dry-run]
  brighttest init --greenfield [--force]

  --brownfield   For an existing app you will not edit: runs the instrument census, writes the "instrument" block
                 into brighttest.json (state.registrySections proposed from the registry sections the census finds),
                 adds .brighttest/, *.bt-instrumented.zip and brighttest.json.bak to .gitignore, and does not add an example spec or an
                 npm test script. An existing brighttest.json is merged, not overwritten: valid keys are kept, missing ones
                 added, wrong-typed ones fixed (each change is listed; a .bak is kept when it writes); a valid file is
                 left untouched. --force replaces the instrument block. --dry-run prints the plan and writes nothing.
  --greenfield   For an app built with brighttest in mind: also copies BTStore.brs and BTHttp.brs (version-headed) into
                 source/brighttest/ and adds BT_AGENT=false to bs_const in the manifest (existing consts kept). Scene/Task components include them with
                 <script type="text/brightscript" uri="pkg:/source/brighttest/BTStore.brs" />. With --greenfield, --force
                 refreshes only the two templates. Cannot be combined with --brownfield.
`

const SKILLS_HELP = `
brighttest skills — install AI-agent skills for working with brighttest

  Ships skills (authoring rules, setup, debugging, flows, state, MCP, Studio)
  that teach AI coding agents how to use this project.

Usage:
  brighttest skills install   [--agent <a>] [--skill <name>] [--force]   Install into detected agents
  brighttest skills update    [--ref <branch|tag>] [--agent <a>] ...      Pull the latest skills from the repo
  brighttest skills export    [--out <dir>] [--force]                     Dump the raw skill folders
  brighttest skills list                                                  List available skills + detected agents
  brighttest skills uninstall [--agent <a>] [--skill <name>] [--force]    Remove installed skills (and the hook/MCP entries it merged)
  brighttest skills --check                                               CI: exit 1 if skills/manifest.json drifted

Options:
  --agent <a>       Target agent(s): claude, cursor, agents, copilot, windsurf, cline, zed, agentskills,
                    opencode, hermes, or all. Omit to auto-detect from the project.
  --skill <name>    Limit to one skill (default: all). e.g. writing-rooibos-tests
  --ref <ref>       (update) Git branch/tag to fetch from (default: main)
  --skills-dir <d>  (agentskills target) Skill folder root (default: .agents/skills)
  -o, --out <dir>   (export) Destination (default: ./brighttest-skills)
  --no-safety       (install, update) Skip the always-on safety block (default: written for every target)
  --no-agents       (install, update, uninstall) Skip subagent definitions (default: .claude/agents/<name>.md for claude; .github/agents/<name>.agent.md for definitions whose hosts include copilot)
  --with-hook       (install, claude target) Merge the device-lease guard hook into .claude/settings.json (never overwrites; invalid JSON is refused)
  --with-mcp        (install, claude target) Merge the brighttest MCP server into .mcp.json (never overwrites; invalid JSON is refused)
  --check           Compare skills/manifest.json with the skills/ tree (no writes); exit 1 on drift
  -f, --force       Overwrite files not created by brighttest
  -h, --help        Show this help

Skills (Agent Skills / agentskills.io format): adopting-brighttest, adopting-brighttest-brownfield, adopting-brighttest-greenfield, assessing-a-roku-app, debugging-failing-tests, instrumenting-a-roku-app, mapping-a-roku-app, mocking-network-and-store, reporting-a-brighttest-issue, setting-up-brighttest, testing-app-state, using-a-roku-device-safely,
  using-brighttest-mcp, using-brighttest-studio, wiring-brighttest-into-ci, writing-e2e-flows, writing-focus-route-maps, writing-rooibos-tests.

Auto-detection (no --agent) writes to whichever the project already uses: .claude/ or CLAUDE.md, .cursor/,
.windsurf/, .clinerules, .rules (Zed), .agents/ (agentskills), AGENTS.md/opencode, .github/ (Copilot).
Every target also gets the always-on safety rules (device lease, secrets, claims): one managed block named
brighttest (safety + skill index) in CLAUDE.md, AGENTS.md, .rules or .github/copilot-instructions.md, or a
brighttest-safety rule file for Cursor, Windsurf and Cline. Content outside the block is preserved; old
per-skill blocks and flattened Cursor files are migrated (a full install also migrates those of retired skills). uninstall removes the block and the index.
`

const HELP = `
brighttest — unified BrightScript test runner

  Write Rooibos specs once; run them headless (default) or on a Roku device with coverage.

Usage:
  brighttest [--junit <path>] [--config <path>]      Headless run (no device) — runs @SGNode suites too
  brighttest --no-sgnode                             Headless run, skipping @SGNode (faster SceneGraph-off path)
  brighttest --coverage [--lcov <path>] [--junit <p>] Headless run WITH coverage + LCOV (no device)
  brighttest --device --host <ip> --password <pw>    On-device run with code coverage
  brighttest --device --host <ip> --password <pw> --lcov coverage/lcov.info   + write LCOV
  brighttest --cross-check --host <ip> --password <pw>   Diff headless vs device (fidelity check)
  brighttest init                                    Scaffold a project for testing (see: init --help)
  brighttest skills install                          Install AI-agent test-writing skills (see: skills --help)
  brighttest issue redact|check <file…>              Mask private data in a bug report and lint it before filing
  brighttest instrument build                        Build an instrumented debug package, never for release (see: instrument --help)
  brighttest builds list|show|add|install|…          The build history store; install --latest re-sideloads (see: builds --help)
  brighttest e2e run <flow…> --host <ip>             On-device UI e2e tests from YAML flows (see: e2e --help)
  brighttest studio --host <ip>                      Visual studio to author/debug flows on a device (see: studio --help)
  brighttest net convert <file.har> [-o <rules.json>]  Turn a recorded HAR into hand-editable net rules
  brighttest net capture [--duration <dur>] [--har <f>]  Watch an app's live traffic on a device, masked (see: net --help)
  brighttest net list <file> | net show <file> <row>  Read a capture file offline, masked; net list --studio reads a running Studio (see: net --help)
  brighttest assess [<dir>] [--json] [--out <dir>]   Read-only assessment of a Roku project (see: assess --help)
  brighttest features graph [<dir>] [--out <dir>]    Map an app's files, components and calls into a graph (see: features --help)
  brighttest features check [<tree.json>]            Validate a feature tree against its graph; exit 3 when invalid (see: features --help)
  brighttest features render [<tree.json>] [--auto]  Write a self-contained HTML report of a feature tree (see: features --help)
  brighttest doctor --host <ip> [--json]             Check a device's capabilities and print exact fixes
  brighttest state get [--layer <l>] [--path <p>]    Read the app's published state from a device, masked; --studio reads via a running Studio (see: state --help)
  brighttest state set --path <p> --value <json>     Change the running app's state (--dry-run to preview, --yes to confirm; see: state --help)
  brighttest state snapshot [--out <file.json>]      Copy the app's state layers, masked (see: state --help)
  brighttest setup [--host <ip>] [--write]           Save a Roku as the project's default device (ROKU_HOST in .env)
  brighttest mcp                                     Serve e2e primitives to an AI agent over MCP stdio (see: mcp --help)
  brighttest ts [--coverage] [-- <jest args>]        Run the project's own Jest (TypeScript tests): own summary, JUnit suite and coverage table (see: ts --help)
  brighttest devices                                 Discover Rokus on the network and cache one's credentials
  brighttest device status|with|unlock|log           Share a device safely: the device lease (see: device --help)

Options:
  -d, --device          Run on a Roku device (deploys + runs Rooibos, reports coverage)
      --device any      Run on the first free device of deviceLease.pool (FIFO across the pool; --host wins)
      --coverage        Headless coverage: runs the Rooibos runner on the brs-node simulator
                        (no device) and writes LCOV. Runs @SGNode node suites too.
      --no-sgnode       Skip @SGNode node suites and use the faster SceneGraph-off driver.
                        (Node suites otherwise run headless by default.)
      --ts-host         EXPERIMENTAL. Headless only: run the built RSG 2.0 TypeScript bundle (manifest ts_path) next to
                        the BrightScript app; its anchor components work in @SGNode suites (needs the scene lane;
                        see docs/guide/rsg-2-0.md). Off by default.
      --ts              Headless: after the BrightScript lane, run the project's own Jest and report both (two JUnit
                        suites, two coverage tables, no combined number; exit is the worse of the two). Not with
                        --device, --cross-check or --shards (use: brighttest ts)
      --ts-lcov <file>  With --ts --coverage: where to write the TypeScript LCOV (default coverage/ts/lcov.info)
      --leftovers <m>   Timers, Animations and Tasks a suite leaves running: warn (default; print a Leftovers report),
                        stop (also stop them after the suite) or off. Needs the patched engines
                        (config: leftovers; see docs/writing-tests/timers-and-leftovers.md)
      --shards <n|auto> Headless: run the spec files in n engine processes at once and merge JUnit and LCOV
                        (auto: by CPUs and memory; config: shards; needs spare CPUs and memory)
      --timeout <sec>   Watchdog timeout (headless 300s, device 900s by default)
      --idle-timeout <sec>  Device idle watchdog: abort after this many seconds without device output
                        (default 120; 0 disables; config: deviceIdleTimeout; also passed to the Rooibos CLI)
      Engines: env BRIGHTTEST_ENGINES=auto|patched|stock|<package> (or "engines" in brighttest.json)
                        picks the brs-node/rooibos build; env wins over config. Default auto = patched.
                        A package of the other kind picks the same flavor of this kind.
      --host <ip>       Roku device IP (device mode)
      --password <pw>   Roku developer password (device mode)
      --lcov [path]     Write an LCOV report from the device run (device mode;
                        default path: coverage/lcov.info)
      --junit <path>    Write a JUnit XML report (headless mode)
      --net-record [file]       Headless: pass requests through to instrument.net.upstreamHosts and record a HAR
                                (default .brighttest/net/<run>.har)
      --net-unmatched <policy>  Headless: fail (599, default with fixtures) or passthrough for requests no rule matches
      --instrument              Headless: build with the instrument plugin (state agent; net too when configured) and
                                the run's hub; same as "instrument": {"enabled": true} for one run
      --wait <dur>      Device lease: how long to queue for the device (default 30m; 0 = fail if busy)
      --as <agent>      Device lease: holder label (or BRIGHTTEST_AGENT)
      --purpose <text>  Device lease: what this run is for (shown in \`brighttest device status\`)
      --no-lease        Run without the device lease (warns and is audited; not for agents)
  -c, --config <path>   Path to brighttest.json (default: ./brighttest.json)
  -v, --version         Print the version and exit
  -h, --help            Show this help

Config (brighttest.json, all optional; testsFilePattern selects which spec files run on every lane
(headless, device, cross-check, e2e), as a glob relative to rootDir or an absolute path; a pattern that
matches no .bs/.brs file is an error, exit 2):
  { "rootDir": ".", "sourceGlobs": ["manifest","source/**/*","components/**/*"],
    "testsFilePattern": "**/*.spec.bs", "stagingDir": ".brighttest" }
`

// `brighttest ts`: parse, load the config and run the project's Jest.
async function runTs(rest) {
  const { o, errors, jestArgs } = tsFlags(rest)
  if (o.help) {
    console.log(TS_HELP)
    return 0
  }
  if (errors.length) return usageErrors('ts', errors)
  const cfg = loadConfigOrExit(process.cwd(), o.config)
  return await require('../lib/ts-lane').run(cfg, { ...o, jestArgs })
}

// Runs one CLI invocation and returns the exit code (a number). It never exits the process itself; an
// undefined return means a long-running command (studio) keeps the process alive and exits on its own.
async function run(argv) {
  try {
    if (argv[0] === 'ts') return await runTs(argv.slice(1)) // kept out of runCommand (its complexity is at the lint ceiling)
    return await runCommand(argv)
  } catch (e) {
    if (e instanceof CommandExit) return e.code
    // A bad config value found while building (for example a testsFilePattern that matches no file) is a
    // configuration error: one line, exit 2, no stack trace. Other error types still propagate.
    if (e instanceof ConfigError) {
      console.error(`brighttest: ${e.message}`)
      return 2
    }
    throw e
  }
}

async function runCommand(argv) {
  // `-v` / `--version` as the first token: print the version and exit (before subcommand dispatch).
  if (argv[0] === '--version' || argv[0] === '-v') {
    console.log(require('../package.json').version)
    return 0
  }

  // Positional subcommands (init, skills). The flag-only lanes below are untouched.
  if (argv[0] === 'init') {
    const { o: iOpts, errors } = initFlags(argv.slice(1))
    if (iOpts.help) {
      console.log(INIT_HELP)
      return 0
    }
    if (errors.length) return usageErrors('init', errors)
    if (iOpts.dryRun && !iOpts.brownfield) {
      process.stderr.write(
        '[brighttest init] --dry-run is only supported with --brownfield\nUsage: brighttest init --brownfield [--force] [--dry-run]\n',
      )
      return 2
    }
    const code = await require('../lib/init').run(null, iOpts)
    return code
  }
  if (argv[0] === 'skills') {
    const { o: sOpts, errors } = skillsFlags(argv.slice(1))
    if (sOpts.help) {
      console.log(SKILLS_HELP)
      return 0
    }
    if (errors.length) return usageErrors('skills', errors)
    const code = await require('../lib/skills').run(null, sOpts)
    return code
  }
  if (argv[0] === 'instrument') {
    const o = parseInstrumentArgs(argv.slice(1))
    if (o.help) {
      console.log(INSTRUMENT_HELP)
      return 0
    }
    if (!INSTRUMENT_ACTIONS.includes(o.instrumentAction)) {
      console.error(
        `[brighttest instrument] ${o.instrumentAction ? `unknown action "${o.instrumentAction}"` : 'missing action'}; available: ${INSTRUMENT_ACTIONS.join(', ')} (see: instrument --help)`,
      )
      return 2
    }
    if (o.unknown.length) {
      console.error(`[brighttest instrument] unknown option(s): ${o.unknown.join(' ')}`)
      return 2
    }
    if (o.instrumentAction === 'verify') {
      if (!o.target) {
        console.error('[brighttest instrument verify] needs a <zip|dir> to check')
        return 2
      }
      let r
      try {
        r = await require('../lib/instrument/verify').verify(o.target)
      } catch (e) {
        console.error(`[brighttest instrument verify] ${e.message}`)
        return 2
      }
      if (r.exitCode === 0) console.log(`instrument verify: clean (no instrumentation markers in ${o.target})`)
      else {
        console.error(
          `instrument verify: INSTRUMENTED: ${r.markers.length} marker(s) in ${o.target}; do not release this package`,
        )
        for (const m of r.markers) console.error(`  ${m.kind}: ${m.path}${m.detail ? ` (${m.detail})` : ''}`)
      }
      return r.exitCode
    }
    if (o.instrumentAction === 'census') {
      const censusMod = require('../lib/instrument/census')
      let c
      try {
        c = await censusMod.census(process.cwd(), { config: o.config })
      } catch (e) {
        console.error(`[brighttest instrument census] ${e.message}`)
        return 2
      }
      if (o.out) {
        const w = censusMod.write(c, require('path').resolve(o.out))
        console.error(`instrument census: wrote ${w.json} and ${w.md}`)
      }
      console.log(o.json ? JSON.stringify(c, null, 2) : censusMod.renderMarkdown(c))
      return 0
    }
    let target = null
    if (o.sideload) {
      // --host, else ROKU_HOST (shell or project .env), as `builds install` does; no cached-device guess.
      // The password comes from the host's :pw, ROKU_PASSWORD or the credential path.
      const inline = require('../lib/instrument/build').resolveSideloadHost(o.host, process.env, process.cwd())
      if (!inline) {
        console.error(
          '[brighttest instrument] --sideload needs a device: pass --host <ip> or set ROKU_HOST (in the shell or the project .env); no cached-device guess',
        )
        return 2
      }
      target = {
        host: inline.host,
        password: require('../lib/devices').resolveDevice({ host: inline.host, password: inline.password }).password,
      }
    }
    const cfg = loadConfigOrExit(process.cwd(), o.config)
    if (o.reuse && o.from) {
      console.error(
        '[brighttest instrument] --reuse cannot be combined with --from (no fingerprint of a prebuilt input); drop one of them',
      )
      return 2
    }
    if (o.reuse && !target) console.error('instrument build: --reuse only applies with --sideload; building as usual')
    if (o.reuse && target) {
      const rr = await require('../lib/instrument/build').tryReuse(
        cfg,
        { out: o.out, strict: o.strict, net: o.net, failOnBscErrors: o.failOnBsc },
        {
          ...target,
          wait: o.wait,
          max: o.max,
          expect: o.expect,
          as: o.as,
          purpose: o.purpose || 'instrument build --reuse',
        },
      )
      if (rr.reused) return rr.exitCode
    }
    const r = await require('../lib/instrument/build').build(cfg, {
      out: o.out,
      strict: o.strict,
      verbose: o.verbose,
      net: o.net,
      from: o.from,
      failOnBscErrors: o.failOnBsc,
    })
    if (r.exitCode !== 0 || !target) return r.exitCode
    const code = await require('../lib/instrument/sideload').sideload(cfg, {
      zip: r.out,
      pkg: r.pkg,
      ...target,
      record: r.record ? { store: r.record.store, id: r.record.id, via: 'build' } : null,
      wait: o.wait,
      max: o.max,
      expect: o.expect,
      as: o.as,
      purpose: o.purpose,
    })
    return code
  }
  if (argv[0] === 'builds') {
    return await require('../lib/builds/cli').run(argv.slice(1))
  }
  if (argv[0] === 'e2e' && argv[1] === 'screens') return runScreens(argv.slice(2))
  if (argv[0] === 'e2e') {
    const eOpts = parseE2eArgs(argv.slice(1))
    if (eOpts.help) {
      console.log(E2E_HELP)
      return 0
    }
    if (eOpts.parseErrors) return usageErrors('e2e', eOpts.parseErrors)
    if (!SCREENSHOT_MODES.includes(eOpts.screenshotsMode)) {
      console.error(`[brighttest e2e] --screenshots-mode must be one of: ${SCREENSHOT_MODES.join(', ')}`)
      return 2
    }
    if (eOpts.e2eAction === 'stamp') {
      const src = eOpts.flows[0]
      if (!src || !eOpts.out) {
        console.error('[brighttest e2e] stamp needs <srcDir> and --out <dir>')
        return 2
      }
      // stamp-ids exports a plugin factory with helpers attached (`module.exports.stampProject = ...`), which tsc does not model.
      const stampIds =
        /** @type {{ stampProject: (src: string, out: string, opts?: object) => { files: number, nodes: number } }} */ (
          /** @type {unknown} */ (require('../lib/e2e/stamp-ids'))
        )
      const { files, nodes } = stampIds.stampProject(src, eOpts.out, {})
      console.log(`brighttest e2e stamp: injected ${nodes} id(s) across ${files} component(s) → ${eOpts.out}`)
      return 0
    }
    if (eOpts.e2eAction === 'lint') {
      if (!eOpts.flows.length) {
        console.error('[brighttest e2e] lint needs <flow…>')
        return 2
      }
      return require('../lib/e2e/lint').lint(eOpts.flows, console.log, loadConfigOrExit(process.cwd(), null))
    }
    const cfg = loadConfigOrExit(process.cwd(), null)
    console.log('brighttest: e2e lane\n')
    const code = await require('../lib/e2e/run').run(cfg, eOpts)
    return code
  }
  if (argv[0] === 'studio') {
    const o = parseStudioArgs(argv.slice(1))
    if (o.help) {
      console.log(STUDIO_HELP)
      return 0
    }
    if (o.errors.length) return usageErrors('studio', o.errors)
    if (o.feedList) {
      const { devices, note } = await require('../lib/studio/feed-devices').listDevices()
      for (const d of devices) console.log(d.label)
      if (note) console.error(`[brighttest studio] ${note}`)
      return 0
    }
    if (o.feed !== null && !require('../lib/studio/feed-devices').validateSpec(o.feed).ok) {
      console.error(
        '[brighttest studio] --feed needs a capture device name (no quotes, colon or URL) or index:<n>; run --feed-list to see the names',
      )
      return 2
    }
    if (o.badSimulator) {
      console.error(`[brighttest studio] ${o.badSimulator}: --simulator is a flag and takes no value`)
      return 2
    }
    if (o.as !== null && !String(o.as || '').trim()) {
      console.error('[brighttest studio] --as needs an agent name, e.g. --as dev#2')
      return 2
    }
    if (o.simulator && o.password) console.error('[brighttest studio] warning: --password is ignored with --simulator')
    if (o.simulator && (o.host || o.pickHost)) {
      console.error('[brighttest studio] --simulator cannot be combined with --host')
      return 2
    }
    if (o.pickHost) {
      // bare --host: choose a device (or none) before starting; Ctrl-C exits 130
      const hp = require('../lib/studio/host-picker')
      const dv = require('../lib/devices')
      try {
        o.host = (
          await hp.pickHost({ cachedDevices: dv.cachedDevices, discover: dv.discover, ask: hp.readlineAsk })
        ).host
      } catch (e) {
        if (e && e.code === 'ABORT') {
          console.error('')
          return 130
        }
        throw e
      }
    }
    // The raw --host/--password go to the server, which owns the device rules (explicit host wins, several cached
    // devices or none start device-less, never a guess). The CLI never resolves the host for studio.
    // Without --port, fall back to 8701-8709 when 8700 is taken (parallel worktrees each running a Studio).
    const fallback = o.port ? null : [8701, 8702, 8703, 8704, 8705, 8706, 8707, 8708, 8709]
    const ppid0 = process.ppid // taken before start(): a parent that dies during startup must still be noticed
    let server
    try {
      server = await require('../lib/studio/server').start(
        studioStartOptions(o, {
          requireUi: true,
          port: o.port || 8700,
          portFallback: fallback,
          rootDir: process.cwd(),
          cfg: studioConfigWithFeed(loadConfig(process.cwd(), null), o.feed),
          simLog: (m) => console.error(m),
        }),
      )
    } catch (e) {
      console.error(`[brighttest studio] ${e.message}`)
      return studioExitCode(e)
    }
    const port = server.address().port
    if (!o.port && port !== 8700) console.log(`(port 8700 is in use; using ${port})`)
    const url = `http://localhost:${port}`
    // Display only: the server already chose the target with its own rules.
    const dev = studioTargetLabel(o, server.sim, require('../lib/devices').resolveDevice, server)
    console.log(`brighttest studio → ${url}  ·  ${dev}`)
    if (server.hubNotice) {
      // what the hub will do once Studio holds the lease, and why not
      console.log(server.hubNotice.line)
      if (server.hubNotice.warn) console.error(`[brighttest studio] ${server.hubNotice.warn}`)
    }
    if (o.open) {
      try {
        const { spawn } = require('child_process')
        const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
        const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
        spawn(cmd, args, { stdio: 'ignore', detached: true }).unref()
      } catch {
        /* ignore */
      }
    }
    // Graceful stop (server 'close' releases the lease, stops the hub and the simulator). SIGHUP = terminal closed.
    let stopping = false
    const shutdown = (why, code) => {
      if (stopping) return
      stopping = true
      if (why) console.error(`[brighttest studio] ${why}; stopping`)
      const force = setTimeout(() => exitAfterFlush(code), 3000)
      if (force.unref) force.unref()
      try {
        server.close(() => exitAfterFlush(code))
        if (server.closeAllConnections) server.closeAllConnections()
      } catch {
        exitAfterFlush(code)
      }
    }
    /** @type {Array<[NodeJS.Signals, number]>} */
    const stopSignals = [
      ['SIGINT', 130],
      ['SIGTERM', 143],
      ['SIGHUP', 129],
    ]
    for (const [sig, code] of stopSignals) process.on(sig, () => shutdown(null, code))
    require('../lib/studio/parent-watch').watchParent({ ppid0, onGone: () => shutdown('parent process exited', 0) })
    return // keep the process alive — the server is listening
  }
  if (argv[0] === 'mcp') {
    if (argv.length > 1 && argv[1] !== '--help' && argv[1] !== '-h') {
      console.error('[brighttest mcp] takes no arguments (see: brighttest mcp --help)')
      return 2
    }
    if (argv[1]) {
      console.log(mcpHelp())
      return 0
    }
    return await require('../lib/mcp/server').run({ cwd: process.cwd() })
  }
  if (argv[0] === 'state') {
    const sub = argv[1] && !argv[1].startsWith('-') ? argv[1] : null
    const { o, positionals, errors } = parseWith(STATE_SPEC, STATE_DEFAULTS, argv.slice(sub ? 2 : 1))
    if (o.help) {
      console.log(STATE_HELP)
      return 0
    }
    if (!sub) {
      console.error(STATE_HELP)
      return 2
    }
    // With --json a usage error is also the error object on stdout, like the errors the command itself reports.
    const asJson = o.json || argv.includes('--json')
    const usageJson = (messages) => {
      if (asJson)
        process.stdout.write(
          JSON.stringify({ error: { code: 'USAGE', message: messages.join('; '), data: null } }) + '\n',
        )
    }
    if (sub !== 'get' && sub !== 'set' && sub !== 'snapshot') {
      const m = `unknown action "${sub}" (use get, set or snapshot; see: brighttest state --help)`
      usageJson([m])
      console.error(`[brighttest state] ${m}`)
      return 2
    }
    for (const p of positionals) errors.push(`unexpected argument "${p}"`)
    o.studio = o.studio || o.studioUrl !== null
    if (sub !== 'get') {
      errors.push(...stateFlagErrors(sub, o))
      if (errors.length) {
        usageJson(errors)
        return usageErrors('state', errors)
      }
      const wcfg = loadConfigOrExit(process.cwd(), null)
      const w = require('../lib/state-write')
      return await (sub === 'set' ? w.runSet(o, wcfg) : w.runSnapshot(o, wcfg))
    }
    errors.push(...stateFlagErrors('get', o))
    if (o.studio)
      for (const k of ['wait', 'as', 'purpose'])
        if (o[k] !== null) errors.push(`--${k} does not apply with --studio (no lease is taken)`)
    if (errors.length) {
      usageJson(errors)
      return usageErrors('state', errors)
    }
    const cfg = loadConfigOrExit(process.cwd(), null)
    return await require('../lib/state-command').run(o, cfg)
  }
  if (argv[0] === 'net') {
    const { o: n, errors: netErrors } = netFlags(argv.slice(1))
    if (netErrors.length && !n.help) return usageErrors('net', netErrors)
    if (n.action === 'token' && !n.help) {
      if (!n.ensure) {
        console.error('[brighttest net] token needs --ensure (see: brighttest net --help)')
        return 2
      }
      let root = process.cwd()
      try {
        root = loadConfig(process.cwd(), null).rootDir || root
      } catch {
        /* no config: the current directory */
      }
      const { hubTokenFromEnv } = require('../lib/instrument/hub')
      const store = require('../lib/instrument/hub-token-store')
      try {
        if (hubTokenFromEnv(process.env)) {
          console.log('BRIGHTTEST_HUB_TOKEN is already set in this shell; nothing stored or changed')
          return 0
        }
        const r = store.ensureToken(root)
        const rel = require('path').relative(root, r.file) || r.file
        console.log(`${r.created ? 'created' : 'reused'} hub token: ${rel} (package ${store.shaPrefix(r.sha256)})`)
        console.log(
          `BRIGHTTEST_HUB_TOKEN is not set in this shell. Export it without printing it: export BRIGHTTEST_HUB_TOKEN="$(node -p "require('${r.file}').token")"`,
        )
        return 0
      } catch (e) {
        console.error(`[brighttest net] ${e.message}`)
        return 1
      }
    }
    if (n.action === 'capture' && !n.help) {
      const cfg = loadConfigOrExit(process.cwd(), null)
      return await require('../lib/net-capture').run(n, cfg)
    }
    if ((n.action === 'list' || n.action === 'show') && !n.help) {
      const nc = require('../lib/net-capture')
      // The project's own masking rules apply when a config is found; no config is fine.
      let redact = {}
      try {
        const nr = require('../lib/instrument/net-headless').netProxyOptions(loadConfig(process.cwd(), null), {
          lenient: true,
          check: false,
        }).redact
        redact = { headers: nr.headers, query: nr.query }
      } catch {
        /* no usable config: the default masking */
      }
      if (n.action === 'list' && n.studio) return await nc.runListStudio(n, { redact })
      return n.action === 'list' ? nc.runList(n, { redact }) : nc.runShow(n, { redact })
    }
    if (n.help || n.action !== 'convert') {
      console.log(NET_HELP)
      return n.help ? 0 : 2
    }
    return require('../lib/instrument/net-convert').run(n)
  }
  if (argv[0] === 'device') {
    const o = parseDeviceArgs(argv.slice(1))
    if (o.help || !o.deviceAction) {
      console.log(DEVICE_HELP)
      return o.help ? 0 : 2
    }
    if (o.deviceAction === 'hook') return await require('../lib/device-hook').main() // PreToolUse guard: always exit 0
    const cfg = loadConfigOrExit(process.cwd(), null)
    if (o.deviceAction === 'reset') return await require('../lib/e2e/reset').cmdReset(o, cfg)
    const code = await require('../lib/device-command').run(o, cfg)
    return code
  }
  if (argv[0] === 'assess') {
    const code = await require('../lib/assess').run(argv.slice(1))
    return code
  }
  if (argv[0] === 'features') {
    const code = await require('../lib/features').run(argv.slice(1))
    return code
  }
  if (argv[0] === 'issue') {
    const code = await require('../lib/issue').run(argv.slice(1))
    return code
  }
  if (argv[0] === 'doctor') {
    const { o, errors } = doctorFlags(argv.slice(1))
    if (o.help) {
      console.log(DOCTOR_HELP)
      return 0
    }
    if (errors.length) return usageErrors('doctor', errors)
    if (o.engines) {
      let code
      try {
        code = require('../lib/engine-caps').doctorEngines(loadConfigOrExit(process.cwd(), null), { json: o.json })
      } catch (e) {
        if (e && e.name === 'EngineError') {
          console.error(`[brighttest] ${e.message}`)
          return 2
        }
        throw e
      }
      return code
    }
    const code = await require('../lib/doctor').run(o)
    return code
  }
  if (argv[0] === 'setup') {
    const { o, errors } = setupFlags(argv.slice(1))
    if (o.help) {
      console.log(SETUP_HELP)
      return 0
    }
    if (errors.length) return usageErrors('setup', errors)
    const code = await require('../lib/setup').run(o, { ask: askLine })
    return code
  }
  if (argv[0] === 'devices') {
    if (argv.slice(1).some((a) => a === '--help' || a === '-h')) {
      console.log(DEVICES_HELP)
      return 0
    }
    const d = require('../lib/devices')
    process.stderr.write('(to see who is using a device, run: brighttest device status)\n')
    process.stdout.write('discovering Roku devices on the network…\n')
    const list = await d.discover({ timeoutMs: 4000 })
    if (!list.length) {
      console.log('  none found — make sure a Roku is powered on and on this LAN.')
      return 0
    }
    list.forEach((dev, i) =>
      console.log(
        `  ${i + 1}. ${dev.name}  ·  ${dev.model}  ·  ${dev.host}${dev.hasPassword ? '  (password cached)' : ''}`,
      ),
    )
    if (!process.stdin.isTTY) return 0
    const dev = list[parseInt(await askLine(`\nselect a device to save [1-${list.length}] (Enter to skip): `), 10) - 1]
    if (!dev) return 0
    let pw = d.cachedPassword(dev.host)
    if (!pw) pw = await askLine(`dev password for ${dev.name} (${dev.host}): `, true)
    try {
      const info = await require('../lib/e2e/ecp').createDevice({ host: dev.host, password: pw }).deviceInfo()
      d.rememberDevice(dev.host, pw, info.model)
      console.log(`\nsaved ${dev.name} (${dev.host}) — commands now default to it (no --host needed).`)
      return 0
    } catch (e) {
      console.error(`\ncould not reach ${dev.host}: ${e.message}`)
      return 1
    }
  }

  const argErrors = argv.some((a) => a === '--help' || a === '-h' || a === '--version' || a === '-v')
    ? []
    : require('../lib/cli-args').validateMainArgs(argv)
  if (argErrors.length) {
    for (const m of argErrors) console.error(`[brighttest] ${m}`)
    return 2
  }
  const opts = parseArgs(argv)
  if (opts.version) {
    console.log(require('../package.json').version)
    return 0
  }
  if (opts.help) {
    console.log(HELP)
    return 0
  }

  if (opts.idleTimeout !== undefined) {
    try {
      opts.idleTimeout = require('../lib/config').parseIdleTimeout(opts.idleTimeout, '--idle-timeout')
    } catch (e) {
      console.error(`[brighttest] ${e.message}`)
      return 2
    }
  }
  if (opts.leftovers !== undefined && !['off', 'warn', 'stop'].includes(opts.leftovers)) {
    console.error('[brighttest] --leftovers must be "off", "warn" or "stop".')
    return 2
  }
  let cfg
  try {
    cfg = loadConfig(process.cwd(), opts.config)
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(`[brighttest] ${e.message}`)
      return 2
    }
    throw e
  }
  if (opts.leftovers !== undefined) cfg.leftovers = opts.leftovers // the flag wins over brighttest.json
  if ((opts.netRecord || opts.netUnmatched !== undefined) && (opts.device || opts.crossCheck)) {
    console.error(
      '[brighttest] --net-record / --net-unmatched apply to the headless lanes only (not --device or --cross-check).',
    )
    return 2
  }
  if (opts.netUnmatched !== undefined && opts.netUnmatched !== 'fail' && opts.netUnmatched !== 'passthrough') {
    console.error('[brighttest] --net-unmatched must be "fail" or "passthrough".')
    return 2
  }
  if (opts.instrumentValue !== undefined) {
    console.error('[brighttest] --instrument takes no value (use --instrument alone)')
    return 2
  }
  if (opts.instrument && (opts.device || opts.crossCheck)) {
    console.error(
      '[brighttest] --instrument applies to the headless lanes only (for a device build use: brighttest instrument build --sideload)',
    )
    return 2
  }
  const flagConflict = require('../lib/ts-combined').flagConflict(opts) // --ts-host and --ts / --ts-lcov
  if (flagConflict) {
    console.error(`[brighttest] ${flagConflict}`)
    return 2
  }
  const shardCode = await require('../lib/shards-cli').prepare(cfg, opts, argv)
  if (typeof shardCode === 'number') return shardCode
  let lane, label
  if (opts.crossCheck) {
    lane = require('../lib/cross-check')
    label = 'cross-check (headless vs device)'
  } else if (opts.device) {
    lane = require('../lib/device')
    label = 'device (coverage)'
  } else if (opts.coverage) {
    lane = require('../lib/coverage-headless')
    label = 'headless coverage'
  } else {
    lane = require('../lib/headless')
    label = 'headless'
  }
  console.log(`brighttest: ${label} lane\n`)
  let code
  try {
    if (!opts.device) require('../lib/engine-caps').warnNonDeviceUse(cfg) // BRS-02 is non-device: say so on stderr
    code = await lane.run(cfg, opts)
    code = await require('../lib/ts-combined').runTsAfter(cfg, opts, code)
  } catch (e) {
    if (e && e.name === 'EngineError') {
      console.error(`[brighttest] ${e.message}`)
      return 2
    }
    throw e
  }
  return code
}

// The one top-level entry: run the command, then exit once stdout and stderr have flushed.
function main() {
  run(process.argv.slice(2)).then(
    (code) => {
      if (typeof code === 'number') exitAfterFlush(code)
    },
    (e) => {
      console.error(e && e.stack ? e.stack : String(e))
      exitAfterFlush(1)
    },
  )
}

// Only run the CLI when executed directly (not when required by tests).
if (require.main === module) {
  // A reader that closes early (`brighttest skills list | head`) is not an error: exit quietly with status 0.
  // Any other stdout write error stays visible (rethrown as uncaught).
  process.stdout.on('error', (e) => {
    if (e && /** @type {NodeJS.ErrnoException} */ (e).code === 'EPIPE') {
      exitAfterFlush(0)
      return
    }
    throw e
  })
  main()
}

module.exports = {
  run,
  parseNetArgs,
  netFlags,
  studioStartOptions,
  studioConfigWithFeed,
  parseArgs,
  parseInstrumentArgs,
  INSTRUMENT_ACTIONS,
  parseSkillsArgs,
  parseInitArgs,
  parseE2eArgs,
  parseStudioArgs,
  studioExitCode,
  studioTargetLabel,
  parseDeviceArgs,
  parseDoctorArgs,
  parseSetupArgs,
  SKILLS_ACTIONS,
  E2E_ACTIONS,
  DEVICE_ACTIONS,
  SCREENSHOT_MODES,
}
