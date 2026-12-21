# CLI reference

::: info At a glance
**What it is for:** every `brighttest` subcommand and flag, as `--help` prints them.

**You will:**
- find a command's synopsis and flags
- look up its exit codes
- check which environment variable it reads

**First command:** `npx brighttest --help`
:::

If this page and `--help` (or `bin/cli.js`) disagree, `--help` wins; please report the difference. Nothing here claims device verification: that is stated on each feature's page.

## Flag syntax

How values are passed.

- Durations (`--wait`, `--max`, `--expect`, `--idle`): `90s`, `10m`, `1h` or plain milliseconds.
- `--flag value` always works; most value flags also take `--flag=value`.
- Space form only: `--config`/`-c` and `--pass` (main lane); the `instrument` lease flags (`--wait`, `--max`, `--expect`, `--as`, `--purpose`); `--pass` for `e2e` and `studio`; `--textContains` for `e2e` (use `--text-contains=`).

## Test lanes: `brighttest [flags]`

Headless (default), coverage, device or cross-check runs.

```text
brighttest                                         headless on brs-node, runs @SGNode suites too
brighttest --no-sgnode                             headless, SceneGraph-off driver, skips @SGNode (faster); alias --skip-sgnode
brighttest --coverage [--lcov [path]]              headless with coverage and LCOV
brighttest --device --host <ip> --password <pw>    on a Roku, with coverage
brighttest --cross-check --host <ip> --password <pw>   headless plus device, diffed (fails on any divergence)
```

| Flag | Meaning |
|---|---|
| `-d`, `--device` | Run on a Roku (deploy, run Rooibos, report coverage) |
| `--device any` (`--device=any`, `-d any`) | First free device of `deviceLease.pool`, FIFO; `--host` wins ([pool](/guide/device-lease#a-pool-of-devices-device-any)) |
| `--coverage` / `--cross-check` / `--no-sgnode` | Headless coverage / headless vs device diff / skip `@SGNode` |
| `--ts-host` | Experimental, headless only: run the built RSG 2.0 TypeScript bundle next to the BrightScript app (exits 2 with `--device`, `--cross-check`, `--no-sgnode` or `--shards`) |
| `--ts` | Headless only: after the BrightScript lane run the project's Jest; second JUnit suite `brighttest.ts`; with `--coverage` two tables, each with its own total, none combined; exit is the worse of the two. Exits 2 with `--device`, `--cross-check`, `--shards` (use `brighttest ts`; `ts --device` comes later) |
| `--ts-lcov <file>` | With `--ts --coverage`: TypeScript LCOV (default `coverage/ts/lcov.info`); `--lcov` stays BrightScript only |
| `--host <ip>` (or `ip:pw`) | Else `ROKU_HOST`, project `.env`, device cache. Several cached and none chosen is an error, not a guess |
| `--password <pw>` (`--pass`) | Else `ROKU_PASSWORD`, the cache |
| `--lcov [path]` | LCOV (default `coverage/lcov.info`); `--coverage` and device lanes |
| `--junit <path>` | JUnit XML (headless lanes). An unwritable path exits 1 with a typed line |
| `--timeout <sec>` | Overall watchdog (headless 300 s, device 900 s) |
| `--shards <n\|auto>` | Headless: run the spec files in `n` engine processes at once and merge JUnit and LCOV (`auto` by CPUs and memory; `1` = normal); config `shards`, flag wins; with `--device`, `--cross-check` or `--net-record` exits 2. See [Sharding the headless lanes](#sharding-the-headless-lanes) |
| `--leftovers <off\|warn\|stop>` | Report (default `warn`), stop or ignore Timers, Animations and Tasks a suite leaves running; config `leftovers`, flag wins; patched engines only. See [Timers and leftovers](/writing-tests/timers-and-leftovers) |
| `--idle-timeout <sec>` | Abort after this long with no device output (default 120, `0` off; config `deviceIdleTimeout`, flag wins). See [troubleshooting](/guide/troubleshooting#device-run-aborted-no-device-output-for-ns-idle-watchdog) |
| `--net-record [file]` | Headless: pass requests to `instrument.net.upstreamHosts`, record a HAR (default `.brighttest/net/<run>.har`) |
| `--net-unmatched <fail\|passthrough>` | Headless: unmatched requests (`fail` is default when fixtures exist) |
| `--instrument` | Headless: `instrument.enabled: true` for one run (state agent; net only when configured). No value |
| `--wait <dur>` | Lease queue time (default 30m; `0` = fail if busy, exit 75) |
| `--as <agent>`, `--purpose <text>` | Lease holder and purpose (`BRIGHTTEST_AGENT`, `BRIGHTTEST_PURPOSE`) |
| `--no-lease` | Skip the lease (warns, audited; not for agents) |
| `-c`, `--config <path>` | Default `./brighttest.json` |
| `-v`, `--version` / `-h`, `--help` | Print and exit 0 |

::: warning Exit 2 combinations
The two net flags or `--instrument` with `--device` or `--cross-check` exit 2. `--instrument` with `--no-sgnode` on the default lane also exits 2.
:::

**Exit codes:** `0` all passed · `1` a failure (crashed test, device run with no result line, timeout, idle abort; also an unreadable `brighttest.json`) · `2` usage or engine-resolution error (a `--config` path that does not exist is ignored, defaults used) · `3` headless coverage: all tests passed but the coverage step failed, no LCOV ([details](/guide/troubleshooting#headless-coverage-says-coverage-step-failed)) · `75`, `77`, `78` [lease codes](/guide/device-lease#exit-codes). An unwritable `--junit` or `--lcov` path prints a typed line and makes a passing run exit 1; it never replaces a lease code.

- **Engines:** `BRIGHTTEST_ENGINES` (`auto|patched|stock|<package>`) or `engines` in `brighttest.json`; the environment wins. A package of the other engine kind picks the same flavor of this kind.
- **Coverage hit counts:** `--coverage` and device LCOV counts (`DA:`, `FNDA:`, `BRDA:`) are per component instance by default (1 each), not executions; percentages are unchanged from `@ramonlobo/rooibos-roku` 5.17.0-bt.6 (older builds can under-report else arms of else-if ladders in this mode). `coverageHitCounts` (`"first"` default, `"exact"`) in `brighttest.json` asks for per-execution counts at a large memory and time cost on hot code (a 256k-iteration loop: 304 s and 4.3 GB exact, 9 s and 0.4 GB deduped). Needs `@ramonlobo/rooibos-roku` 5.17.0-bt.4 or later; an older or stock engine warns, ignores it and keeps exact counts. Any other value is ignored with a warning.
### Sharding the headless lanes

`--shards 2` (or `"shards": 2`) runs the spec files in several engine processes at once; without it nothing changes. Files stay whole and are put in the order Rooibos runs their suites (by suite name), cut into contiguous groups balanced by earlier run times (`.brighttest/shard-times.json`) or, without them, by `@it` count. `auto` = min(CPUs, memory / about 1.8 GB (2.6 GB with `--coverage`) per engine, spec files, 8); at 1 it runs one process. Each shard is a full engine: the default heap budget is the machine's memory divided by the shard count, and an explicit `engineHeapMb` / `engineHeapBudgetMb` applies per shard. Output: shard 1 streams, the others follow in shard order, each section under its shard header, then merged totals. `--junit` is one merged file, `--coverage` one table and one LCOV (union of lines). Any failed shard exits `1`; a crashed shard is named, fails the JUnit and writes no LCOV; `3` and `2` keep their meaning. A spec that reads state an earlier spec leaves behind (Scene field, registry, file) fails when split from it: if a shard after the first fails, every spec runs again in one process and that run is the result (a failing build costs both runs); when it passes, the failures came from the split. Fix by making the spec set up its own state, `shardGroups` in `brighttest.json` (lists of spec globs kept in one shard, with everything that runs between their first and last match, for example `[["source/tests/Seed*.spec.bs", "source/tests/Needs*.spec.bs"]]`), or `--shards 1`.

- **Engine heap:** patched engines with per-isolate caps (patch BRS-28 in `@ramonlobo/brs-node`) give the app thread, the coverage task and each Task host their own cap, derived from memory (app thread 2048 to 4096 MB; 7.9 GB runner: 2048 MB with `--coverage`, 2483 MB without; 12 GB or more: 4096 MB; coverage task and Task hosts 1536 MB). `engineHeapBudgetMb` (`{ "app", "coverage", "task" }`, integer MB, at least 256, each optional) changes a role. `engineHeapMb` (integer MB, at least 256) sets one `--max-old-space-size` for every isolate and wins; it is also what other engines get (default min(8192, 3/4 of memory), floor 512; with `--coverage`, half of 3/4 of memory, at least 4096, at most 8192 and 3/4 of memory). The fast headless lane keeps the engine default unless `engineHeapMb` is set. Bad value: exit 2 (headless only). A `--max-old-space-size` in `NODE_OPTIONS` would override the per-isolate caps, so with a per-isolate plan it is removed from the engine's environment (other options stay) with one warning when it differs from the app cap; use `engineHeapMb` or `engineHeapBudgetMb` instead. `engineHeapBudgetMb` is validated only when it is used (ignored when `engineHeapMb` is set); a value above the machine's memory is used with one warning line.
- **Device header:** prints `building, deploying to <host>, and running…`, never the serial number.

## `brighttest init`

Scaffold `brighttest.json`, `source/tests/Example.spec.bs`, git-ignore entries and an npm `test` script. Existing files are kept unless `--force`.

```text
brighttest init [--force]
brighttest init --brownfield [--force] [--dry-run]
brighttest init --greenfield [--force]
```

| Flag | Meaning |
|---|---|
| `--brownfield` | App you will not edit: runs the [instrument census](/guide/instrument), writes the `instrument` block (`state.registrySections` from the census), adds `.brighttest/`, `*.bt-instrumented.zip`, `brighttest.json.bak` to `.gitignore`. No example spec or npm script. Merges an existing file (below); `--force` replaces the instrument block |
| `--dry-run` | Brownfield only (else exit 2): print the plan, write nothing |
| `--greenfield` | App built for brighttest: also copies `BTStore.brs`, `BTHttp.brs` into `source/brighttest/`, adds `BT_AGENT=false` to `bs_const`. `--force` refreshes only those templates. Not with `--brownfield` |

### Merging into an existing brighttest.json

`init --brownfield` checks the keys it sets (`rootDir`, `sourceGlobs`, `testsFilePattern`, `stagingDir`, `instrument.strict`, `instrument.exclude`, `instrument.state` with `registrySections`) and changes only what is needed.

| File state | Result |
|---|---|
| Valid and complete | Untouched (bytes, mtime); prints `brighttest.json: unchanged (valid)` |
| Key missing | Added with the detected default |
| Wrong type | Default (lists keep valid entries; `sourceGlobs` keeps `{src, dest}` objects; `strict: "true"` becomes `true`) |
| Right type, invalid content (e.g. duplicate `instrument.state.callable` name) | Kept, reported `needs attention: <key>: <message>`; still invalid until you fix it |
| Valid but differs from detection | Kept |
| Unknown keys | Kept, in order |
| Not valid JSON | Exit 1, nothing written |

A write prints `brighttest.json: updated (N changes)` and one `added|changed <key>: <old> -> <new>` line each, keeps `brighttest.json.bak`, and preserves indentation and LF/CRLF.

## `brighttest skills`

Install AI-agent skills ([Agent skills](/guide/agent-skills)).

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
| `--agent <a>` | `claude`, `cursor`, `agents`, `copilot`, `windsurf`, `cline`, `zed`, `agentskills`, `opencode`, `hermes`, `all`; omit to auto-detect |
| `--skill <name>` | One skill only |
| `--ref <ref>` | (`update`) branch or tag (default `main`) |
| `--skills-dir <d>` | (`agentskills`) root (default `.agents/skills`) |
| `-o`, `--out <dir>` | (`export`) default `./brighttest-skills` |
| `--no-safety` | (`install`, `update`) skip the safety block |
| `--no-agents` | (`install`, `update`, `uninstall`) skip subagents (`.claude/agents/<name>.md`) |
| `--with-hook` / `--with-mcp` | (`install`, claude) merge the lease guard hook into `.claude/settings.json` / the MCP server into `.mcp.json` |
| `--check` | Exit 1 if `skills/manifest.json` drifted from `skills/` (no writes; CI) |
| `-f`, `--force` | Overwrite files brighttest did not create |

## `brighttest instrument`

Build, verify or census a debug package ([Instrumented builds](/guide/instrument)).

```text
instrument build [--out <zip>] [--strict | --no-strict] [--from <dir|zip>] [--fail-on-bsc-errors] [--net] [--verbose] [--sideload [--reuse] --host <ip>] [--config <path>]
instrument verify <zip|dir>
instrument census [--json] [--out <dir>] [--config <path>]
```

| Flag | Meaning |
|---|---|
| `-o`, `--out <zip>` | Default `<stagingDir>/instrument/app.bt-instrumented.zip`; written only after every check passed |
| `--from <dir\|zip>` | Instrument a built package ([own build step](/guide/instrument#apps-with-their-own-build-step-from)). Dir needs `manifest` plus `source/` or `components/`; zip unpacks to temp with path and size checks; input never written |
| `--net` | Bake `BRIGHTTEST_HUB_TOKEN` (32 hex); exit 1 if unset or malformed |
| `--strict` / `--no-strict` | Exit 4 if something could not be instrumented / override config |
| `--fail-on-bsc-errors` | Fail on every bsc error. Default: only `BT9xxx` and parse errors fail; others warn with a per-code histogram and a `diagnosticFilters` line ([bsc diagnostics](/guide/instrument#bsc-diagnostics-and-diagnosticfilters)) |
| `--verbose` | Every informational entry and bsc warning |
| `--sideload` | Install after the build, under the lease (needs `--host`; password `ROKU_PASSWORD`). Retries once after Delete |
| `--reuse` | With `--sideload`: install the newest stored build instead of rebuilding (tip below) |
| `--host <ip>` | `--sideload` device, never guessed from the cache |
| `--wait`, `--max`, `--expect <dur>`, `--as <name>`, `--purpose <text>` | Lease options |
| `-c`, `--config <p>` | `brighttest.json` |
| `--json`, `--out <dir>` | (`census`) JSON; write report files |

::: tip In --help, not yet in the full reference page
`--reuse` skips the rebuild when the source fingerprint, flags and hub token are unchanged; it rebuilds only after your own code changes. Not with `--from`.
:::

**Exit codes:** `0` ok · `1` build failure (with `--sideload` also auth, TCP-80, installer) · `2` usage · `3` (`verify`) markers found · `4` strict failure · `75/77/78` lease.

## `brighttest e2e`

On-device UI flows ([flows](/e2e/flows), [authoring](/e2e/authoring), [scaling and CI](/e2e/scaling)).

```text
e2e run <flow…>        run *.e2e.yaml files (or directories of them)
e2e inspect [selector] dump the live tree, or detail one node
e2e record [-o file]   interactively drive the device and scaffold a flow
e2e lint <flow…>       warn about selectors that cannot match
e2e stamp <src> -o <d> copy a project, injecting ids onto un-annotated nodes
e2e screens check [path…] validate screen maps offline (default flows/screens/; --json)
e2e screens check --host <ip> one read-only tree read under the device lease: which map's name matches the screen, which refs do not resolve
e2e screens learn [--name <n>] capture a draft screen map from the device with arrow keys (see below)
```

| Flag | For | Meaning |
|---|---|---|
| `--host <ip[:pw][,…]>` | device actions | Else `ROKU_HOST` (shell, then `.env`), then the one cached device (several, none chosen: error). Several hosts shard flows in parallel; `ip:pw` per device |
| `--ecp-port <n>` | all | `ROKU_ECP_PORT`, default 8060; for stubs and fakes |
| `--password <pw>` (`--pass`) | all | Or `ROKU_PASSWORD`; screenshots need it |
| `--app <id>` | run, inspect, record | Default `dev`; also the flow's `appId` |
| `--content-id <a,b,…>`, `--media-type <t>` | run | Deep-link matrix: each flow once per id, with its media type |
| `--timeout <sec>` | run | Per-assertion wait (default 10) |
| `--screenshots <dir>` | run | Default `<stagingDir>/e2e/screenshots` |
| `--screenshots-mode <all\|failure\|off>` | run | Default per step |
| `--video [mp4\|gif]` | run | Video from screenshots (needs ffmpeg) |
| `--reset-device` | run | Per host: Delete, Home, check launch; drop a host failing twice |
| `--no-hygiene` | run | Skip Home x2 after the lease |
| `--fail-on-skip` | run | Exit 1 on a `requires:` skip |
| `--save-learned` | run | Write draft screen maps from the run's focus moves (drafts only, never overwrites; default off) |
| `--junit <file>` | run | One suite per flow file; exit codes unchanged, except an unwritable path exits 1 with a typed line |
| `-o`, `--out <file>` | record, inspect, stamp | Scaffold, appended assertion or stamped copy |
| `--no-enter-at-prompt` | record | Enter at the `t` or `p` prompt only ends the answer; no Select is sent to the device (default: an empty answer's Enter is also sent as Select) |
| `--id`, `--subtype`, `--text`, `--text-contains` (`--textContains`), `--uri`, `--index <n>`, `--focused` | inspect | Narrow to one node (AND); prints fields and suggested assertions |
| `--assert <visible\|text\|focused\|gone\|field>` | inspect | With `--out`, assertion to append (default `visible`) |
| `--field <name>` | inspect | With `--assert field` |
| `--wait <dur>`, `--as <agent>`, `--purpose <text>` | device actions | Lease options (wait is per device) |
| `--no-lease` | device actions | Skip the lease (warns, audited; not for agents) |

::: warning Unknown flags are silent
`e2e` ignores unknown flags without a message. Check spelling.
:::

**Exit codes (`run`):** `0` passed · `1` a flow failed (also `--fail-on-skip` with a skip, no flow ran, or an unwritable `--junit` path) · `2` usage or device setup · `75`, `77`, `78` [lease](/guide/device-lease#exit-codes). `lint` exits 0 with warnings.

### `e2e screens check`

For a walkthrough see the [screen maps guide](/e2e/screen-maps).

`e2e screens check [<file|dir>…] [--json] [--host <ip>]`. Without `--host` it is offline (no device, no lease): it
validates every map under the paths given, default `flows/screens/` (the `e2e.screens` setting is not read; a folder
named `screens` must be given as `./screens`). Findings print as `<file>#<pointer>: <severity> <rule>: <message>`;
`--json` prints `{ ok, maps, errors, warnings }`. Exit 0 valid, 2 usage or a missing path, 3 invalid or unreadable map
or a directory with no maps. `e2e.screens` in `brighttest.json` is a path or list of paths (folders or `.screen.json`
files, relative to the project root, inside it); unset means no maps; a wrong type or empty entry stops `e2e run` with exit 2
(`e2e.screens must be a path or a list of paths (got ...)`, `e2e.screens[<i>] must be a non-empty path string (got ...)`).
A flow narrows the library with `config.screens` (`[]` turns maps off). How runs use maps: [flows](/e2e/flows#screen-maps).

### `e2e screens learn` and `e2e screens check --host`

`e2e screens learn [--name <n>] [--via <flow>]` captures a draft map from the device with **arrow keys only** (lease taken, no Home
presses; refuses when the app is not in front, a dialog is up or nothing is focused; asks `[y/N]` or needs `--yes`;
`--dry-run` presses nothing; `--max-presses` (default 150), `--keys` (arrows only) and `--inner-cap` tune the run; never overwrites without `--force`; Ctrl-C writes the partial draft; the draft says `complete: true` only when the run exhausted with no focusable node unreached and all four arrows tried; `--update <file>`
prints a diff and writes only with `--force`). Without `--name` the map is named after the screen's outer node id (a name
that is not valid, or one already used in the target or another `e2e.screens` folder, is refused before pressing; with `--force`
the second case only warns, as does `--dry-run`; `--update` without `--name` uses the name in the file; an identical `match`
rule (present, absent, focus-within) in another map warns after the run). The run ends by walking focus back to
where it started within the same press budget and prints `returned to start: yes|no|skipped` (a failed or skipped return changes
neither the exit code nor `complete`; Ctrl-C during the walk still exits 130; a press that leaves the screen is undone once). `e2e screens check --host <ip>` reads the tree once and reports the
map whose name matches the screen and its unresolved refs. `--via <flow>` runs that flow first, under the same lease (Home first, as `e2e run`), to reach
the screen: one question covers the flow and the arrow keys (`--yes` skips it, and is needed without a terminal), the flow's keys are its own, the capture
still presses arrows only, net, state and log steps are refused, a failing step exits 1 with no draft, an unmet `requires:` exits 2, and `--dry-run --via` runs the flow and
presses no exploration key (see [screen maps](/e2e/screen-maps#reach-the-screen-with-a-flow-via)). Exit: 0 ok, 1 error or abnormal stop, 2 usage or refusal,
3 invalid, 75 busy, 130 Ctrl-C.

## `brighttest studio`

Local web app mirroring a device ([Studio guide](/guide/studio)). Takes the [device lease](/guide/device-lease#studio) while in use.

```text
studio --host <ip> [--port 8700] [--app dev] [--as <agent>] [--flows-dir flows] [--open]
studio --host                    # no value: pick from cached + discovered devices
studio --simulator [--port 8700] [--flows-dir flows] [--open]
studio [--feed <device>]               # capture device for this run (name or index:<n>)
studio --feed-list                      # print capture device names and exit
```

| Flag | Meaning |
|---|---|
| `--host` / `--password` (`--pass`) | Or `ROKU_HOST` / `ROKU_PASSWORD`. `--host` with no value: numbered picker of cached + discovered devices (about 3 s), last entry starts with no device; no terminal = no device; exit 2 with `--simulator` |
| `--port <n>` | Default 8700; if busy and not given, first free of 8701-8709; an explicit busy `--port` fails |
| `--app <id>` / `--flows-dir <dir>` | Default `dev` / `./flows` |
| `--as <agent>` | Lease holder label (tip below) |
| `-o`, `--open` | Open the browser |
| `--feed <device>` | Capture device for this run (the name `--feed-list` prints, any case, or `index:<n>`, remembered and looked up again at each start); overrides `studio.feed.device`, not saved; a bad value exits 2 |
| `--feed-list` | Print capture device names, one per line, and exit 0 (no `--host`, lease or Roku call); with no ffmpeg the list is empty and a note goes to stderr |
| `--simulator` | Local brs-node simulator, state-only ([Simulator target](/guide/studio#simulator-target-no-device)). Auto engine (the patched engine when installed, else the stock `brs-node`, a brighttest dependency) unless `engines.brsNode` or `BRIGHTTEST_ENGINES`. No value; exit 2 with `--host` or a pool; ignores `--password` |

Exit codes: 2 usage or UI not built, 1 other failures.

::: tip In --help, not yet in the full reference page
`--as <agent>` labels this Studio's lease (or `BRIGHTTEST_AGENT`), e.g. `dev#2`, `qa:run-123`. `--help` also discourages `--password` (visible in the process list); use `ROKU_PASSWORD`.
:::

## `brighttest builds`

The build history store ([Builds](/guide/builds): store, retention, Studio Builds page).

```text
builds list [--json] [--all] [--kind store|instrumented] [--tag <t>] [--pinned]
builds show <id|prefix> [--json]
builds add <zip> [--label <text>] [--note <text>] [--tag <t>]... [--json]
builds install <id|prefix|zip> | --latest [--host <ip>] [--wait <dur>] [--as <agent>] [--purpose <text>] [--allow-token-mismatch] [--json]
builds pin|unpin <id>     builds edit <id> [--label ..] [--note ..] [--tag ..] [--untag ..]
builds rm <id> [--force]  builds prune [--dry-run] [--json]
```

- Store: project `.brighttest/builds`, or `BRIGHTTEST_BUILDS_DIR` / `--builds-dir`. Id: `b` plus 12 hex; any unique 4+ character prefix.
- `install --latest` re-installs the newest `instrument build` output; a zip is added to the store first.
- Host only from `--host` or `ROKU_HOST` (shell or `.env`), never the cache. Install takes the [device lease](/guide/device-lease).

**Exit codes:** 0 ok · 1 failed (install, pinned `rm`) · 2 usage, no host, unknown or ambiguous id · 5 package rejected (invalid, unsafe, no manifest, blob missing or corrupt) · 75 lease busy · 77 store unusable or lease lost · 78 configuration error.

::: tip In --help, not yet in the full reference page
`--allow-token-mismatch`: an instrumented build whose hub token differs from `BRIGHTTEST_HUB_TOKEN` (shell or `.env`), or with that unset, stops with `TOKEN_MISMATCH` (exit 2) unless you pass it. Only the enum prints, never a token. `--help` also lists `--config <path>` and says `--builds-dir` must be absolute.
:::

## `brighttest net convert`

HAR to rules ([network faults](/guide/net-faults)).

```text
net convert <file.har> [-o <rules.json>]
```

Rule ids `har-1..n`; stdout without `-o`; redacted values stay redacted. Exit 1 for unreadable or non-HAR input.

## `brighttest net token`

Keep the hub token per package.

```text
net token --ensure
```

1. `instrument build --net` stores its token in `.brighttest/hub-tokens/<package-sha256>.json` (mode 0600; token, hash, timestamp only).
2. `--ensure` reuses the latest build's token, or generates and stores one.
3. It prints the file path, package hash prefix (12 hex) and `created` or `reused`, never the token. Load it with the `export` line it prints.

No-op when `BRIGHTTEST_HUB_TOKEN` is set. Exit 2 without `--ensure`.

## `brighttest net capture`

Watch an app's live traffic from a device.

```text
net capture [--duration <dur>] [--out <file.ndjson>] [--har <file.har>] [--method <m>] [--url <glob>] [--status <code>]
            [--json] [--quiet] [--host <ip>] [--ecp-port <n>] [--wait <dur>] [--as <agent>] [--purpose <text>] [-- <command…>]
```

A bounded, foreground owner of the instrument hub: takes the [device lease](/guide/device-lease), serves the hub with a net proxy, prints one line per request, writes a redacted log on stop.

1. `--duration` (default `120s`) needs a unit (`60s`, `2m`, `500ms`; a bare number is refused, exit 2) and is capped by `deviceLease.sessionMax` and by `deviceLease.maxHold` less 10 seconds; Ctrl-C or SIGTERM also stops it.
2. `--out` is NDJSON (default `<stagingDir>/net/capture-<yyyymmdd-hhmmss>.ndjson`): `id`, `method`, `url`, `host`, `path`, `status`, `ms`, `bytes`, `source`, `mocked`, `rule`, `error`, `headers`. Never bodies; written as each request completes, so it keeps every request.
3. `--har` also writes a HAR of passthrough requests (for [`net convert`](#brighttest-net-convert)). The HAR keeps bodies as the other HAR writers do, with only `instrument.net.redact` `bodyKeys` and `jsonPaths` applied (`password=hunter2` stays unless a rule covers it); a warning prints when `--har` runs with none set. Over the recording cap: no HAR, exit 1.
4. `--method`, `--url` (glob) and `--status` filter only what is printed; the files keep everything. `--json` prints one row per line; `--quiet` prints none.
5. The NDJSON and printed lines are always masked (sensitive headers, query values, `instrument.net.redact`, URL userinfo); no raw mode. Printed lines also mask URL fragment parameters (`#access_token=…`, `#/route?token=…`) and URLs in error text; the NDJSON file keeps the fragment.
6. `-- <command…>` runs the command under the same lease (`BRIGHTTEST_LEASE`), ends the capture when it exits and returns its exit code (`ROKU_HOST`, and `ROKU_ECP_PORT` with `--ecp-port`, are set for it). The command's whole process group is ended whenever the capture stops; when `--duration` ends first the exit code is `1`. An `e2e run` wrapped this way starts no hub of its own (the child sees an environment variable marking the capture); flows with net or state steps fail up front. Other commands that start a hub (Studio, an MCP session's net window) still conflict with a capture on the same port. On Windows the command and its children are ended with `taskkill`, best effort, and the exit code after Ctrl-C is not 143.
7. Rows go to stdout; hints and the summary go to stderr. After 35 seconds with no app contact it says so.

Refuses (exit 2, before the lease) without `BRIGHTTEST_HUB_TOKEN` ([`net token`](#brighttest-net-token)) or with an empty `instrument.net.upstreamHosts`. `--wait` defaults to `0`: busy exits `75`.

The capture's own refusals start with the code (argument-parser and lease errors keep their `[brighttest net]` and `[brighttest lease]` form): `USAGE`, `NO_HUB_TOKEN`, `NET_CONFIG`, `NO_UPSTREAM_HOSTS` or `HUB_CONFIG`.

After it stops, relaunch the app: it may keep its capture settings until it is relaunched. The hub address is baked into the build, so a build made on one LAN is unreachable from a device on another network.

Exit codes: `0` normal end (the command's code with `--`), `1` hub or file failure or the time limit stopping the command, `2` usage or config, `75` busy, `77` lease lost, `78` lease directory unusable.

## `brighttest net list` and `brighttest net show`

Read a capture offline (no device, lease or token).

```text
net list <file> [--method <m>] [--url <glob>] [--status <code>] [--limit <n>] [--json]
net show <file> <row> [--json]
```

1. `<file>` is the NDJSON from [`net capture --out`](#brighttest-net-capture), or a HAR (`net capture --har`, `recordHttp`, `--net-record`).
2. `net list` prints the last `--limit` rows (default 100) matching `--method`, `--url` (glob over `scheme://host/path`; use a host glob such as `**api.example.test**` to filter by host) and `--status`, one line each starting with the row id; `--json` prints one row per line.
3. `net show` prints one row and its request headers by the id `net list` shows (the capture's request id for NDJSON; 1, 2, 3 in file order for a HAR).
4. Rows are masked again when read (URL userinfo, sensitive headers, query values, URL fragment parameters and URLs in error text); a masked value stays masked. No raw mode.
5. Bodies are never printed: an NDJSON row with a body is refused, a HAR's bodies are ignored.

Exit codes: `0` ok, `1` unreadable file, unknown shape, bodies, or no such row, `2` usage.

### `net list --studio`

```text
net list --studio [--studio-url <url>] [--method <m>] [--url <glob>] [--status <code>] [--limit <n>] [--json]
                  [--host <ip>] [--ecp-port <n>]
```

- Reads live rows from the [Studio](/guide/studio#read-studio-s-state-and-traffic-from-the-cli) on this machine that holds the device. No file, lease or token; GET requests only; nothing started.
- No bodies. Masked by Studio and again here (project `instrument.net.redact`), including URL fragment parameters and URLs in error text. Filters apply here; `--limit` is 1 to 500; the default is the newest 100 rows (with filters, the newest 100 matches). No raw mode.
- Stderr header: `via Studio :8700, 37 of 412 requests, hellos agent 1 / net 3`; a hint when `netHellos` is `0`. Over 128 KB: `NET_OUTPUT_TOO_LARGE`, exit `1`.
- `--studio-url` (`http://127.0.0.1:<port>`, `localhost` or `[::1]`) implies `--studio`. Not with a file, `--wait`, `--as` or `--purpose`, and only on `net list` (exit `2`).
- Extra exit codes: `69` no Studio holds the device (free, simulator Studio, or yielded; run without `--studio`), `75` held by a non-Studio (holder named) or lost, `78` lease dir, `1` Studio unreachable or no hub.

## `brighttest assess`

Read-only, offline project assessment ([Assess a project](/guide/assess)).

```text
assess [<dir>] [--json] [--out <dir>] [-c|--config <config>]
```

- `<dir>` defaults to the current directory. `--json` prints `brighttest-assess/v1`.
- `--out <dir>` also writes `assess.json`, `assess.md`, `census.json`, `census.md` (refused inside `source/` or `components/`).
- **Exit codes:** `0` report produced (findings never change it) · `1` internal · `2` usage, missing `<dir>`, bad config or refused `--out`.

## `brighttest features`

Graph, check and render; driven by the `mapping-a-roku-app` skill ([Map the app](/guide/feature-tree#mapping-with-an-agent)).

### features graph

```text
features graph [<dir>] [--out <dir>] [--json] [-c|--config <config>]
```

Read-only, offline. Writes `graph.json` (`brighttest-feature-graph/v1`) to `<stagingDir>/features/` (default `.brighttest/features/`) or `--out`, with a summary; `--json` prints the graph. **Exit:** `0` produced · `1` internal · `2` usage (missing `<dir>`, bad config, `--out` inside `source/` or `components/`). See [Map the app](/guide/feature-tree).

### features check

```text
features check [<tree.json>] [--graph <graph.json>] [--json] [--partial]
```

Read-only. Validates a `brighttest-feature-tree/v1` tree with rules V1 to V9: shape and caps, binding to this graph, each file in one feature or `ignored`, component with its XML, ids, testability overrides, proposed tests, plain text, recommended path.

- `<tree.json>` defaults to `<stagingDir>/features/tree.json`; `--graph` to the `graph.json` beside it. `--partial` allows unassigned files.
- `--json`: `{ ok, errors, warnings, findings[{severity, rule, code, pointer, message}] }`.
- **Exit:** `0` valid (warnings ok) · `1` internal · `2` usage or unreadable input · `3` invalid or stale.

### features render

```text
features render [<tree.json>] [--graph <graph.json>] [--out <file.html>] [--auto] [--junit <file>]... [--lcov <file>]...
```

Validates like `check`, then writes one self-contained `report.html` (default beside the tree).

- `--auto` renders the generated skeleton tree (no agent); not with `<tree.json>`.
- Run from the project root: the CI checklist and "code changed since the graph" banner read the current directory.
- **Exit:** `0` written · `1` internal · `2` usage, unreadable input or `--out` refused (inside `source/` or `components/`) · `3` invalid or stale (nothing written).

::: details Run evidence: `--junit` and `--lcov` (repeatable)
- JUnit must come from brighttest (cases map to specs by `@suite` title) or carry `file` attributes. Passing cases mark a spec's nodes `ran-headless`.
- `ran-device` only from a JUnit marked `brighttest.lane=device` (per suite) or the e2e suite name; `--device --junit` writes that marker. E2e flows are not graph spec nodes.
- LCOV shows `executed (lcov N% of M lines)` and no level (it has no lane). See [run evidence](/guide/feature-tree#run-evidence-from-junit-and-lcov).
:::

## `brighttest setup`

Make a Roku the project default.

```text
setup [--host <ip>] [--write | --print] [--shell bash|zsh|fish|sh|powershell|cmd|all]
      [--env-file <path>] [--ecp-port <n>] [--force] [--json]
```

1. Without `--host`, discovers Rokus (several with no terminal: exit 2 and the list).
2. Checks it like `doctor` (device info only: no lease, password or keypress).
3. Asks before writing `ROKU_HOST=<ip>` to the project `.env`. `--write` saves without asking; `--print` never writes; no terminal without `--write` never writes. Other lines (e.g. `ROKU_PASSWORD`) are kept.
4. Adds `.env` to `.gitignore` in a git work tree.
5. Prints export lines for bash/zsh/sh, fish, PowerShell, cmd (`--shell` picks one). Never edits a shell profile or runs `setx`.

- Never asks for, stores or prints the dev password; `--host ip:pw` and lists exit 2. It reports whether one is known and from where (set `ROKU_PASSWORD` or run `brighttest devices`).
- Warns when a differing shell `ROKU_HOST` overrides `.env`. `--force` writes even if a check fails.
- `--json`: `host`, `name`, `model`, `firmware`, `checks[]`, `passwordKnown`, `passwordSource`, `wrote`, `gitignore`, `lines`; no serial, password or token. Agents: `brighttest setup --host <ip> --write --json`.
- **Exit:** `0` done · `1` check failed (nothing written) · `2` usage or no host.

## `brighttest doctor`

Device capability check with the exact fix ([troubleshooting](/guide/troubleshooting#brighttest-doctor-is-the-device-ready)).

```text
doctor [--host <ip>] [--ecp-port <n>] [--json] [--show-serial]
doctor --engines [--json]
```

- Reads device-info only: no password, lease or keypresses. Serial hidden unless `--show-serial`.
- `--engines` probes the resolved brs-node; no device.
- **Exit:** `0` all passed · `1` a check failed or unreachable (`--engines`: probe failed or disagrees with package metadata) · `2` usage.

::: warning Several cached devices: pages disagree
The test lanes above treat several cached devices with none chosen as an error. The [troubleshooting page](/guide/troubleshooting#brighttest-doctor-is-the-device-ready) says `doctor` warns and uses the last cached one. Pass `--host` to be sure.
:::

## `brighttest state get`

Read the app's published state over ECP, masked and capped, then exit ([app state](/e2e/app-state#reading-it)).

```text
state get [--layer <global|scene|focus>] [--path <dotted.path>] [--json]
          [--host <ip>] [--ecp-port <n>] [--wait <dur>] [--as <agent>] [--purpose <text>]
```

- No launch, Home press, hub or token. Takes a command lease for one read; `--wait` defaults to `0` (busy: exit `75`, holder on stderr).
- Needs an instrumented build. Masked like MCP `app_state_get` (sensitive keys and `instrument.state.redact.paths` show as `<redacted:key>`); capped at 128 KB.
- Human: header on stderr, indented JSON on stdout. `--json`: one line; errors as `{"error":{"code","message","data"}}`.
- **Exit:** `0` ok · `1` read failed · `2` usage · `3` state not published · `75` busy · `77` lease lost · `78` lease dir.

### `state get --studio`

```text
state get --studio [--studio-url <url>] [--layer <name>] [--path <dotted.path>] [--json] [--host <ip>] [--ecp-port <n>]
```

- Reads through the [Studio](/guide/studio#read-studio-s-state-and-traffic-from-the-cli) on this machine that already holds the device (a plain `state get` would exit `75`). No lease, no device traffic of its own.
- Finds Studio from the device's lease record (purpose `studio :<port>`; plain `studio` probes ports 8700 to 8709), confirms with `GET /api/lease`, reads `GET /api/state?fresh=1`.
- `--studio-url` (`http://127.0.0.1:<port>`, `localhost` or `[::1]`) skips the lease record and implies `--studio`; `--host` is optional but must match when given. Give `--host` the same way Studio was started (a hostname and an IP address for one device can show as "holds another device").
- Masked by Studio and again here (`instrument.state.redact.paths`), narrowed and capped at 128 KB. `--json` adds `via: "studio"`, `studio` and `treeAgeMs`; `seq` is `null`. Agent node only: a legacy `__bt_state` app gives exit `3`.
- `--wait`, `--as` and `--purpose` are refused (exit `2`).
- Extra exit codes: `69` no Studio holds the device (free, simulator Studio, or yielded), `75` held by a non-Studio or lost, `1` Studio unreachable, no hub (`STUDIO_NO_HUB`) or a failed agent read.

## `brighttest state set`

**Changes the running app** through an instrumented build: one `set` (or `registry.write` for `--layer registry`, path `<section>.<key>`), or an atomic `--ops-file` batch ([app state](/e2e/app-state#change-state-from-the-command-line)).

```text
state set --path <dotted.path> (--value <json> | --string <text> | --value-file <file|->)
          [--layer <global|scene|node|m|registry>] [--node <id>] [--ack <applied|reflected>]
          [--dry-run] [--yes] [--json] [--connect-timeout <dur>]
          [--host <ip>] [--ecp-port <n>] [--wait <dur>] [--as <agent>] [--purpose <text>]
state set --ops-file <file|-> [--layer <name>] [--node <id>] [--ack <phase>] [same flags]
```

- `--value` is strict JSON; text that is not JSON is exit `2` (use `--string`). `--value-file` reads JSON from a file or stdin so a secret never sits in argv. A `<redacted:...>` placeholder is refused (`REDACTED_VALUE`).
- Validated offline first. `--dry-run` prints the plan (host, layer, paths, value types and sizes, hub op, the `setState` step) and exits `0`: no lease, no device, no network. A value is shown only when no mask touches it and it did not come from `--value-file`.
- Needs `BRIGHTTEST_HUB_TOKEN`, then confirmation: `--yes` or `y` at the prompt (a terminal is required, else exit `2`). Then a command lease (`--wait` defaults to `0`), the agent-node check (exit `3`), its own state-only hub (no net proxy), a wait of up to `--connect-timeout` (default `35s`, at most `2m`; the app dials in every 0 to 31 s) for the app agent, one command (8 s ack limit), then hub stopped and lease released. Ctrl-C and SIGTERM end it the same way.
- Never through `--studio`, never another hub, only `set`, `registry.write` and `snapshot`; no restore, merge, callFunc or raw mode.
- A value is never printed, except in the plan for an inline `--value` or `--string` no mask covers; use `--value-file` for secrets. Agent error text is scrubbed of it, except strings under 4 characters. One audit line on stderr: `state set applied: host, layer, path, value <type, N bytes>, ack, lease, agent`. Lease purpose: `state set <layer>:<path>` (path only; see `device log`). `--json`: `{"ok":true,"op","layer","path"|"paths","ack","host"}`.
- Exit `0` applied, `1` cancelled or failed, `2` usage or validation, `3` not instrumented, `75` busy, `77` lease lost, `78` lease directory, `130`/`143` interrupted (may or may not have applied).

## `brighttest state snapshot`

```text
state snapshot [--name <name>] [--layer <name>] [--out <file.json>] [--force] [--json]
               [--connect-timeout <dur>] [--host <ip>] [--ecp-port <n>] [--wait <dur>] [--as <agent>] [--purpose <text>]
```

- Takes a named snapshot and prints the layers masked like `state get`, capped at 128 KB after masking (`APP_STATE_TOO_LARGE`, exit `1`, nothing written; narrow with `--layer`). No prompt: the app is not changed. Same token, lease, own hub and connect wait as `state set`.
- `--out <file>` writes `{ "v": 1, "name", "layers" }` (owner-only, masked, not a full backup; Studio's fixture loader reads it, for example under `fixtures/state/`). An existing file is refused unless `--force`; a symlink or directory is always refused. `--name` defaults to `cli-<yyyymmdd-hhmmss>`.
- The snapshot lives only for the command: there is nothing to restore. Exit codes as `state set`.

## `brighttest issue`

Prepare text for a public issue. Local only: files or stdin (`-`, default) in, files or stdout out; no network, device or lease.

```text
issue redact [<file>... | -] [-o <file|dir>] [--project <dir>] [--json]
issue check  [<file>... | -] [--project <dir>] [--json]
issue collect [--host <ip>] [--include <path>]... [--out <dir>] [--area <area>] [--project <dir>] [--json]
```

- **`redact`** masks names, hosts, IPs, tokens, serials and personal paths with numbered placeholders (one mapping for all inputs). Writes stdout (one input) or `-o` (file, or directory for several), then checks it.
- **`check`** re-detects what redaction would still change and lints a [field report](/guide/reporting-issues): missing required sections, empty Actual behavior, severity outside `blocker`/`high`/`medium`/`low`, no brighttest version. Text without those headings is an attachment, not linted.
- Findings print on stderr as `file:line kind`, never the value, ending `fingerprint: bt-xxxxxxxx` (stable per area and first error line).
- Extra names to mask: `.brighttest/issue-deny.txt`, one per line.

### collect

Writes `<stagingDir>/issue/<YYYYMMDD-HHMMSS>/` (or `--out`):

- `environment.json`: brighttest, Node, OS, engine flavours and versions; names (never values) of set `BRIGHTTEST_*`/`ROKU_*` variables; `brighttest.json` keys; file counts.
- `ISSUE.md` skeleton with Environment filled in.
- `attachments/`: each `--include`, redacted (text only, 1 MB each, 5 MB total, no line over 64 KB). An e2e failure bundle gives only `error.json`, `log-tail.txt`, `net-refused.txt` (never `tree.xml` or screenshots); other directories are refused.
- `redaction.json`: counts per kind and what was left out, never a value.

`--host` adds model, firmware, class, ECP mode and developer mode from one device-info read (no lease, password or serial; address never written), its only network path. Warns if `.brighttest/` is not git-ignored; checks the folder before exiting.

**Exit:** `0` no findings (structure warnings don't fail) · `1` findings (`redact` still writes; `collect` found a survivor) · `2` usage. `--json`: `{ leaks: [{file,line,kind}], warnings, fingerprint, sections }` (`redact` adds `summary`).

## `brighttest mcp`

MCP stdio server ([MCP guide](/guide/mcp) for tools).

```text
mcp
```

No arguments. Newline-delimited JSON-RPC 2.0 on stdin/stdout (logs on stderr), contract `brighttest-mcp/v1`. Device only from `ROKU_HOST`, `ROKU_PASSWORD`, project `.env`, device cache. **Exit:** `0` clean end of input · `1` internal · `2` usage.

## `brighttest ts`

`brighttest ts [--coverage] [--junit <file>] [--ts-lcov <file>] [--timeout <sec>] [--config <brighttest.json>] [-- <jest args>]`

Runs the project's own Jest as a child process (project's Node, project folder) with `--json --outputFile` added (and `--coverage --coverageDirectory` with `--coverage`); the result comes from that file and Jest's exit code. Fails closed: a failed test, a suite that failed to run, a missing or unreadable results file, no tests (unless `--passWithNoTests` goes to Jest), a timeout, or a non-zero Jest exit all give `1`.

- `--coverage`: also write Jest's `lcov.info` to `--ts-lcov` (default `coverage/ts/lcov.info`) and print a "Coverage: TypeScript" table with its own total, never combined with the BrightScript table. The Jest config must write `lcov`.
- `--junit <file>`: one `<testsuite name="brighttest.ts">`.
- `--timeout <sec>`: kill Jest after this long (`ts.timeoutSec`, default 600).
- Config block `ts`: `projectDir`, `node` (`ts.node`), `command` (`ts.command`, replaces the Jest command), `jestConfig`, `args`, `timeoutSec`; unknown keys are errors. A project Node older than 24 gets one note (the `@roku-sdk/*` packages need 24) and Jest still runs.

**Exit:** `0` pass · `1` failure · `2` usage or setup error · `3` `--coverage` and no `lcov.info`. Tested with a stand-in Jest and plain Jest 30.5.2 (outside CI); not with `@roku-sdk/testing-library` or a device. `--ts` on the headless lanes and `ts --device` are not available yet.

## `brighttest devices`

Discover Rokus on the LAN (4 s), list model and address. In a terminal, offers to save one: asks the dev password (unless cached), checks it answers, caches it so later commands need no `--host`. Exit 1 if unreachable. No lease (one read).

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
device reset [--host <ip[:pw]>] [options]
device hook
device log [--host <h>] [--tail <n>] [--json]
```

::: tip In --help, not yet in the full reference page
`device watch`: live, read-only board of devices, queues and recent runs. Flag meanings beyond the synopsis are not documented yet.
:::

| Flag | Meaning |
|---|---|
| `--password <pw>` (`--pass`) | (`with`, `lock`, `reset`) else `ROKU_PASSWORD` or cache |
| `--host <ip[:pw]>` | Else `ROKU_HOST`, cached device. `with`'s child gets `ROKU_HOST`, `ROKU_PASSWORD`, `BRIGHTTEST_LEASE` |
| `--as`, `--purpose` | `BRIGHTTEST_AGENT`, `BRIGHTTEST_PURPOSE` |
| `--wait <dur>` | `BRIGHTTEST_LEASE_WAIT`, default 30m; `0` = fail if busy |
| `--max <dur>` | Hold cap (default 60m; `lock` session cap 45m); `with` stops the command at it (exit 77) |
| `--expect <dur>` | ETA shown to waiters |
| `--lease <token>` | (`with`, `renew`, `unlock`) that session lease (= `BRIGHTTEST_LEASE`) |
| `--idle <dur>` | (`lock`) idle TTL (default 10m), renewed by use |
| `--no-hygiene` | Skip Home x2 after acquiring |
| `--keepalive[=sec]` | (`with`) ECP `Fwd` every `<sec>` (default 240, min 60, `0` off) |
| `--device any` | (`with`) first free of `deviceLease.pool`; others exit 2 |
| `--ecp-port <n>` | `ROKU_ECP_PORT`; in the address lease key when not 8060 (identity key ignores it) |
| `--force`, `--reason <text>`, `--kill` | (`unlock`) audited override; `--reason` required for a live holder; `--kill` stops its processes |
| `--tail <n>`, `--json` | (`log`) last `n` lines as JSON; `--json` also for `status`, `lock` |

**Exit:** the wrapped command's code · `75` busy or wait timed out · `77` lease lost, expired or not held · `78` lease dir unusable (`BRIGHTTEST_LEASE_DIR`, default `~/.brighttest/leases`) · `2` usage. `device hook` always exits 0; `device reset` exits 0 when Home is reached, else 1 ([Resetting a stuck device](/guide/device-lease#resetting-a-stuck-device-device-reset)).

While waiting, stderr shows `[brighttest lease] <host> is held by <agent> ... You are #N in queue.` once, then every 30 s.

## Environment variables

| Variable | Used by | Meaning |
|---|---|---|
| `ROKU_HOST`, `ROKU_PASSWORD` | device commands | Address, dev password |
| `ROKU_ECP_PORT` | e2e, device, doctor | Default 8060 |
| `ROKU_LOG_PORT` | e2e logs | `assertLog` console port (default 8085) |
| `BRIGHTTEST_AGENT`, `BRIGHTTEST_PURPOSE` | lease | Holder, purpose |
| `BRIGHTTEST_LEASE_WAIT` | lease | Default queue time |
| `BRIGHTTEST_LEASE_DIR` | lease | Default `~/.brighttest/leases` |
| `BRIGHTTEST_LEASE` | lease | Held token (session or from `device with`) |
| `BRIGHTTEST_HOOK_TIMEOUT_MS` | `device hook` | Budget, default 4000 ms |
| `BRIGHTTEST_NO_LEASE=1` | lease | = `--no-lease`; never for agents |
| `BRIGHTTEST_LEASE_NO_FOREGROUND_CHECK=1` | lease | Disable the foreground advisory |
| `BRIGHTTEST_BSC_MEMO=0` | headless | Build with the stock brighterscript (default preloads a memo of `getFirstScopeForFile`: same output, faster build); set `0` to rule it out |
| `BRS_LAYOUT_SHORTCUTS_DISABLE=1` | headless scene | Engine opt-out (brs-node 2.7.3-bt.7+): re-run the layout on equal-value writes like before |
| `BRS_RELEASE_DETACHED_DISABLE=1` | headless scene | Engine opt-out (2.7.3-bt.7+): no release of detached nodes at the suite boundary (it only runs when `--leftovers` is not `off`) |
| `BRS_RELEASE_GC_THRESHOLD=<n>` | headless scene | Engine (2.7.3-bt.7+): collect garbage at the suite boundary once `n` observing nodes are alive; `0` = never force it |
| `BRIGHTTEST_ENGINES` | lanes | `auto`, `patched`, `stock` or a package (other kind: same flavor); wins over config |
| `BRIGHTTEST_HUB_TOKEN` | instrument, e2e, mcp, studio | 32 hex token shared by build and hub |
| `BRIGHTTEST_DOCTOR_HUB_PROBE=1` | doctor | Device-to-hub probe (needs `ROKU_PASSWORD`; replaces the dev channel) |
| `BRIGHTTEST_BUILDS_DIR` | builds | Store directory |
| `BRIGHTTEST_CACHE` | devices | Default `~/.brighttest/devices.json` |
| `BRIGHTTEST_STATE_DIR` | studio | Perfetto record (default `~/.brighttest`) |
| `BRIGHTTEST_DEBUG` | studio | Extra server diagnostics on stderr |

## Related

- [Quick start](/guide/getting-started): install and run a first test
- [Device lease](/guide/device-lease): queueing, sessions, lease exit codes
- [Troubleshooting](/guide/troubleshooting): errors and fixes

**Full guide:** [CLI reference](full:/guide/cli-reference) — the original wording.
