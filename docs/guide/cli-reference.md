# CLI reference

Every subcommand and flag of `brighttest`, as printed by `brighttest --help` and each `brighttest <command> --help`.
When this page and `--help` disagree, `--help` (and `bin/cli.js`) wins; please report the difference.

```text
brighttest [lane flags]          headless / --coverage / --device / --cross-check runs
brighttest init                  scaffold a project
brighttest skills <action>       install AI-agent skills
brighttest instrument <action>   build / verify / census an instrumented debug package
brighttest e2e <action>          on-device UI flows
brighttest studio                local web app mirroring a device
brighttest net convert           HAR to net rules
brighttest net token --ensure    keep the hub token per package
brighttest net capture           watch an app's live traffic from a device
brighttest net list|show         read a capture file offline
brighttest assess [<dir>]        read-only project assessment
brighttest features graph        dependency graph of an app's files and components
brighttest features check        validate a feature tree against its graph
brighttest doctor                device capability check
brighttest state get             read the app's published state from a device
brighttest state set             change the running app's state (confirm, or --yes)
brighttest state snapshot        copy the running app's state layers, masked
brighttest setup                 save a Roku as the project default (ROKU_HOST in .env)
brighttest mcp                   MCP stdio server for AI agents
brighttest ts                    run the project's own Jest (TypeScript tests)
brighttest devices               discover Rokus, cache credentials
brighttest device <action>       the device lease
brighttest builds <action>       the build history store
brighttest issue redact|check    mask and lint a bug report
brighttest features render       HTML report of a feature tree
```

Durations (`--wait`, `--max`, `--expect`, `--idle`) are `90s`, `10m`, `1h` or plain milliseconds. Flags accept
`--flag value`. Most value flags also accept `--flag=value`. The exceptions are `--config`/`-c` and `--pass` (main lane), the lease flags of `instrument` (`--wait`, `--max`, `--expect`, `--as`, `--purpose`), `--pass` for `e2e` and `studio`, and `--textContains` for `e2e` (use `--text-contains=`): use the space form for these. Most of what is verified on hardware is stated on the page of the
feature; nothing on this page is a claim of device verification.

## Test lanes: `brighttest [flags]`

| Invocation | Lane |
|---|---|
| `brighttest` | Headless on the brs-node simulator (default, no device). Runs `@SGNode` suites too |
| `brighttest --no-sgnode` | Headless, SceneGraph-off driver, skips `@SGNode` suites (faster). Alias `--skip-sgnode` |
| `brighttest --coverage [--lcov [path]]` | Headless with coverage and LCOV (no device) |
| `brighttest --device --host <ip> --password <pw>` | On-device run with coverage |
| `brighttest --cross-check --host <ip> --password <pw>` | Headless plus device, diffed (fails on any divergence) |

| Flag | Meaning |
|---|---|
| `-d`, `--device` | Run on a Roku (deploys, runs Rooibos, reports coverage) |
| `--device any` (also `--device=any`, `-d any`) | First free device of `deviceLease.pool`, FIFO across the pool; `--host` wins. See [the pool](/guide/device-lease#a-pool-of-devices-device-any) |
| `--coverage` | Headless coverage run |
| `--cross-check` | Headless vs device diff |
| `--no-sgnode` | Skip `@SGNode` suites |
| `--ts-host` | **Experimental.** Headless only: run the built RSG 2.0 TypeScript bundle (manifest `ts_path`) in the engine next to the BrightScript app, on the scene lane. Exits 2 with `--device`, `--cross-check`, `--no-sgnode` or `--shards`. See [RSG 2.0](./rsg-2-0.md#running-the-typescript-bundle-headless-experimental) |
| `--ts` | Headless only: after the BrightScript lane, run the project's own Jest and report both. `--junit` gets a second suite `brighttest.ts` after the existing one (that suite is unchanged); with `--coverage` the output has a "Coverage: BrightScript" table and a "Coverage: TypeScript" table, each with its own "All files" total and no combined number. The exit code is the worse of the two parts (2, then 1, then 3). Exits 2 with `--device`, `--cross-check` or `--shards` (use `brighttest ts`; `brighttest ts --device` is coming in a later release). Jest settings come from the `ts` config block, see [`brighttest ts`](#brighttest-ts) |
| `--ts-lcov <file>` | With `--ts --coverage`: where to write the TypeScript LCOV (default `coverage/ts/lcov.info`). `--lcov` keeps the BrightScript file only. Exits 2 without `--ts` or `--coverage` |
| `--host <ip>` (also `ip:pw`) | Device IP. Else `ROKU_HOST`, a project `.env`, then the device cache. Device commands take the cached device only when exactly one is cached; with several, pass `--host` or run `brighttest setup`. `doctor` is the exception: it warns and uses the last one |
| `--password <pw>` (`--pass`) | Dev password. Else `ROKU_PASSWORD`, the device cache |
| `--lcov [path]` | Write LCOV (default `coverage/lcov.info`); headless `--coverage` and device lanes |
| `--junit <path>` | Write JUnit XML (headless lanes). An unwritable path exits 1 with a typed line |
| `--timeout <sec>` | Overall watchdog (headless 300 s, device 900 s by default) |
| `--idle-timeout <sec>` | Device idle watchdog: abort after this many seconds with no device output (default 120, `0` disables; config `deviceIdleTimeout`; the flag wins). See [troubleshooting](/guide/troubleshooting#device-run-aborted-no-device-output-for-ns-idle-watchdog) |
| `--net-record [file]` | Headless only: pass requests through to `instrument.net.upstreamHosts` and record a HAR (default `.brighttest/net/<run>.har`) |
| `--net-unmatched <fail\|passthrough>` | Headless only: what to do with a request no rule matches (`fail` is the default when fixtures exist). The two net flags with `--device` or `--cross-check` exit 2 |
| `--instrument` | Headless only: same as `instrument.enabled: true` for one run (state agent; net only when configured). Takes no value. With `--device` or `--cross-check` it exits 2; with `--no-sgnode` on the default lane it exits 2 |
| `--shards <n\|auto>` | Headless lanes only: run the spec files in `n` engine processes at once (one process each, the specs split in order and balanced by size or by earlier run times) and merge JUnit and LCOV. `auto` picks by CPUs and memory; `1` is the normal single process. Config `shards`; the flag wins. With `--device`, `--cross-check` or `--net-record` it exits 2. See [Sharding the headless lanes](#sharding-the-headless-lanes) |
| `--leftovers <off\|warn\|stop>` | Headless scene lanes: what to do about Timers, Animations and Tasks a suite leaves running. `warn` (default) prints a Leftovers report, `stop` also stops them when the suite ends, `off` does nothing. Config `leftovers`; the flag wins; needs the patched engines. See [Timers and leftovers](/writing-tests/timers-and-leftovers) |
| `--wait <dur>` | Device lease: queue time (default 30m, `0` = fail if busy, exit 75) |
| `--as <agent>`, `--purpose <text>` | Device lease: holder label and purpose (`BRIGHTTEST_AGENT`, `BRIGHTTEST_PURPOSE`) |
| `--no-lease` | Skip the lease (warns, audited; not for agents) |
| `-c`, `--config <path>` | `brighttest.json` (default `./brighttest.json`) |
| `-v`, `--version` / `-h`, `--help` | Print the version / help and exit 0 |

Exit codes: `0` all tests passed, `1` a failure (including a crashed test, a device run with no result line, a
timeout or idle abort), `2` usage or engine-resolution error (an unreadable `brighttest.json` currently exits 1; a `--config` path that does not exist is ignored and the defaults are used), `3` a headless coverage run whose tests all passed but whose coverage step failed (no LCOV, or an engine out of memory in the middle of a run after which every completed test had passed; see
[the troubleshooting entry](/guide/troubleshooting#headless-coverage-says-coverage-step-failed)), and the lease codes `75`, `77`, `78`
([device lease](/guide/device-lease#exit-codes)). A report file that cannot be written (for example a path under a plain file) prints `[brighttest <lane>] could not write --junit <path>: <reason>` (or `--lcov`) on stderr and makes a passing run exit `1`; it never changes a lease exit code (`75`, `77`, `78`) or an existing failure code. The engine build is chosen by `BRIGHTTEST_ENGINES`
(`auto|patched|stock|<package>`) or `engines` in `brighttest.json`; the environment wins. A package name of the other engine kind picks the same flavor of this kind.

Coverage hit counts: with `--coverage` (and the device lane) the engine reports each line, function and branch once per
component instance by default, so the `DA:`, `FNDA:` and `BRDA:` counts in the LCOV are small (1 per instance) and not
the number of executions. From `@ramonlobo/rooibos-roku` 5.17.0-bt.6 the percentages and the covered sets are the same as exact counts; older builds can under-report the else arm of an else-if ladder in this mode (branch coverage). Set `"coverageHitCounts": "exact"` in
`brighttest.json` (`"first"` is the default) for per-execution counts; that costs far more memory and time on hot code
(a 256k-iteration loop took 304 s and 4.3 GB exact against 9 s and 0.4 GB deduped). It needs
`@ramonlobo/rooibos-roku` 5.17.0-bt.4 or later; an older or stock engine prints a warning, ignores the key and keeps
exact counts. Any other value is ignored with a warning.

### Sharding the headless lanes

`brighttest --shards 2` (or `"shards": 2` in `brighttest.json`) runs the project's spec files in several engine processes at once instead of one. On a runner with idle CPU it shortens the wall time (one engine mostly uses about one core, so a second engine uses the other). Without the flag or key nothing changes: one process, the same output.

- **The split:** every `*.spec.bs` file stays whole. Rooibos runs suites sorted by suite name, so the files are put in that order (a file whose suites interleave with another file's stays in one group with it) and the list is cut into `n` contiguous groups with about the same work each. The work is the seconds each file took in earlier sharded runs (kept in `.brighttest/shard-times.json`, scene and coverage lanes) when every file has a recorded time, else the number of `@it` tests (an `@it` with `@params` counts one per `@params`). The same project and the same history always give the same split. Each shard builds the whole app but only its own specs.
- **`auto`:** the smaller of the CPU count, the memory divided by about 1.8 GB (default lane) or 2.6 GB (`--coverage`) per engine, the number of spec files and 8. When that is 1, brighttest says so on stderr and runs one process.
- **Memory:** each shard is a full engine. The default heap budget is computed from the machine's memory divided by the shard count. An explicit `engineHeapMb` or `engineHeapBudgetMb` applies to each shard, so set it with the count in mind. Expect the peak memory to rise by roughly the size of one engine per extra shard; on a runner that is already near its memory limit sharding does not help.
- **Output:** shard 1 streams as it runs; the others appear in shard order when the earlier shards have finished. Every section (failures, Leftovers, network failures, warnings) therefore sits under its shard's header. A final line gives the merged totals (`brighttest (headless, 2 shards): N passed, M failed`).
- **Reports:** `--junit` is one file with every shard's cases in shard order. `--coverage` prints one coverage table and writes one LCOV that is the union of the shards' lines: a line is covered when any shard covered it, and hit counts add up.
- **Exit code:** any failed shard fails the run (`1`); a shard that crashed or was killed is named on stderr, becomes a failing case in the JUnit file, and no LCOV is written for that run; a coverage-step failure keeps `3`; a usage error is `2`.
- **Specs that depend on each other:** a spec that reads state an earlier spec leaves behind (a field on the persistent Scene, the registry, a file) fails when the two land in different shards. If a shard after the first fails or crashes, brighttest runs every spec again in one process and that run is the result (reports and exit code). When it passes, brighttest says the failures came from the split. A failure in shard 1 needs no re-run: shard 1 starts exactly like a one-process run. A failing build therefore costs the sharded run plus one single-process run. Fix it by making the later spec set up its own state, or keep the specs together with `shardGroups` in `brighttest.json`: `"shardGroups": [["source/tests/Seed*.spec.bs", "source/tests/Needs*.spec.bs"]]` keeps the first and the last matching spec, and everything that runs between them, in one shard. Or use `--shards 1`.

Engine heap: the headless scene, coverage and cross-check lanes cap the memory of the engine's worker isolates (the app
thread, the coverage task and each SceneGraph Task host). With a patched engine that supports per-isolate caps
(patch BRS-28 in `@ramonlobo/brs-node`) each role gets its own cap, derived from the memory the machine has (the
container limit when one applies): 3/4 of the memory, minus a reserve for the parent process, the coverage task (1536 MB when
`--coverage` is on) and two Task hosts (1536 MB each) leave the app thread's cap, kept between 2048 and 4096 MB (and
never above 3/4 of the memory). A 7.9 GB runner gets 2048 MB for the app thread with `--coverage` (2483 MB without), a
12 GB or larger machine 4096 MB. Caps keep V8 from holding on to garbage up to a very high limit, so the process uses
less memory; they are limits, not reservations. Set `engineHeapBudgetMb` in `brighttest.json` (`{ "app": 3072,
"coverage": 1536, "task": 1536 }`, each key optional, integer MB, at least 256) to change a role. Set `engineHeapMb`
(integer MB, at least 256) to use one cap for every isolate through `--max-old-space-size` instead: it wins over
`engineHeapBudgetMb`, and it is what an engine without per-isolate caps always gets (the smaller of 8192 and three
quarters of the machine's memory, never below 512; with `--coverage`, half of three quarters of the memory, raised to 4096
when that is less, and never above 8192, three quarters of the memory, or below 512). The fast headless lane (no
`@SGNode` specs) keeps the engine's own default heap unless `engineHeapMb` is set. A bad value exits 2 on the headless
lanes only; an `engineHeapMb` above the machine's memory is used with one warning line. A `--max-old-space-size` in `NODE_OPTIONS` would override the per-isolate caps, so with a per-isolate plan it is removed from the engine's environment (other options stay) with one warning when it differs from the app cap; use `engineHeapMb` or `engineHeapBudgetMb` instead. `engineHeapBudgetMb` is validated only when it is used (it is ignored when `engineHeapMb` is set) and a value above the machine's memory is used with one warning line.

Device-lane header: the device lane prints `building, deploying to <host>, and running…` and never prints the serial number.

## `brighttest init`

```text
brighttest init [--force]
brighttest init --brownfield [--force] [--dry-run]
brighttest init --greenfield [--force]
```

Creates `brighttest.json`, `source/tests/Example.spec.bs`, git-ignore entries and an npm `test` script. Existing files
are kept unless `--force`.

- `--brownfield`: for an app you will not edit. Runs the [instrument census](/guide/instrument), writes the `instrument`
  block of `brighttest.json` (with `state.registrySections` proposed from the census), adds `.brighttest/`,
  `*.bt-instrumented.zip` and `brighttest.json.bak` to `.gitignore`, and adds no example spec or npm script. An existing `brighttest.json` is merged
  (below). `--force` replaces the instrument block. `--dry-run` (brownfield only; other modes exit 2) prints the planned changes and writes nothing.
- `--greenfield`: for an app built with brighttest in mind. Also copies `BTStore.brs` and `BTHttp.brs` into
  `source/brighttest/` and adds `BT_AGENT=false` to `bs_const`. With `--greenfield`, `--force` refreshes only the two
  templates. Cannot be combined with `--brownfield`.

### Merging into an existing brighttest.json

`init --brownfield` is safe to run on a project that already has `brighttest.json`. It reads the file, checks the keys init
sets (`rootDir`, `sourceGlobs`, `testsFilePattern`, `stagingDir`, `instrument.strict`, `instrument.exclude`,
`instrument.state` with `registrySections`) and changes only what is needed:

| File state | Result |
|---|---|
| Valid and complete | Not rewritten (bytes and mtime unchanged). Prints `brighttest.json: unchanged (valid)` |
| Key missing | Added with the detected default |
| Value of the wrong type | Replaced with the default (a list keeps its valid entries; `sourceGlobs` keeps `{src, dest}` objects; `strict: "true"` becomes `true`) |
| Right type, invalid content (for example a duplicate `instrument.state.callable` name) | Left as is and reported as `needs attention: <key>: <message>`; the file is still invalid until you fix it |
| Valid value that differs from what detection would propose | Kept |
| Unknown keys | Kept, in order |
| Not valid JSON | Exit 1, nothing written |

When it changes the file it prints `brighttest.json: updated (N changes)`, then one `added|changed <key>: <old> -> <new>` line per change. When it writes, the previous file is kept as `brighttest.json.bak`
and the file's indentation and line endings (LF or CRLF) are preserved.

## `brighttest skills`

```text
skills install   [--agent <a>] [--skill <name>] [--force]
skills update    [--ref <branch|tag>] [--agent <a>] ...
skills export    [--out <dir>] [--force]
skills list
skills uninstall [--agent <a>] [--skill <name>] [--force]
skills --check
```

| Flag | Meaning |
|---|---|
| `--agent <a>` | `claude`, `cursor`, `agents`, `copilot`, `windsurf`, `cline`, `zed`, `agentskills`, `opencode`, `hermes` or `all`. Omit to auto-detect |
| `--skill <name>` | One skill only |
| `--ref <ref>` | (`update`) branch or tag to fetch (default `main`) |
| `--skills-dir <d>` | (`agentskills` target) skill root (default `.agents/skills`) |
| `-o`, `--out <dir>` | (`export`) destination (default `./brighttest-skills`) |
| `--no-safety` | (`install`, `update`) skip the always-on safety block |
| `--no-agents` | (`install`, `update`, `uninstall`) skip subagent definitions (`.claude/agents/<name>.md`, claude target) |
| `--with-hook` | (`install`, claude) merge the device-lease guard hook into `.claude/settings.json` |
| `--with-mcp` | (`install`, claude) merge the brighttest MCP server into `.mcp.json` |
| `--check` | Exit 1 if `skills/manifest.json` drifted from the `skills/` tree (no writes; for CI) |
| `-f`, `--force` | Overwrite files not created by brighttest |

See [Agent skills](/guide/agent-skills).

## `brighttest instrument`

```text
instrument build [--out <zip>] [--strict | --no-strict] [--from <dir|zip>] [--fail-on-bsc-errors] [--net] [--verbose] [--sideload --host <ip> [--reuse]] [--config <path>]
instrument verify <zip|dir>
instrument census [--json] [--out <dir>] [--config <path>]
```

| Flag | Meaning |
|---|---|
| `-o`, `--out <zip>` | Package path (default `<stagingDir>/instrument/app.bt-instrumented.zip`); written only after every check passed |
| `--from <dir\|zip>` | Instrument an already-built package (for apps with their own build step) instead of the source tree; a directory needs `manifest` plus `source/` or `components/`, a zip is unpacked to a temp folder with path and size checks; the input is never written to (see [Apps with their own build step](/guide/instrument#apps-with-their-own-build-step-from)) |
| `--net` | Bake the hub token from `BRIGHTTEST_HUB_TOKEN` (32 hex); exit 1 when unset or malformed |
| `--strict` / `--no-strict` | Fail (exit 4) when something could not be instrumented / override the config |
| `--fail-on-bsc-errors` | Fail on every bsc error. By default only plugin errors (`BT9xxx`) and parse errors fail; other bsc validation errors are warnings with a per-code histogram and a `diagnosticFilters` line (see [bsc diagnostics](/guide/instrument#bsc-diagnostics-and-diagnosticfilters)) |
| `--verbose` | List every informational entry and every bsc warning |
| `--sideload` | After a successful build, install under the device lease (needs `--host`; password from `ROKU_PASSWORD`). Retries once after Delete |
| `--reuse` | With `--sideload`: skip the rebuild and install the newest stored build when the source fingerprint, flags and hub token are unchanged. Not with `--from` (exit 2) |
| `--host <ip>` | Device for `--sideload` (never guessed from the cache) |
| `--wait`, `--max`, `--expect <dur>`, `--as <name>`, `--purpose <text>` | Device lease options |
| `-c`, `--config <p>` | `brighttest.json` |
| `--json`, `--out <dir>` | (`census`) JSON output; also write the census report files |

Exit codes: `0` ok, `1` build failure (also auth, TCP-80 and installer failures with `--sideload`), `2` usage,
`3` (`verify`) instrumentation markers found, `4` strict-mode failure, `75/77/78` lease codes. See
[Instrumented builds](/guide/instrument).

## `brighttest e2e`

```text
e2e run <flow…>        run *.e2e.yaml files (or directories of them)
e2e inspect [selector] dump the live tree, or detail one node
e2e record [-o file]   interactively drive the device and scaffold a flow
e2e lint <flow…>       warn about selectors that cannot match
e2e stamp <src> -o <d> copy a project, injecting ids onto un-annotated nodes
e2e screens check [path…] validate screen maps offline (default flows/screens/; --json)
e2e screens check --host <ip> one read-only tree read under the device lease: which map's name matches the screen, which refs do not resolve
e2e screens learn --name <n> capture a draft screen map from the device with arrow keys (see below)
```

| Flag | Applies to | Meaning |
|---|---|---|
| `--host <ip[:pw][,…]>` | all device actions | Device(s); else `ROKU_HOST` (shell, then project `.env`), then the one cached device (with several cached and none chosen, `e2e` refuses; pass `--host`). Several hosts shard the flows across devices in parallel; `ip:pw` gives a per-device password |
| `--ecp-port <n>` | all | ECP port (or `ROKU_ECP_PORT`, default 8060), for stubs and fakes |
| `--password <pw>` (`--pass`) | all | Dev password (or `ROKU_PASSWORD`); screenshots need it |
| `--app <id>` | run, inspect, record | Channel to launch (default `dev`; also the flow's `appId`) |
| `--content-id <a,b,…>` | run | Deep-link matrix: each flow once per content id |
| `--media-type <t>` | run | Media type paired with `--content-id` |
| `--timeout <sec>` | run | Per-assertion wait (default 10) |
| `--screenshots <dir>` | run | Output directory (default `<stagingDir>/e2e/screenshots`) |
| `--screenshots-mode <all\|failure\|off>` | run | Per step (default), only on failure, or none |
| `--video [mp4\|gif]` | run | Assemble the screenshots into a video (needs ffmpeg) |
| `--reset-device` | run | Per host: Delete, Home, check the app launches; drop a host that fails twice |
| `--no-hygiene` | run | Skip the Home x2 press after taking the lease |
| `--fail-on-skip` | run | Exit 1 if a flow or step was skipped by `requires:` |
| `--save-learned` | run | Write draft screen maps from the focus moves of the run (drafts only, never overwrites a map; default off) |
| `--junit <file>` | run | JUnit XML, one suite per flow file; exit codes unchanged, except an unwritable path exits 1 with a typed line |
| `-o`, `--out <file>` | record, inspect, stamp | Where the scaffold, appended assertion, or stamped copy goes |
| `--no-enter-at-prompt` | record | Enter at the `t` text or `p` screenshot-name prompt only ends the answer; no Select press is sent to the device (default: an empty answer's Enter is also sent as Select) |
| `--id`, `--subtype`, `--text`, `--text-contains` (`--textContains`), `--uri`, `--index <n>`, `--focused` | inspect | Narrow to one node (AND); prints every field and suggested assertions |
| `--assert <visible\|text\|focused\|gone\|field>` | inspect | With `--out`, which assertion to append (default `visible`) |
| `--field <name>` | inspect | With `--assert field`, the field to capture |
| `--wait <dur>`, `--as <agent>`, `--purpose <text>` | device actions | Device lease options (the wait is per device) |
| `--no-lease` | device actions | Skip the lease (warns, audited; not for agents) |

Unknown flags to `e2e` are ignored without a message, so check spelling. Exit codes for `run`: `0` all passed, `1` a flow
failed (also `--fail-on-skip` with a skip, or no flow ran, or `--junit` pointing at a path that cannot be written), `2` usage or device-setup error, `75`, `77`, `78` the [device lease exit codes](/guide/device-lease#exit-codes), which an unwritable `--junit` never replaces.
`lint` exits 0 with warnings. See the [flow reference](/e2e/flows), [authoring](/e2e/authoring) and
[scaling and CI](/e2e/scaling).

### `e2e screens check`

For a walkthrough see the [screen maps guide](/e2e/screen-maps).

```text
e2e screens check [<file|dir>…] [--json] [--host <ip>]
```

Without `--host` it is offline: no device, no lease, no network. It loads and validates every screen map under the
paths given, default `flows/screens/` in the current directory. The `e2e.screens` setting is not read by the offline
check, so pass the folder if your maps live elsewhere (a folder literally named `screens` must be written `./screens`,
because a bare `e2e screens` is this command). Each finding prints as `<file>#<json pointer>: <severity> <rule>: <message>`;
`--json` prints one object `{ ok, maps, errors, warnings }`. Exit `0` valid, `2` usage error or a path that does not
exist, `3` a map is invalid or unreadable, or a directory holds no maps. How `e2e run` uses the maps, the `e2e.screens` setting and
`config.screens` are in the [flow reference](/e2e/flows#screen-maps).

**Config key `e2e.screens`** (in `brighttest.json`): a path or a list of paths to folders or `.screen.json` files, relative
to the project root, which must stay inside it. Unset means no maps. A wrong type or an empty entry stops `e2e run` with
exit `2`: `e2e.screens must be a path or a list of paths (got ...)` or `e2e.screens[<i>] must be a non-empty path string (got ...)`.

### `e2e screens learn` and `e2e screens check --host`

```text
e2e screens learn [--name <name>] [--host <ip>] [--app <id>] [--out <file>] [--dry-run] [--yes]
                  [--max-presses 150] [--keys Up,Down,Left,Right] [--inner-cap 12]
                  [--via <flow>] [--update <file>] [--force] [--as <agent>] [--purpose <text>] [--wait <dur>]
```

`learn` captures a draft map of the screen the device is showing. Put the device on the screen first: it takes the
device lease and sends no Home presses. It presses **arrow keys only** (`--keys` accepts nothing else; never Select,
Back, Home or text). It refuses (exit 2) when the app (`--app`, default `dev`) is not in front, a system dialog is in
front, or nothing is focused. It prints the plan, then asks `Press arrow keys on this screen (up to <budget>)? [y/N]`
on a terminal; without one it needs `--yes`. The lease is released while the question waits and taken again before
the first press, and the screen is read again then: if it changed, `learn` stops with exit 2. `--dry-run` reads the
tree once, presses nothing and prints the edges predicted from geometry. The draft is written to
`<first e2e.screens folder>/<name>.screen.json` (else `flows/screens/`), with `complete: true` only when the run
exhausted every key, hit no error, left no focusable node unreached and tried all four arrows (otherwise `complete: false`;
a node that is not a focus widget (Button, list, grid, keyboard) and has a focusable node inside it is treated as a
container and not listed as unreached, even when it is marked focusable), and never
replaces a file without `--force`. Ctrl-C stops the run, puts the device back and writes the partial draft; a second
Ctrl-C gives up at once. `--update <file>` explores again and prints the diff against that map (edges the file has and
this run did not see are listed as not observed and kept); it writes only with `--force`. `complete`, provenance, `match` and `nodes` stay as they are. An unchanged edge keeps its `ref` and
`note`; a changed edge and a composite this run saw replace the file's entry (a changed edge loses its `ref` and `note`).

Without `--name`, the map is named after the id of the outermost visible node with an id, below the Scene (the focused node
itself when it has no such ancestor), with or without `--via`, so `check --host` recognises it with no renaming; an explicit `--name` is kept as given. When that id is
not a valid name (lowercase letters, digits and dashes), `learn` refuses before pressing and asks for `--name`. Before
pressing, `learn` also refuses (exit 2, without `--force`) when a map with that name already exists in the target folder
or in another e2e.screens folder; with `--force` it warns and writes, and `--dry-run` shows the same clash as a warning in
the plan and still exits 0. `--update <file>` without `--name` uses the name in that file, and that file never counts as a
clash, however it is reached (symlink, different case). After the run it warns, and still writes, when
the draft's match rule (the same present refs, the same absent refs and the same focus-within node) is identical to that of another map in those
folders, because both would match the same screens.

After the last key the run walks focus back to the node it started on, over the edges it just learned and within the
same press budget (the last press is kept in reserve, so a press that leaves the screen can be undone with its opposite key). The summary line `returned to start: yes|no|skipped`
says how that went, and the run's result carries the same value. A walk that does not get back is only reported: the
exit code and `complete` do not change; Ctrl-C during the walk stops pressing at once and ends the run as stopped with
Ctrl-C, as at any other time. The walk is skipped, with the reason, when the run stopped where pressing is
unsafe (the app left, a dialog or crash appeared, Ctrl-C, focus or the screen was lost, or an error).

`--via <flow>` runs that flow first, under the same lease, to reach the screen (Home first, as `e2e run`; plain `learn` sends none). One question
(`Run <file> (<n> steps; it presses the keys it lists), then press arrow keys on the screen it reaches (up to <budget>)? [y/N]`) covers
the flow and the arrow keys, and comes before the lease; `--yes` skips it and is required without a terminal. The flow's keys are its own;
the capture still presses arrow keys only. Net, state and log steps (also in subflows) and a flow outside the project are refused up front, and the flow takes no screenshots, video, log
capture or hub. A failing step exits 1 with no draft, a `requires:` the device does not meet exits 2, and Ctrl-C during the flow exits 130 with no draft.
`--dry-run --via` runs the flow, prints the plan and presses no exploration key. The draft records `provenance.createdFrom: "via <flow>"`.
See [Reach the screen with a flow](/e2e/screen-maps#reach-the-screen-with-a-flow-via).

`check --host <ip>` reads the tree once under the lease (no presses, no Home presses) and reports the map whose name
is the id of the outermost visible node with an id, below the Scene, and which of that map's refs do not resolve. Only
that name match is used; the full match rules are not applied yet, so a pane-level id can match broadly (a pane that
stays in the tree keeps its id there after focus moves).

| Exit | Meaning |
|---|---|
| 0 | Ok: a complete run, or one that ended on the press budget, the wall clock or unreachable nodes |
| 1 | Unexpected error, or an abnormal stop (could not return to the screen, app left, dialog, crash, focus lost); the draft is still written. Also a `--via` step that failed (no draft) |
| 2 | Usage error or refusal (no terminal without `--yes`, output exists without `--force`, screen changed after the question; with `--via`: a missing, invalid or outside-the-project flow, net, state or log steps, `requires:` not met) |
| 3 | Invalid map, draft or merge |
| 75 | Device busy |
| 130 | Stopped with Ctrl-C (during a `--via` flow, no draft) |

## `brighttest studio`

```text
studio --host <ip> [--port 8700] [--app dev] [--as <agent>] [--flows-dir flows] [--open]
studio --host                    # no value: pick from cached + discovered devices
studio --simulator [--port 8700] [--flows-dir flows] [--open]
studio [--feed <device>]               # capture device for this run (name or index:<n>)
studio --feed-list                      # print capture device names and exit
```

`--host` (or `ROKU_HOST`; with no value it lists cached and discovered devices and asks which to use, or none; no terminal means no device), `--password` (`--pass`, or `ROKU_PASSWORD`), `--port <n>` (default 8700; if busy and `--port` was not given, the first free of
8701-8709; an explicit busy `--port` fails), `--app <id>` (default `dev`), `--flows-dir <dir>` (default `./flows`),
`--as <agent>` (device lease holder label, or `BRIGHTTEST_AGENT`), `-o`, `--open` (open the browser). Studio takes the [device lease](/guide/device-lease#studio) while you use it. See the [Studio guide](/guide/studio).

`--feed <device>` sets `studio.feed.device` for this Studio run only (nothing is written to `brighttest.json`); the value is a device name (the same text `--feed-list` prints, any letter case) or `index:<n>`; there is no fallback to another device. An `index:<n>` is remembered as the device found there and looked up again at each start. A bad value exits 2. `--feed-list` prints the capture device names Studio can see (without any trailing `[uid:...]`, `[serial:...]` or other `[key:value]` tags), one per line, and exits 0 without `--host`, a lease or any Roku call; with no ffmpeg the list is empty and a note goes to stderr. See [Capture device listing](/guide/studio#capture-device-listing-and-studio-feed).

`--simulator` runs Studio against the local brs-node simulator instead of a device (state-only; see [Simulator target](/guide/studio#simulator-target-no-device)). The engine is `auto` (the patched engine when installed, else the stock `brs-node` shipped as a brighttest dependency) unless `engines.brsNode` or `BRIGHTTEST_ENGINES` says otherwise, takes no value, and exits 2 when combined with `--host` or a device pool. `--password` is ignored with it. Exit codes: 2 usage error or UI not built, 1 other failures.

## `brighttest builds`

```text
builds list [--json] [--all] [--kind store|instrumented] [--tag <t>] [--pinned]
builds show <id|prefix> [--json]
builds add <zip> [--label <text>] [--note <text>] [--tag <t>]... [--json]
builds install <id|prefix|zip> | --latest [--host <ip>] [--wait <dur>] [--as <agent>] [--purpose <text>] [--allow-token-mismatch] [--json]
builds pin|unpin <id>     builds edit <id> [--label ..] [--note ..] [--tag ..] [--untag ..]
builds rm <id> [--force]  builds prune [--dry-run] [--json]
```

The build history store (project `.brighttest/builds`, or `BRIGHTTEST_BUILDS_DIR` / `--builds-dir <dir>`, which must be an absolute path). An id is `b` plus 12 hex; any unique prefix of 4+ characters works. `install --latest` re-installs the newest build made by `instrument build`; a zip path is added to the store first. The host comes only from `--host` or `ROKU_HOST` (shell or project `.env`), never the device cache; the install takes the [device lease](/guide/device-lease). Exit codes: 0 ok, 1 failed (install, pinned `rm`), 2 usage, no host, unknown or ambiguous id, 5 package rejected (invalid, unsafe, no manifest, blob missing or corrupt), 75 lease busy, 77 store unusable or lease lost, 78 configuration error.

`install` stops with `TOKEN_MISMATCH` (exit 2) when the build's hub token differs from `BRIGHTTEST_HUB_TOKEN`; `--allow-token-mismatch` installs anyway (only the enum is printed, never a token). Also accepts `--config`.

See [Builds](/guide/builds) for the store, retention and the Studio Builds page.

## `brighttest net convert`

```text
net convert <file.har> [-o <rules.json>]
```

Turns a recorded HAR into a rules file (rule ids `har-1..n`); prints to stdout without `-o`. Redacted values stay
redacted. Exit 1 for an unreadable or non-HAR input. See [network faults](/guide/net-faults).

## `brighttest net token`

```text
net token --ensure
```

Keeps the hub token per package. `instrument build --net` stores the token it baked in
`.brighttest/hub-tokens/<package-sha256>.json` (mode 0600; only the token, the hash and a timestamp). `net token --ensure`
reuses the token of the latest build, or generates and stores one when there is none, and prints only the file path, the
package hash prefix (12 hex) and `created` or `reused`. It never prints the token; read it into your shell with the
`export` line it prints. Does nothing when `BRIGHTTEST_HUB_TOKEN` is already set. Exit 2 without `--ensure`.

## `brighttest net capture`

```text
net capture [--duration <dur>] [--out <file.ndjson>] [--har <file.har>] [--method <m>] [--url <glob>] [--status <code>]
            [--json] [--quiet] [--host <ip>] [--ecp-port <n>] [--wait <dur>] [--as <agent>] [--purpose <text>] [-- <command…>]
```

Watches the traffic of an app running on a device, from the command line. The command is a bounded, foreground owner
of the instrument hub: it takes the [device lease](/guide/device-lease), serves the hub with a net proxy, prints one
line per request, and on stop writes a redacted log. Nothing runs in the background.

- `--duration` is how long it captures (default `120s`). It needs a unit (`60s`, `2m`, `500ms`): a bare number such as `60` is refused with exit 2. It is capped by `deviceLease.sessionMax` and by `deviceLease.maxHold` less 10 seconds (so the lease never expires first); the cap is printed
  when it applies. Ctrl-C or SIGTERM also stops it.
- `--out` is the NDJSON log (default `<stagingDir>/net/capture-<yyyymmdd-hhmmss>.ndjson`): one request per line with
  `id`, `method`, `url`, `host`, `path`, `status`, `ms`, `bytes`, `source`, `mocked`, `rule`, `error` and `headers`.
  The NDJSON never holds a body, and it is written as each request completes, so it keeps every request.
- `--har` also writes a HAR of the requests that went through to the real server (for [`net convert`](#brighttest-net-convert)).
  The HAR holds request and response bodies, as the other HAR writers do (the Studio export and `--net-record`), and only
  your `instrument.net.redact` `bodyKeys` and `jsonPaths` are applied to them. A value such as `password=hunter2` is written
  as it is unless a rule covers it, and the command prints a warning when `--har` runs with none set. When more passed
  through than the recording cap holds, no HAR is written and the exit code is 1.
- `--method`, `--url` (a glob) and `--status` only filter what is printed; the files keep every request.
  `--json` prints one row per line instead of the text line; `--quiet` prints no rows.
- The NDJSON and the printed lines are always masked: sensitive headers, query values and `instrument.net.redact` rules,
  URL userinfo, and no bodies. There is no raw mode. The printed lines (text and `--json`) also mask URL fragment
  parameters, such as `#access_token=…` or `#/route?token=…`, and URLs inside error text, with the same names and marker as
  query values. The NDJSON file keeps the fragment and the error text as the capture saw them (a sensitive query value is
  masked there as before), and `net list` and `net show` mask both again when they read the file.
- `-- <command…>` runs the command under the same lease (`BRIGHTTEST_LEASE` is set, so brighttest commands inside re-use it),
  ends the capture when the command exits and returns the command's exit code (`ROKU_HOST` and, with `--ecp-port`,
  `ROKU_ECP_PORT` are set for it). The command runs in its own process group and the whole group is ended whenever
  the capture stops. Without `--duration` the capture lasts as long as the command, up to the cap; when `--duration`
  ends first the command is stopped and the exit code is `1`. An `e2e run` wrapped this way starts no hub of its own
  (the child sees an environment variable marking the capture); flows with net or state steps fail up front, because they need that hub. Other commands that start a hub (Studio, an MCP session's net window) still conflict with a capture on the same port. On Windows there are no process groups: the command and its children are ended
  with `taskkill` on a best-effort basis, and the exit code after Ctrl-C is whatever Windows reports, not 143.
- The capture's own refusals (exit 2, before the lease) print their code first, for example `USAGE: --duration needs a unit …`; argument-parser errors and lease errors keep their `[brighttest net]` and `[brighttest lease]` form. The codes are `USAGE`, `NO_HUB_TOKEN`, `NET_CONFIG`, `NO_UPSTREAM_HOSTS` and `HUB_CONFIG`.
- After it stops, relaunch the app: it may keep its capture settings until it is relaunched. The hub address is baked into the build, so a build made on one LAN is unreachable from a device on another network.
- Rows go to stdout; the header, hints and summary go to stderr. If no app dials the hub for 35 seconds it says so
  (is the app a `--net` build with this token and port, and is it running).

It refuses to start (exit 2, before the lease) without `BRIGHTTEST_HUB_TOKEN` (the value the app was built with; see
[`net token`](#brighttest-net-token)) or with an empty `instrument.net.upstreamHosts`, because every request the app made through
the hub would then fail. `--wait` defaults to `0`: a busy device exits `75` at once.

After it stops, relaunch the app. Threads that reached the hub keep sending to it until the app restarts, and the summary
says so when any did.

Exit codes: `0` normal end, the command's code with `--`, `1` hub or file failure (including a port already in use) or
the time limit stopping the command,
`2` usage or config, `75` device busy, `77` lease lost, `78` lease directory unusable.

## `brighttest net list` and `brighttest net show`

```text
net list <file> [--method <m>] [--url <glob>] [--status <code>] [--limit <n>] [--json]
net show <file> <row> [--json]
```

Read a capture offline: no device, no lease, no token. `<file>` is the NDJSON that
[`net capture --out`](#brighttest-net-capture) writes, or a HAR (from `net capture --har`, `recordHttp` or `--net-record`).

- `net list` prints the last `--limit` rows (default 100) that match the filters, one line each starting with the row id.
  `--method`, `--url` (a glob) and `--status` only choose which rows print (`--url` matches the whole `scheme://host/path`, so a host glob such as `**api.example.test**` filters by host); `--json` prints one row per line. A count goes to stderr.
- `net show` prints one row and its request headers. The `<row>` is the id `net list` shows: the capture's own request id
  for an NDJSON, and 1, 2, 3 in file order for a HAR.
- Rows are masked again when read: URL userinfo, sensitive headers and query values stay hidden, and a value already
  masked stays masked. URL fragment parameters (`#access_token=…`, `#/route?token=…`) and URLs inside error text are masked the same way as query values. The `instrument.net.redact` `headers` and `query` names of the project config (when one is found) apply too. There is no raw mode.
- Bodies are never printed. An NDJSON row that carries a body is refused, and a HAR's bodies are ignored.
- Exit codes: `0` ok, `1` the file cannot be read, has an unknown shape or holds bodies, or has no such row, `2` usage
  (no file, no row for `show`, a bad `--status` or `--limit`).

### `net list --studio`

```text
net list --studio [--studio-url <url>] [--method <m>] [--url <glob>] [--status <code>] [--limit <n>] [--json]
                  [--host <ip>] [--ecp-port <n>]
```

Reads the live requests from the [Studio](/guide/studio#read-studio-s-state-and-traffic-from-the-cli) on this machine that already holds the device. No file, no lease, no token: the CLI
asks Studio's loopback API with GET requests only and starts nothing. Rows come without bodies, masked by Studio and masked
again here with the project's `instrument.net.redact` names (so a Studio started with an older config still hides what
this project hides), and URL fragment parameters and URLs inside error text are masked here too. The filters apply here; `--limit` is 1 to 500 and takes the newest rows. The default is the newest 100 rows; with filters it is the newest 100 matches (of the Studio's newest 500). A header on stderr says
`via Studio :8700, 37 of 412 requests, hellos agent 1 / net 3`, and adds a hint when `netHellos` is `0` (the app has not
dialed Studio's hub). Output over 128 KB is refused (`NET_OUTPUT_TOO_LARGE`, exit `1`): narrow with `--limit` or filters. There is
no raw mode. `--studio-url` (`http://127.0.0.1:<port>`, `localhost` or `[::1]`) implies `--studio`. `--studio` does not combine with a
file, `--wait`, `--as` or `--purpose`, and only exists on `net list` (exit `2`).

Extra exit codes with `--studio`: `69` no Studio holds the device (it is free, a simulator Studio, or Studio yielded it: run without `--studio`),
`75` the device is held by something that is not a Studio (the holder is named), or Studio lost it, `78` the lease directory is unusable,
and `1` also for a Studio that is unreachable or has no instrument hub.

## `brighttest assess`

```text
assess [<dir>] [--json] [--out <dir>] [-c|--config <config>]
```

Read-only, offline assessment of a project (default: the current directory). `--json` prints the
`brighttest-assess/v1` document; `--out <dir>` also writes `assess.json`, `assess.md`, `census.json`, `census.md`
(refused inside `source/` or `components/`). Exit codes: `0` report produced (findings never change it), `1` internal
error, `2` usage error, missing `<dir>`, bad config or refused `--out`. See [Assess a project](/guide/assess).

## `brighttest features`

The `mapping-a-roku-app` agent skill drives these three commands; see [Map the app](/guide/feature-tree#mapping-with-an-agent).

```text
features graph [<dir>] [--out <dir>] [--json] [-c|--config <config>]
```

Read-only, offline map of an app (default: the current directory). Writes `graph.json`
(`brighttest-feature-graph/v1`) to `<stagingDir>/features/` (default `.brighttest/features/`)
or to `--out`, and prints a short summary; `--json` prints the graph instead.
Exit codes: `0` graph produced, `1` internal error, `2` usage error (missing `<dir>`,
bad config or refused `--out` inside `source/` or `components/`). See
[Map the app](/guide/feature-tree).

```text
features check [<tree.json>] [--graph <graph.json>] [--json] [--partial]
```

Read-only. Validates a `brighttest-feature-tree/v1` document against its graph with rules V1 to V9: shape and
caps, binding to this exact graph, every file in exactly one feature or in `ignored`, a component with its XML file,
feature ids, testability overrides, proposed tests, plain text, and the recommended path. `<tree.json>` defaults to
`<stagingDir>/features/tree.json` and `--graph` to the `graph.json` beside it. `--json` prints
`{ ok, errors, warnings, findings[{severity, rule, code, pointer, message}] }`; `--partial` allows files not yet
assigned. Exit codes: `0` valid (warnings allowed), `1` internal error, `2` usage error or unreadable input, `3` tree
invalid or stale.

```text
features render [<tree.json>] [--graph <graph.json>] [--out <file.html>] [--auto] [--junit <file>]... [--lcov <file>]...
```

Validates the tree like `check`, then writes one self-contained `report.html` (default: beside the tree). `--auto`
renders the generated skeleton tree, so no agent is needed; do not combine it with `<tree.json>`. Run it from the
project root: the CI checklist and the "code changed since the graph" banner read the project in the current
directory. Exit codes: `0` written, `1` internal error, `2` usage error, unreadable input or `--out` refused (inside
`source/` or `components/`), `3` tree invalid or stale (nothing is written). See [Map the app](/guide/feature-tree).

`--junit` and `--lcov` (repeatable) overlay run evidence. The JUnit must come from brighttest (cases map to specs by
`@suite` title) or carry `file` attributes. A spec whose cases pass marks its nodes `ran-headless`; `ran-device` only
comes from a JUnit marked `brighttest.lane=device` (per suite) or the e2e suite name, and `--device --junit` writes
that marker (e2e flows are not graph spec nodes). LCOV shows `executed (lcov N% of M lines)` and gives no level,
because it carries no lane. See [Map the app](/guide/feature-tree#run-evidence-from-junit-and-lcov).

## `brighttest setup`

```
setup [--host <ip>] [--write | --print] [--shell bash|zsh|fish|sh|powershell|cmd|all]
      [--env-file <path>] [--ecp-port <n>] [--force] [--json]
```

Makes a Roku the project's default device. Without `--host` it discovers Rokus on the network (several without a terminal: exit 2 and the list). It checks the device like `doctor` (device info only: no lease, no password, no keypress), asks before writing `ROKU_HOST=<ip>` to the project `.env` (`--write` saves without asking, `--print` never writes, no terminal without `--write` never writes), and adds `.env` to `.gitignore` in a git work tree. Only the `ROKU_HOST` line changes; other lines, such as `ROKU_PASSWORD`, are kept. It then prints the export line for bash/zsh/sh, fish, PowerShell and cmd (`--shell` picks one); it never edits a shell profile or runs `setx`.

The dev password is never asked for, stored or printed (`--host ip:pw` and lists are refused with exit 2). Setup only reports whether one is known and from where; set `ROKU_PASSWORD` or run `brighttest devices` for it. If `ROKU_HOST` is set in your shell and differs, setup warns that the environment overrides `.env`. `--force` writes even when a check fails.

Exit `0` done, `1` the device check failed (nothing written), `2` usage or no host chosen. `--json` prints `host`, `name`, `model`, `firmware`, `checks[]`, `passwordKnown`, `passwordSource`, `wrote`, `gitignore` and `lines`; no serial, password or token. For agents: `brighttest setup --host <ip> --write --json`.

## `brighttest doctor`

```text
doctor [--host <ip>] [--ecp-port <n>] [--json] [--show-serial]
doctor --engines [--json]
```

Reads the device-info only (no password, no lease, no keypresses) and prints the exact fix for anything wrong; the
serial is hidden unless `--show-serial`. `--engines` runs the engine-capability probe with the resolved brs-node and
contacts no device. Exit `0` all checks passed, `1` a check failed or the device is unreachable (with `--engines`:
the probe failed or disagrees with the package metadata), `2` usage. See [troubleshooting](/guide/troubleshooting#brighttest-doctor-is-the-device-ready).

## `brighttest state get`

```text
state get [--layer <global|scene|focus>] [--path <dotted.path>] [--json]
          [--host <ip>] [--ecp-port <n>] [--wait <dur>] [--as <agent>] [--purpose <text>]
```

Reads the state the running app publishes over ECP and exits: no launch, no Home press, no hub, no token. It takes a
command lease for the one read (`--wait` defaults to `0`, so a busy device exits `75` at once with the holder line on
stderr) and releases it right after. The device is `--host`, `ROKU_HOST`, the project `.env` or the cached device. The
app must run an instrumented build. Values are masked the same way as the MCP `app_state_get` tool (sensitive key names
and `instrument.state.redact.paths` show as `<redacted:key>`) and capped at 128 KB; narrow with `--layer` and `--path`.
Human mode writes a header line on stderr (`state from agent node, layer scene, 2,314 bytes`) and the value as indented
JSON on stdout. `--json` writes the whole read as one line; an error is `{"error":{"code","message","data"}}` on stdout.
Exit `0` ok, `1` read failed (including an unknown layer or path, too large), `2` usage, `3` state not published (not an
instrumented build, or the app is not running), `75` device busy, `77` lease lost, `78` lease directory unusable.

### `state get --studio`

```text
state get --studio [--studio-url <url>] [--layer <name>] [--path <dotted.path>] [--json] [--host <ip>] [--ecp-port <n>]
```

Reads the same view through the [Studio](/guide/studio#read-studio-s-state-and-traffic-from-the-cli) on this machine that already holds the device, so it works while Studio has the device and a plain
`state get` would exit `75`. The CLI takes no lease and sends no device traffic of its own: it finds the Studio from the
device's lease record (holder purpose `studio :<port>`; a plain `studio` purpose probes ports 8700 to 8709), checks with
`GET /api/lease` that it holds that device, then reads `GET /api/state?fresh=1`. `--studio-url` (`http://127.0.0.1:<port>`,
`localhost` or `[::1]`, nothing else) skips the lease record and implies `--studio`; `--host` is then optional but must match when given. Give `--host` the same way Studio was started (a hostname and an IP address for one device can show as "holds another device").
The values are masked by Studio and masked again here with the local `instrument.state.redact.paths`, then narrowed and capped at
128 KB like a direct read. `--json` adds `via: "studio"`, `studio` (the URL) and `treeAgeMs`; `seq` is `null`. Studio reads the `__bt_agent` node only,
so an app that publishes only the legacy `__bt_state` node gives exit `3`. `--wait`, `--as` and `--purpose` are refused (exit `2`): no lease is taken.

Extra exit codes with `--studio`: `69` no Studio holds the device (free, a simulator Studio, or Studio yielded it: run without `--studio`),
`75` held by something that is not a Studio (or Studio lost it), `1` Studio unreachable, no instrument hub (`STUDIO_NO_HUB`) or an agent read that failed in Studio.

## `brighttest state set`

```text
state set --path <dotted.path> (--value <json> | --string <text> | --value-file <file|->)
          [--layer <global|scene|node|m|registry>] [--node <id>] [--ack <applied|reflected>]
          [--dry-run] [--yes] [--json] [--connect-timeout <dur>]
          [--host <ip>] [--ecp-port <n>] [--wait <dur>] [--as <agent>] [--purpose <text>]
state set --ops-file <file|-> [--layer <name>] [--node <id>] [--ack <phase>] [same flags]
```

**This changes the running app.** It sends one command through an instrumented build: `set`, or `registry.write` for
`--layer registry` (the path is `<section>.<key>`). `--ops-file` holds a JSON list of `{ "path", "value" }` applied as one
atomic batch (not for the registry). The value is `--value` (strict JSON: `'"premium"'`, `3`, `true`, `'{"a":1}'`; text
that is not JSON is exit `2` with a hint), `--string` (text) or `--value-file` (JSON from a file or stdin, so a secret
never sits in argv, shell history or the lease record). A value that holds a `<redacted:...>` placeholder is refused
(`REDACTED_VALUE`): it is a masked field, not a real value.

Order of events: everything is validated offline first, then `--dry-run` prints the plan (host, layer, paths, each value
as `<type, N bytes>`, the hub op, the equivalent `setState` flow step, whether `BRIGHTTEST_HUB_TOKEN` is set) and exits `0`
with no lease, no device and no network. A value is shown in the plan only when no mask touches it and it did not come
from `--value-file`. Without `--dry-run` the command needs `BRIGHTTEST_HUB_TOKEN` (the value the app was built with),
then confirmation: pass `--yes`, or answer `y` at the prompt (stdin and stderr must be a terminal, otherwise exit `2`
asking for `--yes`). It then takes a command lease (`--wait` defaults to `0`), checks that the app publishes the agent
node (exit `3` if not), starts **its own** state-only hub (no net proxy: the app's network is not touched), waits up to
`--connect-timeout` (default `35s`, at most `2m`) for the app agent to connect (the app dials in every 0 to 31 s),
sends the one command (8 s ack limit), then stops the hub and releases the lease. Ctrl-C and SIGTERM end it the same way.
It never goes through `--studio`, never attaches to another hub, and sends no op other than `set`, `registry.write` and
`snapshot`; there is no restore, merge, callFunc or raw mode.

A value is never printed, except in the plan (`--dry-run` and the prompt) for an inline `--value` or `--string` that no mask
covers; use `--value-file` for secrets. Error text from the app is scrubbed of the value you wrote, but strings under 4
characters are not scrubbed. One audit line goes to stderr (also with `--json`):
`[brighttest] state set applied: host <ip>, layer global, path user.tier, value <string, 7 bytes>, ack applied, lease <id> as <agent>`. The lease purpose is
`state set <layer>:<path>` (the path only), so `brighttest device log` keeps the trace. `--json` writes `{"ok":true,
"op","layer","path"|"paths","ack","host"}`; an error is `{"error":{"code","message","data"}}`.
Exit `0` applied, `1` cancelled at the prompt or failed (ack timeout, agent unreachable or gone, hub failure, the app
refused the value), `2` usage or validation (placeholder, missing token, no terminal without `--yes`, `--studio`),
`3` app not instrumented, `75` device busy, `77` lease lost, `78` lease directory unusable, `130`/`143` interrupted (the
command may or may not have been applied).

## `brighttest state snapshot`

```text
state snapshot [--name <name>] [--layer <name>] [--out <file.json>] [--force] [--json]
               [--connect-timeout <dur>] [--host <ip>] [--ecp-port <n>] [--wait <dur>] [--as <agent>] [--purpose <text>]
```

Takes a named snapshot through the agent and prints the layers, masked like `state get` (sensitive keys and
`instrument.state.redact.paths` show as `<redacted:key>`) and capped at 128 KB after masking (`APP_STATE_TOO_LARGE`,
exit `1`, nothing truncated or written; narrow with `--layer`). It does not change the app, so there is no prompt. It
needs the same token, command lease, own hub and connect wait as `state set`. `--out <file>` also writes
`{ "v": 1, "name", "layers" }` (owner-only, masked, so not a full backup; Studio's fixture loader reads it, for example
under `fixtures/state/`). An existing file is refused unless `--force`; a symlink or directory is always refused. `--name`
defaults to `cli-<yyyymmdd-hhmmss>` (letters, digits, `_ - .`). The snapshot lives only for the command, so nothing can
be restored from it. Exit codes as `state set`.

## `brighttest issue`

```text
issue redact [<file>... | -] [-o <file|dir>] [--project <dir>] [--json]
issue check  [<file>... | -] [--project <dir>] [--json]
issue collect [--host <ip>] [--include <path>]... [--out <dir>] [--area <area>] [--project <dir>] [--json]
```

Prepares text for a public issue. Both run locally: files or stdin (`-`, the default) in, files or stdout out; no
network, no device, no lease. `redact` masks names, hosts, IPs, tokens, serials and personal paths with numbered
placeholders (one mapping across all inputs), writes to stdout for one input or to `-o` (a file, or a directory for
several), then checks what it wrote. `check` re-detects what a redaction would still change and lints the structure of
a [field report](/guide/reporting-issues) (missing required sections, empty Actual behavior, a severity outside
`blocker`/`high`/`medium`/`low`, no brighttest version); text with none of those headings is treated as an attachment
and not linted. Findings print as `file:line kind` on stderr and never include the matched value. It ends with
`fingerprint: bt-xxxxxxxx`, stable for the same area and first error line.

`collect` writes `<stagingDir>/issue/<YYYYMMDD-HHMMSS>/` (or `--out`) with `environment.json`, an `ISSUE.md` skeleton with
the Environment section filled in, `attachments/` and `redaction.json`. The environment block holds brighttest, Node
and OS versions, the engine flavours and versions, the names (never values) of the `BRIGHTTEST_*` and `ROKU_*`
variables that are set, the keys of `brighttest.json`, and file counts. Each `--include` file is redacted and copied
(text only, 1 MB each, 5 MB total, no line over 64 KB); an e2e failure bundle directory contributes `error.json`,
`log-tail.txt` and `net-refused.txt` only, never `tree.xml` or screenshots, and any other directory is refused.
`--host` adds the device model, firmware, class, ECP mode and developer mode from one device-info read (no lease, no
password, no serial; the address is never written). `redaction.json` has counts per kind and what was left out, never
a value. `collect` warns when `.brighttest/` is not in `.gitignore`, checks the whole folder before it exits, and
takes no network path except the `--host` read.

Exit `0` no findings (structure warnings alone do not fail), `1` findings (`redact` still writes its output so you can
fix the rest by hand; `collect` found something that survived redaction), `2` usage. `--json` prints `{ leaks: [{file,line,kind}], warnings, fingerprint, sections }`
(`redact` adds `summary`). Names to mask beyond the automatic ones go in `.brighttest/issue-deny.txt`, one per line.

## `brighttest mcp`

```text
mcp
```

Takes no arguments. Serves newline-delimited JSON-RPC 2.0 on stdin/stdout (logs on stderr), contract
`brighttest-mcp/v1`. The device comes only from `ROKU_HOST`, `ROKU_PASSWORD`, the project `.env` and the device cache.
Exit `0` on a clean end of input, `1` internal error, `2` usage. See [the MCP guide](/guide/mcp) for the tool list.

## `brighttest ts`

```
brighttest ts [--coverage] [--junit <file>] [--ts-lcov <file>] [--timeout <sec>] [--config <brighttest.json>] [-- <jest args>]
```

Runs the project's own Jest (TypeScript components) as a child process, on the project's own Node, from the project folder, and reports the result in brighttest's format. brighttest does not install, import or configure Jest: it resolves `jest` from the project folder (or runs `ts.command`) and adds `--json --outputFile <file>` (and, with `--coverage`, `--coverage --coverageDirectory <dir>`). The result comes only from that file and Jest's exit code.

It fails closed (exit `1`) when a test fails, a suite fails to run, the results file is missing, not valid JSON or disagrees with its own counts, no test ran (unless you pass `--passWithNoTests` to Jest), the run exceeds the timeout, or Jest exits non-zero after all tests passed (for example a coverage threshold).

| Flag | Meaning |
|---|---|
| `--coverage` | Also write Jest's `lcov.info` to `--ts-lcov` and print a "Coverage: TypeScript" table with its own "All files" total. It is never combined with the BrightScript table. The project's Jest config must write the `lcov` reporter |
| `--ts-lcov <file>` | TypeScript LCOV path (default `coverage/ts/lcov.info`); `SF:` paths inside the project are made relative to it |
| `--junit <file>` | JUnit XML with one `<testsuite name="brighttest.ts">` (property `brighttest.lane=ts`) |
| `--timeout <sec>` | Kill Jest after this many seconds (`ts.timeoutSec`, default 600) |
| `-- <jest args>` | Passed to Jest unchanged, after the lane's own flags |

Config (`brighttest.json`, block `ts`, all optional): `projectDir` (default: `rootDir` or its parent, whichever lists `jest` or holds a `roku-config.*` file), `node` (default `node` on `PATH`), `command` (replaces the whole Jest command, for example `["pnpm", "exec", "jest"]`), `jestConfig`, `args`, `timeoutSec`. An unknown key is an error. The `@roku-sdk/*` packages declare Node 24 or newer; with an older project Node, brighttest prints one note and still runs Jest.

**Exit:** `0` pass, `1` any failure, `2` usage or setup error (no project, Jest not found, `ts.node` not runnable, bad `ts` block), `3` `--coverage` and Jest wrote no `lcov.info` (a failure still gives `1`). Tested with a stand-in Jest and with Jest 30.5.2 on a plain TypeScript project (outside CI); not tried with `@roku-sdk/testing-library` or on a device. `--ts` on the headless lanes and `ts --device` are not available yet.

## `brighttest devices`

Discovers Rokus on the LAN (4 s) and lists them with model and address. In a terminal it then offers to save one: it asks
for the dev password (unless cached), checks the device answers, and caches it so later commands need no `--host`.
Exit 1 when the chosen device cannot be reached. It takes no lease (discovery is a single read).

## `brighttest device`

The [device lease](/guide/device-lease) commands.

```text
device status [--host <h>] [--json]
device watch [--host <h>] [--once|--json|--plain] [--interval 2s] [--for <dur>] [--tail <n>] [--all] [--no-probe]
device with [options] -- <cmd…>
device with --device any -- <cmd…>
device lock [--host <h>] [options] [--json]
device renew [--lease <token>]
device unlock [--lease <token>]
device unlock --force --host <h> --reason "…" [--kill]
device ask-release [--host <h>] [--as <agent>]
device reset [--host <ip[:pw]>] [options]
device hook
device log [--host <h>] [--tail <n>] [--json]
```

| Flag | Meaning |
|---|---|
| `--password <pw>` (`--pass`) | (`with`, `lock`, `reset`) dev password, else `ROKU_PASSWORD` or the cache |
| `--host <ip[:pw]>` | Device (else `ROKU_HOST`, the cached device). The child of `with` gets `ROKU_HOST`, `ROKU_PASSWORD`, `BRIGHTTEST_LEASE` |
| `--as <agent>`, `--purpose <text>` | Holder label and purpose (`BRIGHTTEST_AGENT`, `BRIGHTTEST_PURPOSE`) |
| `--wait <dur>` | Queue time (`BRIGHTTEST_LEASE_WAIT`, default 30m; `0` = fail if busy) |
| `--max <dur>` | Hard cap on the hold (default 60m; for `lock`, the session cap, default 45m); `with` stops the command at the cap (exit 77) |
| `--expect <dur>` | Expected hold, shown to waiters as an ETA |
| `--lease <token>` | (`with`, `renew`, `unlock`) use that session lease (same as `BRIGHTTEST_LEASE`) |
| `--idle <dur>` | (`lock`) session idle TTL (default 10m), renewed by every use |
| `--no-hygiene` | Skip the Home x2 press after acquiring |
| `--keepalive[=sec]` | (`with`) send an ECP `Fwd` every `<sec>` (default 240, min 60, `0` off) while the command runs |
| `--device any` | (`with`) first free device of `deviceLease.pool`; `lock` and the others reject it (exit 2) |
| `--ecp-port <n>` | ECP port (`ROKU_ECP_PORT`); part of the address lease key when not 8060 (the identity key ignores it) |
| `--force`, `--reason <text>`, `--kill` | (`unlock`) human override; `--reason` is required for a live holder, `--kill` also stops its processes. Audited |
| `--tail <n>`, `--json` | (`log`) last `n` audit lines, as JSON; `--json` also applies to `status` and `lock` |

Exit codes: the wrapped command's own code, `75` busy or wait timed out, `77` lease lost, expired or not held, `78` lease
directory unusable (`BRIGHTTEST_LEASE_DIR`, default `~/.brighttest/leases`), `2` usage. `device hook` always exits 0.
`device reset` exits 0 when Home is reached and 1 otherwise.

While a command waits, stderr shows `[brighttest lease] <host> is held by <agent> ... You are #N in queue.` once and then
every 30 s (details in the lease guide). `device reset` is described in [Resetting a stuck device](/guide/device-lease#resetting-a-stuck-device-device-reset).

## Environment variables

| Variable | Used by | Meaning |
|---|---|---|
| `ROKU_HOST`, `ROKU_PASSWORD` | all device commands | Device address and dev password |
| `ROKU_ECP_PORT` | e2e, device, doctor | ECP port (default 8060) |
| `ROKU_LOG_PORT` | e2e log capture | Console port for `assertLog` (default 8085) |
| `BRIGHTTEST_AGENT`, `BRIGHTTEST_PURPOSE` | lease | Holder label and purpose |
| `BRIGHTTEST_LEASE_WAIT` | lease | Default queue time |
| `BRIGHTTEST_LEASE_DIR` | lease | Lease directory (default `~/.brighttest/leases`) |
| `BRIGHTTEST_LEASE` | lease | A held lease token (session or inherited from `device with`) |
| `BRIGHTTEST_HOOK_TIMEOUT_MS` | `device hook` | Hook time budget in ms (default 4000) |
| `BRIGHTTEST_NO_LEASE=1` | lease | Same as `--no-lease`; never for agents |
| `BRIGHTTEST_LEASE_NO_FOREGROUND_CHECK=1` | lease | Turn off the foreground advisory |
| `BRIGHTTEST_ENGINES` | all lanes | `auto`, `patched`, `stock` or a package name (a package of the other engine kind picks the same flavor of this kind); wins over config |
| `BRIGHTTEST_BSC_MEMO=0` | headless lanes | Build with the stock brighterscript compiler. By default the build child preloads a memo of `Program.getFirstScopeForFile` (same output, about a third less build time on a project with hundreds of components); set `0` to rule it out when a build differs |
| `BRS_LAYOUT_SHORTCUTS_DISABLE=1` | headless scene lanes | Engine opt-out (`@ramonlobo/brs-node` 2.7.3-bt.7 and later): turn off the layout shortcuts, so writing a value a field already holds re-runs the layout like before. Rule it out when a layout looks stale |
| `BRS_RELEASE_DETACHED_DISABLE=1` | headless scene lanes | Engine opt-out (2.7.3-bt.7 and later): do not release detached nodes at the suite boundary (focus pointers, kept-alive list). The release only runs when `--leftovers` is not `off` |
| `BRS_RELEASE_GC_THRESHOLD=<n>` | headless scene lanes | Engine (2.7.3-bt.7 and later): garbage-collect at the suite boundary once this many observing nodes are alive; `0` never forces a collection (the release itself still runs) |
| `BRIGHTTEST_HUB_TOKEN` | instrument, e2e, mcp, studio | 32 hex hub token shared by the build and the hub |
| `BRIGHTTEST_DOCTOR_HUB_PROBE=1` | doctor | Opt in to the device-to-hub reach probe (needs `ROKU_PASSWORD`; replaces the dev channel) |
| `BRIGHTTEST_CACHE` | devices | Device cache path (default `~/.brighttest/devices.json`) |
| `BRIGHTTEST_STATE_DIR` | studio | Where Studio keeps its Perfetto record (default `~/.brighttest`) |
| `BRIGHTTEST_DEBUG` | studio | Extra Studio server diagnostics on stderr |
