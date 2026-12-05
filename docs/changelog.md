# Changelog

All notable changes for users of brighttest. Internal refactors, tests and CI changes are left out.
Versions follow semver; while on 0.x, a minor release may contain breaking changes, always listed first.

## Unreleased {#unreleased}

### Breaking changes
- **Headless coverage:** a run whose tests all passed but whose coverage step failed and left no LCOV now exits **3** (was 1). Scripts that
  treat any non-zero code the same are unaffected; scripts that test for exactly 1 should also accept 3. [Upgrade notes](#upgrade-unreleased)

### Features
- **CLI:** `net list`, `net show`, `net list --studio` and the lines `net capture` prints now mask URL fragment parameters (`#access_token=…`, `#/route?token=…`) and URLs inside error text, with the same names and marker as query values. The `--out` NDJSON file is unchanged.
- **CLI:** `brighttest net list --studio` now lists the newest 100 rows by default (it listed up to 500). `--limit` still takes 1 to 500; with filters the default is the newest 100 matches.
- **E2E:** `e2e screens learn --via <flow>` reaches the screen to learn with an authored flow, so screens behind Select can be learned and re-learned. It checks the flow offline first (it must load, have no net or state steps, and its screen maps must resolve), asks one question that names the flow, its step count and the press budget (`--yes` skips it and is required without a terminal), then takes the device lease once, with the Home press `e2e run` makes, and holds it from the flow through the end of the capture. The flow presses its own keys; the capture still presses arrow keys only. A failing flow step exits 1 with no draft, a `requires:` the device does not meet exits 2, and Ctrl-C during the flow exits 130 with no draft. `--dry-run --via` runs the flow, prints the plan and presses no exploration key. The draft records `provenance.createdFrom: "via <flow>"`. See [screen maps](/e2e/screen-maps#reach-the-screen-with-a-flow-via).
- **E2E:** `e2e screens learn` takes the device lease with Home hygiene only when `--via` is given; plain `learn` still sends no Home press. See [device lease](/guide/device-lease#screen-maps-e2e-screens-learn-and-e2e-screens-check-host).
- **CLI:** `brighttest state set` changes the running app's state and `brighttest state snapshot` copies it, from a shell: `state set --path <dotted.path> (--value <json> | --string <text> | --value-file <file|->)` or `--ops-file <file|->` (an atomic batch), `--layer global|scene|node|m|registry`, `--dry-run` (print the plan, no lease, nothing sent), `--yes`, `--connect-timeout`. Each takes a command lease, starts its own short-lived state-only hub (no network proxy) and runs one `set`, `registry.write` or `snapshot`. It needs `BRIGHTTEST_HUB_TOKEN` and a confirmation (a terminal prompt or `--yes`; without a terminal it exits 2), refuses `<redacted:...>` placeholder values, never goes through Studio, and never prints a value except in the plan for an inline `--value` or `--string` that no mask covers (use `--value-file` for secrets; the audit line and lease purpose hold the path only). `state snapshot --out <file>` writes the masked `{ v: 1, name, layers }` fixture that Studio loads, and refuses an existing file without `--force`. There is no restore. See [app state](/e2e/app-state#change-state-from-the-command-line).
- **E2E:** `e2e run --save-learned` writes draft screen maps from the focus moves of the run, one `<name>.screen.json` per screen in the first `e2e.screens` folder. Drafts only (never marked complete); an existing map is never overwritten, and the summary lists what was written and what was refused. Off by default. See [screen maps](/e2e/screen-maps#drafts-from-a-run).
- **E2E:** screen map edges may now use the key `Select`, but only on an exit to a named screen (`"to": { "screen": "<name>" }`). The format is still `brighttest-screen/v1`; a map that uses `Select` needs this version or later, and older versions reject it (`e2e screens check` exits 3). Maps without `Select` are unchanged, Back and Home are still never edge keys, and `e2e screens learn` stays arrow-only and never writes a `Select` edge. See [screen maps](/e2e/screen-maps#routes-across-screens).
- **E2E:** `focus:` can now cross screens. When the target is not on the current screen, the step walks the named exits of the flow's screen maps (arrow keys, or `Select` on an exit) to the screen that has it, then walks to the target. Name the screen with the new `screen: <name>` key (`focus: { id: b4, screen: tabs-b }`); without it, an `{ id: X }` target is looked up in the maps and used when exactly one other map names it. Each exit is pressed once, after a check that focus is on its node, and checked on arrival: a screen that does not open, or opens something else, fails the step with `ROUTE_DRIFT` against the exit edge, with no retry and no undo press. A route with fewer `Select` exits is preferred. The step detail reads `6 presses across screens "tabs-a" -> "tabs-b": map 6`, and a `screen:` name that is not among the flow's maps fails before any device call. Never declare a `Select` exit on an item that toggles a setting, starts playback or confirms a dialog. See [routes across screens](/e2e/screen-maps#routes-across-screens).
- **CLI:** `brighttest state get --studio` and `brighttest net list --studio` (`--studio-url http://127.0.0.1:<port>` names the Studio) read the app state and the live requests through the Studio on this machine that already holds the device. They take no lease and start nothing: the CLI finds the Studio from the device's lease record, confirms it holds that device, and sends GET requests only. Values stay masked by Studio and are masked again with the project's config; there is no raw mode. New exit code `69` means no Studio holds the device; `75` means a non-Studio holder has it.
- **Net capture:** a bare number for `--duration` (such as `60`, which meant 60 ms) is now refused with exit 2 and asks for a unit (`60s`, `2m`, `500ms`). The capture's own exit 2 refusals now start with their code (`USAGE`, `NO_HUB_TOKEN`, ...); argument-parser and lease errors keep their existing form. The relaunch hint no longer says the app's network fails until relaunch: the app may keep its capture settings. The guides say a hub address baked into a build on one LAN is unreachable from another network.
- **E2E:** an `e2e run` wrapped by `net capture -- <command>` no longer tries to start a second hub (no more "port is already in use"). Flows with net or state steps now fail up front, saying the capture owns the hub; other flows run normally.
- **E2E:** `e2e screens learn` ends by walking focus back to the node it started on, over the edges it just learned and within
  the same press budget, and the summary says `returned to start: yes|no|skipped`. A walk that fails is only reported (exit
  code and `complete` do not change); it is skipped when the run stopped where pressing is unsafe (app left, dialog, crash,
  Ctrl-C, lost focus or error). Without `--name` the map is now named after the screen's outer node id, so
  `e2e screens check --host` recognises it with no renaming (an explicit `--name` is kept; an id that is not a valid name
  asks for `--name`). `learn` refuses before pressing when a map with that name already exists in the target or another
  `e2e.screens` folder (`--force` warns instead) and warns when the new map's match rule is identical to another map's.
- **E2E:** flows in one `e2e run` now learn routes from each other. A press that `focus:` saw do nothing, or lead
  somewhere unexpected, is remembered for later flows on the same screen, device and app, so they skip it (the step detail
  shows `hint` for a fact seen once and `observed` for a confirmed one). Every press is still verified by a settled read.
  Facts stay in memory for that run only and are never saved.
- **CLI:** `brighttest net capture [--duration] [--out] [--har] [--method] [--url] [--status] [--json] [--quiet] [-- <command…>]`
  watches an app's live traffic from a device. It takes the device lease, serves the instrument hub with a net proxy for up
  to `--duration` (default 120 s, capped by the lease limits), prints one masked line per request and writes a redacted
  NDJSON log as requests complete (no bodies; it keeps every request) and, with `--har`, a HAR of the passthrough requests. The HAR keeps bodies like the other HAR writers, with only `instrument.net.redact` `bodyKeys` and `jsonPaths` applied, and the command warns when none are set. Headers, query values and URL userinfo are masked in both files; there is no raw mode.
  It refuses to start without `BRIGHTTEST_HUB_TOKEN` or with an empty `instrument.net.upstreamHosts`. With `-- <command…>`
  the command runs under the same lease (in its own process group, ended with the capture) and its exit code is returned (on Windows, child cleanup is best effort through `taskkill`, and the exit code after Ctrl-C is not 143); when `--duration` ends first the command is stopped and the exit code is 1. Exit 0 ok, 1 hub or file failure, 2 usage or
  config, 75 busy, 77 lease lost, 78 lease dir. Relaunch the app after it stops.
- **CLI:** `brighttest net list <file> [--method] [--url] [--status] [--limit] [--json]` and `brighttest net show <file> <row>` read a
  capture offline (no device, lease or token): the NDJSON from `net capture --out` or a HAR from `net capture --har`, `recordHttp` or
  `--net-record`. Rows are masked again when read and bodies are never printed (an NDJSON row with a body is refused, a HAR's
  bodies are ignored); there is no raw mode. Exit 0 ok, 1 unreadable file, unknown shape, bodies or no such row, 2 usage.
- **CLI:** `brighttest state get [--layer] [--path] [--json]` reads the app's published state over ECP under a short command
  lease and exits (no launch, no Home press, no hub, no token). Masked and capped like the MCP `app_state_get` tool.
  `--wait` defaults to `0`. Exit 0 ok, 1 read failed, 2 usage, 3 state not published, 75 busy, 77 lease lost, 78 lease dir.
- **E2E:** `focus:` plans its route. It predicts which node each arrow key reaches from the settled tree, picks the route
  with the fewest long-shot guesses and then the fewest presses, and re-plans from the real position when focus lands
  elsewhere (on the simulated test panel, not hardware, a target that took 20 presses now takes 10 in the flat layout and 13 in the nested one; on a device both layouts measured 13).
  A tight budget ends with `gave up after <n> presses`; the up-front refusal (`needs <n> press(es) ... left`) exists only for routes made entirely of known moves and applies once screen descriptions are fed to the navigator. It undoes a press that left the screen with the opposite key (or fails with
  `pressing <key> on #<id> left the screen and <opposite> did not bring it back`), and the step detail names the route
  (`10 presses on screen "panel": geometry 10`). The `not converging` guard is gone: with
  `maxPresses` up to 1000, a device that never settles on the target can use the whole budget.
- **E2E:** screen maps now work in `e2e run`. List the maps in `e2e.screens` (a folder, a `.screen.json` file, or a list of
  them) and narrow them per flow with `config.screens` (`[]` turns them off). The maps are resolved before any device call:
  a flow with an unknown or invalid map fails without touching the device. While focusing, the navigator recognises the
  screen from a map's `match` rule, plans with its edges (above geometry, below what the run has observed) and names the map in the step detail
  (`map` moves). A press that contradicts the map fails the step with `ROUTE_DRIFT`, naming the file, the entry and
  the press; re-learn with `e2e screens learn --update` or fix the entry.
- **E2E:** `brighttest e2e screens check [<file|dir>…] [--json]` validates screen map files offline (no device, no
  lease, no network); default `flows/screens/`. Exit 0 valid, 2 usage, 3 invalid, unreadable, or a directory with no
  maps. A folder literally named `screens` can no longer be run as `e2e screens`; use `e2e ./screens`.
- **E2E:** `brighttest e2e screens learn --name <name>` captures a draft screen map from the device with arrow keys only
  (it takes the device lease, sends no Home presses, asks before pressing or needs `--yes`, and never overwrites without
  `--force`; `--dry-run` presses nothing; Ctrl-C writes the partial draft; `--update <file>` prints a diff and writes only
  with `--force`). `e2e screens check --host <ip>` reads the tree once under the lease and reports the map whose name
  matches the screen and its unresolved refs. Exit 0 ok, 1 error or abnormal stop, 2 usage or refusal, 3 invalid, 75
  device busy, 130 Ctrl-C. The draft says `complete: true` when the run exhausted without error, no focusable node was
  left unreached and all four arrows were tried; a node that is not a focus widget
  (Button, list, grid, keyboard) and has a focusable node inside it is treated as a container and not listed as
  unreached, even when it is marked focusable.
- **Studio:** server capture: one bounded ffmpeg process on the Studio machine serves a capture device as an MJPEG
  stream (`/api/feed.mjpg`) and a latest-frame JPEG (`/api/feed/latest.jpg`), with `/api/feed/status`, `select` and
  `restart`. No lease, no Roku call, stopped when the last viewer leaves or Studio exits.
- **Studio:** `brighttest studio --feed-list` prints the capture devices Studio can see (names only, no `--host`, no
  Roku call) and `--feed <device>` sets `studio.feed.device` for that run. A bad device value exits 2.
- **Studio:** capture fixes: `--feed-list` names drop every trailing `[uid:...]` / `[serial:...]` tag and are accepted by
  `--feed` and `POST /api/feed/select` (any letter case); the selected device is re-resolved by uid or exact name before
  every start so a moved index never opens another camera; a new capture waits for the previous one to exit and settle,
  and 3 generic failed opens within 60 s stop with a "replug the capture card" message (a busy or missing device keeps its own
  code; no-signal is never counted and every request tries again; two devices with the same name are refused as
  `FEED_DEVICE_AMBIGUOUS`; a vanished name is found again by its name when only one device has it, which also means an
  identically named different card is opened). Frames that stop for 3 s show a `stalled` state, and status and logs never
  carry a device uid or serial.
- **Instrument:** with no hub session and no hub or `/input` activity for 60 s the app agent publishes every four times
  `publish.intervalMs` (2 s at the default) instead of every interval, which cuts idle render-thread work.
- **E2E:** `brighttest e2e record --no-enter-at-prompt`: Enter at the `t` text or `p` screenshot-name prompt only ends
  the answer and sends no key to the device. Without the flag an empty answer's Enter is still also sent as Select.
  The prompts now read from the recorder's own input stream.
- **Studio:** `brighttest studio --host` with no value (or followed by another flag) lists the cached devices and the
  Rokus found on the network, shows a numbered picker (name, model, IP, cached or found) and starts Studio on your
  choice. The last entry starts without a device. Without a terminal it starts without a device and says so; Ctrl-C
  exits 130. Not allowed with `--simulator`.

### Improvements
- **Device lease:** the foreground advisory now says the dev channel was already in front when the lease was taken and may be left over from an earlier run, and ends with `Last brighttest activity here: ...` (the newest earlier event on the device, with age and label). When the line prints is unchanged. See [device lease](/guide/device-lease#foreground-advisory).
- **MCP:** `net_requests` rows gain `bytes` (the response size, `null` until the exchange completes).
- **Network:** the Studio list and entry detail, and every HAR file (Studio export, `--net-record`, the e2e `recordHttp` step), strip `user:pass@` from request URLs; the Studio raw view is unchanged. List rows gain `mocked`, and a missing `status`, `ms`, `source`, `rule` or `error` is now `null` instead of absent.
- **MCP:** `app_state`, `app_state_get` and `app_state_snapshot` now mask values under sensitive key names and under
  `instrument.state.redact.paths` (shown as `<redacted:key>`), the same masks Studio uses; before, MCP returned them in
  the clear. An unreadable agent node with no legacy node is `STATE_UNREADABLE` (was `STATE_NOT_PUBLISHED` in
  `app_state_get`), a legacy `__bt_state` that is not an object shows as `<redacted:text>`, and `APP_STATE_TOO_LARGE`
  always carries `bytes` and `cap`.
- **Instrument:** the injected runtime is staged without leading indentation (the repo files keep it), which frees
  about 9 KB of the package-size budget with no change in behavior. The agent's registry layer now reuses the parsed
  JSON of a registry value while its stored text is unchanged, and redaction patterns are normalized once instead of on
  every read, which cuts the work of each state read.
- **Headless:** new `engineHeapMb` config key sets the heap of the headless engine. The scene, coverage and cross-check
  lanes now default to the smaller of 8192 MB and three quarters of the machine's memory (the container limit when
  one applies, never below 512) instead of a fixed 8192 MB; the fast lane keeps the engine default unless the key is
  set. A bad value exits 2 on the headless lanes.
- **Studio:** on a device, `GET /api/state` reuses a full tree read made up to 1 s earlier (by the Tree mirror or a
  previous State poll) unless a Studio write, a hub event or a run happened since, which cuts the render-thread reads
  while the State panel is open. The payload gains `treeAgeMs`; `?fresh=1` forces a new read. For 1.5 s after a Studio write
  every call reads and none is stored, so a screen change is not hidden by a tree read before the redraw.

### Fixes
- **Reports:** a `--junit` or `--lcov` path that cannot be written (for example a path under a plain file) now prints one line, `[brighttest <lane>] could not write --junit <path>: <reason>`, on stderr and exits 1 on every lane (headless, device, `--coverage`, `e2e run`). Before, `e2e run` stayed green and the other lanes could throw out of the report step. A lease exit code (75, 77, 78) or an existing failure code is never replaced.
- **Headless coverage:** the default engine heap of the `--coverage` lane is now a per-isolate budget (half of three
  quarters of memory, at least 4096 MB, at most 8192 MB and three quarters of memory) instead of three quarters of memory
  for each of the engine's worker isolates, which on a machine of 8 GB or more let the two isolates together ask for
  more than the machine has. The scene lane without coverage keeps its previous default. An explicit `engineHeapMb`
  still wins.
- **Headless coverage:** a failed coverage step (all tests passed, then the engine crashed, ran out of heap or was
  killed after the coverage results began to be saved, with no LCOV written) now exits **3** instead of 1, so CI can tell it from a test
  failure; a heap overflow there names `engineHeapMb`. A SIGTERM, SIGINT or SIGHUP to brighttest during a `--coverage` run or a headless
  SceneGraph scene run now prints the pass and fail tally so far before the process ends. The troubleshooting guide gains CI memory sizing for the coverage lane.
- **Headless:** a passing test whose `@it` name is 59 characters or longer is no longer dropped from the terminal
  list and the `--junit` file in a project with an `@SGNode` suite (the summary still counted it). A failing
  long-named test keeps its full name, `classname` and `file` when its name can be read back from the spec, and two
  long names that share a prefix stay apart. A failing `@params` row of such a test is placed by the source line of its
  `@params(...)` annotation (a crashed row, which has none, by its printed params); multi-line annotations,
  `@ignoreParams` and `@onlyParams` are understood. When a row cannot be placed (the spec file is unreadable, or the
  printed params match no annotation or several) none of that test's status-less `@params` rows passes: they fail as
  `result unknown`, so JUnit keeps Rooibos's test count but can list more failures than Rooibos counted. A failure in a
  test that was never streamed stays one failure of its own, labelled with its suite and `@params` line, and the run
  fails. When Rooibos's summary counts more tests than were named (for example a stream line lost on a flaky
  connection), the JUnit file gets one failing `(unreported test N)` entry for each missing count and the run fails
  instead of silently undercounting; the entry does not say which test is missing. A case whose status was cut off and
  that has no report to read (the run ended early) is failed, not passed. Cases whose end marker lost its status are
  listed after the stream, under their suite, once the report is read. The printed passed count never exceeds
  Rooibos's own. Verified on the headless and `--coverage` lanes; the device lane runs the same code but has not yet
  been run on hardware.
- **E2E:** `focus:` steers by scene-space positions (a node's `bounds` plus its ancestors' `translation`) instead of
  parent-relative bounds, so a target in another row of nested `LayoutGroup`s is reached instead of oscillating
  Right/Left until `maxPresses`. Scale and rotation are not applied. Raw `bounds` in selectors are unchanged.
- **E2E:** `focus:` backtracks. When a node has no exit toward the target it tries the other keys (the way it came
  first), then retreats to an earlier node with an untried key, within `maxPresses`. `reached an edge` now appears
  only when no untried key is left anywhere it can get back to, and lists the keys pressed; lists and grids get
  the same repeated-press allowance keyboards had (single-column lists along Up/Down only; a list longer than 8 items still blocks). `gave up after N presses` lists the keys pressed.
- **Studio:** connecting a device from the Devices page now creates the instrument hub for it (a Studio started with no
  device had none) or replaces the one bound to the previous device, so the State and Network panels work after the
  connect. A connect during a run or a build install is refused with 409 `RUN_IN_PROGRESS` or `INSTALL_IN_PROGRESS`
  and leaves the run alone.
- **Instrument:** the agent keeps a batch of state acks until the hub answers 200. After a failed POST (a transport
  error or any status other than 200 and 409) the batch is put back once, ahead of newer acks, so one failed request no
  longer loses an ack. The network rewrite's hello now backs off the same way as the agent's hello (2 s, 5 s, then 30 s)
  instead of retrying every 3 s. The injected runtime's line limit is 1,512 for this change.
- **Engines:** the patched Rooibos is now pinned to `@ramonlobo/rooibos-roku` 5.17.0-bt.2. It writes the coverage
  hits to `tmp:/rooibos-coverage-hits.json` and fixes the stage workflow ordering.
- **Headless coverage:** when every test passes and the engine then crashes while Rooibos hands over the coverage results
  (for example `Rendezvous timeout ... set task.coverageresults` on a slow runner with a large project), the run now ends
  with `COVERAGE STEP FAILED: all N test(s) passed`, the crash line and the engine log path, and keeps the passed-test
  counts, instead of `RUN CRASHED: results are incomplete`. The exit code stays 1 because no LCOV was written. See
  [troubleshooting](/guide/troubleshooting#headless-coverage-says-coverage-step-failed).
- **E2E:** flow steps are now checked when the flow is parsed. Map keys must be listed in the step catalog (an unknown
  key fails instead of being ignored). Counts (`press` `count`, `pressUntil` `max`, `focus` `maxPresses`) must be whole
  numbers from 1 to 1000 and timeouts (`waitFor`, `assertPlaying`, `assertMedia`, `assertState`, `assertLog`,
  `expectNoLog`) whole seconds from 1 to 3600; a fractional timeout such as `1.5`, a `0` and an out-of-range value are
  rejected. `wait` accepts 0 to 3600000 ms. Text fields stay strings, so a value such as `007` is no longer turned
  into the number 7.
- **Cross-check:** `--cross-check` now fails (exit 1) when either leg is incomplete: the headless leg was stopped by a
  kill reason (such as a timeout), died on a signal or exited non-zero before Rooibos shut down, or ran fewer tests than
  it declared; the device run printed no `[Rooibos Result]` line; a lane produced no results; or headless tests did not
  run on the device and are not an explained skip (`BTNet_` and `BTMedia_` suites).
- **Studio:** `brighttest studio` with several cached devices and no `--host` now starts with no device and prints
  `N cached devices; pick one in the Devices tab or pass --host <ip>`, instead of exiting. It never picks one for you.
  The test lanes keep refusing in that case.
- **Studio:** the screen monitor no longer shows a broken-image icon when there is no picture (no device, or a failed
  screenshot). It shows "No device connected" or "No screen yet", and a failed screenshot no longer replaces the last good one.

### Upgrade notes {#upgrade-unreleased}
- If a CI step tests for exit code 1 on a headless coverage run, also accept 3: it means every test passed but the
  coverage step failed and no LCOV was written. See [Troubleshooting](./guide/troubleshooting.md#headless-coverage-says-coverage-step-failed).

## v0.8.0 - 2026-11-27 {#v0-8-0}

### Breaking changes
- **Device lane:** a device run now passes only when Rooibos prints its final `[Rooibos Result]` line; a run that
  stopped partway after some tests passed used to pass and now fails. A crashed test (device and cross-check lanes) now
  counts as a failure and gets a failure line in the device summary. [Upgrade notes](#upgrade-0-8-0)
- **Reporting:** the run fails when Rooibos's final test report has a CRASH or FAIL entry that the totals missed.
  [Upgrade notes](#upgrade-0-8-0)
- **Reporting:** a run where an `@async` case inside an `@SGNode` suite never finishes, so the later cases are dropped, used
  to exit 0 with fewer cases counted. It now fails and lists the dropped cases. [Upgrade notes](#upgrade-0-8-0)
- **Reporting:** a headless scene run where the engine crashed partway (`EXIT_BRIGHTSCRIPT_CRASH`) or aborted with a
  native `FATAL ERROR` used to exit 0 with the cases streamed so far counted as passed. It now fails, says the run
  crashed, and reports the case that was running as failed (also in JUnit). A headless coverage run that prints no LCOV
  block now fails with "coverage requested but no LCOV in output" instead of exiting 0 without a coverage file.
  [Upgrade notes](#upgrade-0-8-0)
- **Studio:** `brighttest studio` no longer connects to the last device used. Without `--host` it uses `ROKU_HOST`, or
  the one cached device; with several cached devices it refuses to start. It also refuses to start when it has a
  device but no dev password (from `--password`, `ROKU_PASSWORD`, a project `.env` or the device cache); before, it
  started and failed later. [Upgrade notes](#upgrade-0-8-0)
- **E2E:** launch param values must be strings, numbers or booleans. A value that is an object, array or `null`
  (for example params nested under a `params:` key, which used to be sent as `params=[object Object]`) now fails
  the flow before the launch is sent. `brighttest e2e lint` also catches it, with no device. [Upgrade notes](#upgrade-0-8-0)
- **Headless scene lanes:** `@SGNode` specs and `--coverage` now take the device identity from the `deviceInfo` block when the engine supports `--device-data` (`@ramonlobo/brs-node` 2.7.1-bt.1 or later). A project with an existing `deviceInfo` block now gets the block's model, resolution and connection inside `@SGNode` specs instead of the engine defaults. With an engine without the flag, brighttest warns once and keeps the engine defaults.

### Security
- **Studio and devices:** Studio rejects cross-origin and non-JSON requests to its local API, and requests with a
  non-local `Host` header ([Studio guide](./guide/studio.md)). The device credential cache is written atomically with
  owner-only permissions.
- **Agent guard hook:** also denies a raw ECP `curl` whose host is an environment variable (`$ROKU_HOST`,
  `${ROKU_HOST:-x}`) when the path mutates the device or the port is 8060; read-only `/query` reads stay allowed
  ([sharing a device](./guide/device-lease.md)).

### Features
- **Instrument:** new `instrument.strictAccept` list of globs. An `excluded-candidate` entry in an excluded file that matches it no longer fails `instrument build --strict`; any other exclude still fails. A value that is not an array of glob strings is a config error.
- **Instrument:** `instrument build --sideload --reuse` skips the rebuild and installs the newest stored build when the source fingerprint, flags and hub token are unchanged; rebuild only after your own code changes.
- **Device lane:** `--device --lcov` now writes function (`FN`/`FNDA`) and branch (`BRDA`) records as well as lines when the engine supports `--coverage-dir` (rooibos 5.17.0 or newer), so CI tools can show function and branch coverage. Older engines keep line records only.
- **Studio:** a browser capture-card feed. Pick a USB capture card in **Screen source** (Inspect and Record, device targets only) to see live video instead of screenshots; the tree is still read, so the overlay and the remote work. Calibration (auto fit, nudge, zoom, alignment aid) is saved per capture device in the browser, and Studio reopens the last feed only when the camera permission is already granted. Nothing is stored in the project and agents (MCP) do not see the feed ([Studio guide](./guide/studio.md)).
- **Studio:** `POST /api/lease` with `{ "action": "acquire", "wait": "2m" }` holds the request until Studio has the device (200) or the wait ends (423, and Studio leaves the queue), so a script can wait in one call. `wait` may not exceed `deviceLease.wait`; a bad value is 400 `BAD_WAIT`. Without `wait` the call behaves as before ([Studio guide](./guide/studio.md)).
- **Issue reports:** `brighttest issue collect` writes a folder with an environment block (versions, engine flavours, names but never values of `BRIGHTTEST_*` and `ROKU_*` variables, config keys), an `ISSUE.md` skeleton, redacted text attachments and a counts-only `redaction.json`, checks the folder, and exits 1 if anything survived redaction. `--host` adds the device model and firmware from a device-info read, with no lease, password or serial. A new `reporting-a-brighttest-issue` skill covers picking findings, reproducing on a generic fixture and anonymizing with `issue redact` and `issue check` ([CLI reference](./guide/cli-reference.md), [agent skills](./guide/agent-skills.md)).
- **Studio:** the Inspect page is now a grid of tiles (monitor, flow, remote, node, tree, selector, state, actions, network) that you can drag, resize, minimize, hide and restore from a Tiles menu, with presets and Reset; the layout is saved per browser. The tab test ids (`inspector-panel`, `tab-node`, `tab-tree`, `tab-selector`, `tab-state`, `tab-actions`, `tab-net`) are gone; use the `tile-*` and `tiles-*` ids listed in the [Studio guide](./guide/studio.md).
- **Instrument:** `instrument build --from <dir|zip>` instruments an already-built package for apps with their own build step, and `assess` recommends it when it finds a packaging script or placeholder tokens. [Guide](/guide/instrument#apps-with-their-own-build-step-from)
- **E2E and Studio:** `assertState` takes `layer: node` or `layer: m` with `node: { id }` and reads that node through
  the hub; the Node tab's State view has a **+ assert** button that adds the step. [App state](./e2e/app-state.md)
- **Net:** `instrument build --net` keeps the hub token it baked in a 0600 file under `.brighttest/hub-tokens/`, keyed by the package sha256, and `brighttest net token --ensure` reuses it (or generates one) after a lost shell, printing only the file path and the package hash prefix, never the token.
- **Setup:** `brighttest setup` finds a Roku (or takes `--host`), checks it like `doctor`, and saves `ROKU_HOST` to the project `.env` after a prompt (`--write` for agents, `--print` never writes). It adds `.env` to `.gitignore`, prints the export line for bash, zsh, fish, PowerShell and cmd, and never asks for, stores or prints the dev password.
- **Doctor:** `brighttest doctor` now prints an `environment:` section (and `environment` in `--json`) for `ROKU_HOST`, `ROKU_PASSWORD`, `BRIGHTTEST_HUB_TOKEN` and the `BRIGHTTEST_*` settings in use: set or not, where from, a clear problem for a malformed value, never a secret value. A missing host points to `brighttest setup`.
- **Studio:** Run becomes a Stop button while a flow runs (`Cmd+.` or `Ctrl+.` also stops it). The stopped step and the Runs page show a **stopped** state, and a second run while one is active says so instead of failing silently.
- **Studio:** the Settings page now shows the effective settings instead of a placeholder: the device and where it came from (`--host`, environment, `.env`, cache, Devices page), a **Test connection** button (device info only, no lease), whether a dev password is known (never the value), lease timings with their source, whether the instrument hub is running and why not, whether `BRIGHTTEST_HUB_TOKEN` is set (never the value), folders, port, redaction paths and versions. New read-only route `GET /api/settings` and `POST /api/settings/check`.
- **Studio:** Settings can **Save as project default** (writes `ROKU_HOST` to `.env`, current or cached device only; never the password) and **Reset Studio preferences in this browser** (removes only `bt.studio.*` keys, after a confirm). New route `POST /api/settings/host`.
- **Studio:** the Node tab has a **State** view that reads and edits the selected node's fields or its component's `m`
  through the app's agent (value tree, ack chip, refusal hints, node links, **+ setState step**), opened from the Node
  tab switch, a Tree row (**state**) or the right-click menu (**Inspect state**). New test ids `node-view-state`,
  `tree-node-state`, `menu-inspect-state` and `node-state-*`. Needs an instrumented build and the hub.
- **Studio:** the node overlay is now sized correctly on an hd app (manifest `ui_resolutions=hd`) on a 1080p output on firmware 16, where the root scene and its built-in Poster report 1920x1080 next to the app's 1280x720 content. The boxes were drawn at two thirds scale there.
- **Studio:** an **overlay** switch in the header (Inspect and Record) hides the node outlines to show only the device
  picture. It is on by default and remembered per browser. While off, clicking the picture selects nothing (the selection
  is kept) and Studio stops reading the tree unless the Node, Tree or Selector tab is open (then once a second), which
  leaves the device free for screenshots and key presses. New test id `toggle-overlay`.
- **Studio:** a flow started with Run can be stopped: `POST /api/run/stop` with the run id ends it between steps or mid-step (a polling step such as `waitFor` stops within about 250 ms), saves it as **stopped** (not failed) and keeps the device lease. Closing the page stops the run too, and a second Run while one is active answers 409 `RUN_IN_PROGRESS`. A queued `setState`, `snapshot`, `restore` or `callFunc` is not recalled and may still apply. ([Studio guide](./guide/studio.md))
- **Instrumentation and app state:** `brighttest instrument build | verify | census` builds an instrumented copy of
  your app (no source edits) with a state agent that reads and writes scene, global, node, `m` and registry state, with
  redaction (including masking of `redact.paths` state in Studio's live tree and saved run traces) and a publish rate
  cap. `census` redacts absolute and home paths from errors and report text
  ([guide](./guide/instrument.md), [app state](./e2e/app-state.md)).
- **Studio simulator:** `brs-node` (stock, `~2.7.1`) now ships as a brighttest dependency, so `brighttest studio
  --simulator` works with no extra install. A `brs-node` in your own project still wins. A fresh install grows by about
  50 MB ([guide](./guide/studio.md)).
- **Studio:** state inspector with edit in place, snapshots, diff and export/import; action log with time travel;
  network panel; lease badge, queue and device pool (uses `deviceLease.pool` when configured); stable test ids and
  accessible labels on the main controls so browser agents can drive it ([guide](./guide/studio.md)).
- **Studio Profile page:** performance sampling, `.bsprof` profiler pull and import, a Perfetto system trace (kept per
  device, with auto-restart and a frame-budget summary), SceneGraph console commands and graphics frame rate. The node
  overlay now matches what the device draws ([guide](./guide/studio.md)).
- **Network faults:** an instrumented build routes app HTTP through a fault proxy with rules, HAR recording and
  `brighttest net convert` (HAR to rules); `BTNet_` spec API and `--net-record` / `--net-unmatched` in the headless
  lanes; e2e steps `mockHttp`, `waitForRequest`, `assertRequest`, `recordHttp` and `clearHttp`
  ([fault model](./guide/net-faults.md), [recipe](./guide/network-recipe.md)).
- **E2E:** app-state steps (`assertState`, `waitForAgent`, `setState`, `snapshot`, `restore`, `callFunc`) with typed
  error codes; launch readiness gate; fast `APP_CRASHED` failure; `--reset-device`; log capture with `assertLog` and
  `expectNoLog` plus failure bundles; `--junit`; `--fail-on-skip`; flow `requires`, `holdKey`, key validation and
  `noSystemDialog`; per-step timing; `--ecp-port`; faster selector reads on large trees; `brighttest e2e lint <flow...>`
  checks flow files without a device ([flow reference](./e2e/flows.md)).
- **Adoption:** `brighttest assess` writes a read-only readiness report (blockers, secret and risky-pattern scans,
  Markdown output) and redacts absolute and home paths; `init --brownfield` merges into an existing `brighttest.json`
  (valid siblings are kept) and `--dry-run` prints the planned changes and writes nothing; `init --greenfield` (store
  and HTTP templates); `skills install` adds an always-on safety block, installs agent definitions for Claude and
  Copilot, and can merge an optional guard hook and MCP entry; `skills --check` for CI
  ([assess](./guide/assess.md), [agent skills](./guide/agent-skills.md), [CLI reference](./guide/cli-reference.md)).
- **Agent surface (MCP):** `brighttest mcp` stdio server with a leased network window (`net_requests`, `net_mock`),
  app-state tools on the session hub window (`app_state_get`, `app_state_set`, `app_state_snapshot`) and read-only
  profiling tools (`perf_summary`, `perf_trace_summary`) ([guide](./guide/mcp.md)).
- **Devices and lease:** `brighttest device lock | renew | unlock | with | status | watch | hook | reset | log` to share a
  device safely, with a device pool (`--device any`), queue ETA and a warning when the dev channel runs with no lease
  holder; `device status` and `device watch` reject unknown flags and a bad `--tail`, and exit 78 on an unusable lease
  directory; `brighttest doctor` (device readiness, engine capability table, hub checks). `--device` and
  `--cross-check` take the host and password from `ROKU_HOST` / `ROKU_PASSWORD` or the device cache (when exactly one
  device is cached), so the flags are optional ([sharing a device](./guide/device-lease.md),
  [CLI reference](./guide/cli-reference.md)).
- **Spec helpers and config:** `BTState_load` and `BTState_seedGlobals` for snapshot fixtures ([state fixtures](./writing-tests/state-fixtures.md));
  `BTMedia` for headless Video and Audio state ([media state](./writing-tests/media-state.md)). `deviceInfo` sets the
  headless engine identity and accepts `friendlyName` (up to 256 characters) and `country` (two uppercase letters,
  reported as the country code).
- **Studio:** a new read route `GET /api/state/node?id=&layer=node|m[&path=][&depth=][&raw=1]` returns one node's fields or
  a component's `m` through the agent's `get` op (no app rebuild, no device request). Values are masked like the State tab,
  agent refusals (`NODE_NOT_FOUND`, `M_NOT_AVAILABLE`, `STATE_TOO_LARGE`, ...) pass through with their code, and a read
  that gets no answer in 4 s is `504 ACK_TIMEOUT`. The node inspector UI follows.

### Improvements
- **Studio:** when another session holds the device, a full-width warning banner names the holder and how long it has had the device, with one **Take the device back** button (**Take the device** if Studio never held it). The same button appears in the header and in the State, Action log and Node state notices, shows "Waiting, you are #N" with a spinner while queued, and never interrupts the holder.
- **E2E:** with `instrument.lineMap` on, the failure bundle's crash backtrace frames gain `sourceLine` (the package `line` stays) and the crash summary shows the source line; with no usable line map, `error.json` says so in `lineMapNote`.
- **Instrument build:** the package now includes everything under `rootDir` that the Roku packager would ship (images,
  fonts, root files, callee files outside `source/` and `components/`), minus dotfiles, tests and tool config. Before, the
  compile-only default left them out and the build still reported success with an unusable package. Set
  `instrument.files` to choose another set; it does not change the headless lanes' `sourceGlobs`. After each build a
  warning gives counts of files under `rootDir` that are not in the package (for example `images/: 443 not packaged`)
  and lists `pkg:/` paths in the code that point at missing files.
- **Instrument build:** bsc whole-program validation errors (`1104`, `1140`, `1067`, ...) no longer fail the build.
  Only plugin errors (`BT9xxx`) and parse errors fail; the rest are warnings, deduplicated, with a per-code count and a
  paste-ready `"diagnosticFilters": [...]` line, and a note that they are compiler checks, not Roku runtime errors.
  `--fail-on-bsc-errors` restores the old strict behaviour. `diagnosticFilters` is now documented (config reference,
  instrument guide and skill, `instrument build --help`).
- **Network:** `unmatched: passthrough` with an empty `upstreamHosts` now fails in `e2e lint`, before `e2e run` touches
  the device, in `--net-unmatched passthrough` runs and in the MCP network tools, with `passthrough needs
  config.net.upstreamHosts; with an empty list every request is refused (403)`. A failing step prints the requests the
  allow-list refused (`12 requests refused by the passthrough allow-list: host (n), ...`) and the failure bundle keeps the
  line as `net-refused.txt`. The flow reference now says `upstreamHosts` is required for any passthrough.
- **Network:** flows inherit `instrument.net` from `brighttest.json` (`fixtures`, `unmatched`, `upstreamHosts`, `redact`);
  the flow's `config.net` overrides per key. Studio's Run merges them the same way, so the allow-list is written once.
- **Studio:** prints `hub: on (port N, passthrough to K hosts)` or `hub: off (why)` at startup and warns on an empty
  passthrough allow-list. The Network panel shows requests refused by the allow-list as their own `refused` state, with the
  host to add and a button that copies the `upstreamHosts` entry. `--password` is marked discouraged in favour of
  `ROKU_PASSWORD`.
- **MCP network tools:** the session network proxy now reads `instrument.net.upstreamHosts` and `instrument.net.unmatched`
  like Studio does. A request to an allowed host used to show as a 403 refused in `net_requests` while Studio showed it
  as a passthrough.
- **Instrument:** the agent `get` op takes an optional `depth` (1 to 6, never deeper than the configured cap) for shallow node and `m` reads; deeper values come back as `$truncated:depth` markers and the answer carries the applied `depth`. Builds that ignore it still answer a full read.
- **Studio:** the flow editor now completes all 33 flow steps, including `setState`, with each step's keys and allowed
  values (such as `layer:`). The list comes from the same step catalog the flow parser uses, so it cannot drift.
- **E2E:** every flow step is now listed once in `lib/e2e/step-catalog.js`, which the parser uses as its allow-list
  (an unlisted step is still `unknown step`) and which `state` and `net` steps read their allowed map keys from. A test
  fails when a step is added to the parser or runner without a catalog entry, or is missing from the flows doc or the
  flow-reference skill. No change to flow syntax. ([flows](./e2e/flows.md#steps))
- **E2E:** `e2e run`, `inspect` and `record` now find the device the same way as `doctor`, the device lanes, Studio and MCP: `--host`, then `ROKU_HOST` in the shell, then `ROKU_HOST` in the project `.env`, then the one cached device (and its password from `ROKU_PASSWORD` or the cache). Before, only `--host` and the shell variable counted. With several cached devices and no host, `e2e run` refuses instead of guessing. `brighttest doctor` now prints where the host came from (`--host`, shell, `.env` or cache) and warns when it chose among several cached devices or when `ROKU_HOST` holds `ip:pw` or a list, which only `e2e` accepts.
- **E2E:** preflight fails fast on unreachable, Limited or dev-disabled devices, and only for the affected host in a
  multi-device run; falls back to the app UI query when SceneGraph reads keep failing. The `snapshot` step takes
  `nodes`, a list of node ids, so `restore` can write node fields back ([flows](./e2e/flows.md),
  [app state](./e2e/app-state.md)).
- **Device lane:** a run that stops early now says why (no device output for N s, or a runtime error in a named
  suite) instead of a generic deploy or device error ([CI integration](./guide/ci.md)).
- **Skills:** the shipped skills are refreshed against the current device, MCP, Studio, e2e and init behavior, and a test
  now checks their limits (idle timeout, hook ports, MCP caps, exit codes) against the code. `skills install` migrates
  older flattened installs to the current layout (see upgrade notes).
- **Warnings:** the headless lane warns when it meets a Task component. With a stock engine or stock Rooibos, brighttest
  prints one warning when `globalFields` seeding or a bare `@deviceOnly` will be ignored
  ([engines](./guide/engines.md)).
- **Engines:** the headless engine and the Rooibos fork are pinned to exact `-bt.1` builds (`@ramonlobo/brs-node`
  2.7.1-bt.1, `@ramonlobo/rooibos-roku` 5.17.0-bt.1, Rooibos 5.17). The engine's undocumented `rt-http-fixtures.json`
  hook is removed (use the network fault proxy, see [net faults](./guide/net-faults.md)), and floats now print the way
  a device prints them, so output that compared against the old float text may differ.
- **Docs:** the short pages are now the default at the usual URLs, and the original full pages are under `/full/`. `llms.txt` and the `.md` twins stay on the full pages.
- **Studio:** while the live capture-card feed is on, a hint says it holds the capture card (macOS lets one app configure the card, so ffmpeg or OBS cannot open it) and points to Device screenshots as the way out.
- **Device lease:** the wait line for an interactive holder such as Studio now shows an estimate based on its yield window instead of an unknown ETA, and `device watch --once`, `--plain` and the non-terminal loop print the interactive-holder line that was only in `--json` and the live screen.
- **Studio:** the net requests route reports `agentHellos` and `netHellos` next to `hellos` (their sum), so the count no longer disagrees with `/api/state`.

### Fixes
- **Studio:** node boxes now line up with the picture for apps whose manifest sets `ui_resolutions=hd`. They were drawn at
  two thirds scale because Studio used the TV output mode (1080p) instead of the 1280x720 space the app lays out in.
- **Studio:** started through `npx brighttest studio`, Studio now stops within a few seconds when the npm process that
  started it dies from a signal npm cannot forward (SIGKILL, a timeout wrapper), instead of keeping the port and the
  lease. Studio also shuts down cleanly on SIGHUP.
- **Instrument:** the app agent retries a failed hello to the hub after 2, 2, 5 and 5 s (then every 30 s) instead of 30 s,
  so the first `app_state_set` no longer waits about 22 s. Rebuild the instrumented app.
- **Instrument:** `instrument.state.redact.paths` is now applied on the device to dispatch-payload values of a wrapped
  dispatch, so those values no longer cross the LAN and `?raw=1` shows the placeholder. Rebuild the instrumented app.
- **Docs:** the device lease guide, the multi-agent guide and the device-safety skill now give the order of operations: `device lock` presses Home twice, so lock, install, then launch (or `device lock --no-hygiene`), and `e2e run` launches but never installs.
- **MCP:** the session hub window now works when the MCP server runs inside `brighttest device with`; it no longer fails with `LEASE_LOST` on every call.
- **Doctor:** `brighttest doctor` now checks the hub port and host from `instrument.hub` in `brighttest.json` (default port 8790), binds that exact port, and reports an invalid `instrument.hub` as a failing `hub-config` check. `--json` adds `hub.portSource` and `hub.hostSource`.
- **MCP:** `net_requests` and `net_mock` now fail with `NET_CONFIG`, naming the file, when `brighttest.json` exists but cannot be parsed, instead of silently refusing every request with a 403. The docs now say the config is read once per session and that the first `app_state_set` can wait for the app agent hello.
- **Sideload:** `instrument build --sideload` (and the installer calls behind `e2e` Delete, screenshots and inspect) no longer fails with `fetch failed` / EPIPE when the device closes the connection after its authentication challenge. Both requests send `Connection: close`, the challenge for a package is a bodyless request so the package is uploaded once, and a failed install request now goes through the documented Delete-and-retry-once path. The message names the failing step and the error code (for example `POST /plugin_install (authenticated) failed: EPIPE`), never the password.
- **Assess:** the summary and `census.json` no longer seem to disagree on the task count: assess prints `N tasks (M extend Task directly)` and adds `census.directTasks`; `census.md` labels both numbers. A truncated scan now names the skipped files (sensitive names and files over the size cap, with the reason, the cap and the size) in the text summary, `assess.md` and `scan.skipped` in JSON; sensitive files are listed by path only.
- **CLI:** `brighttest skills list | head` (any command whose reader closes the pipe early) no longer prints an `Error: write EPIPE` stack trace; it exits 0 quietly. Other stdout write errors still show.
- **CLI:** `brighttest mcp --help` now lists all 15 tools (it left out `app_state_get`, `app_state_set` and `app_state_snapshot`); the list is read from the tool registry.
- **Feature report:** the Notes column of the members table showed `[object Object]` for nodes with notes (for example a node that was not classified). Notes now render as readable text for a string, a list, or an object with `text` or `message`.
- **Studio:** the Run button now runs `waitForAgent`, `setState`, `snapshot`, `restore`, `callFunc` and the network steps (`mockHttp`, `waitForRequest`, `assertRequest`, `recordHttp`, `clearHttp`) through Studio's instrument hub, set up as `e2e run` does; they used to fail with `STATE_NO_HUB`. A flow that needs the hub when Studio has none (no `BRIGHTTEST_HUB_TOKEN`, pool mode, hub failed) now fails before its first step with the hub's own message. The flow's net rules are removed and the proxy's unmatched mode is restored after the run, and the per-step screenshot and tree capture go through the lease-guarded device.
- **Init:** `brighttest init` no longer writes `!source/main.brs` into `sourceGlobs` when the app has a plain `source/main.brs`. The exclusion removed the file from every lane: helpers defined in it failed to compile in tests, and `--coverage` left it out of the coverage total. The default scene lane still drops it at run time. Existing `brighttest.json` files keep their entry; delete it if you want the file back on the other lanes.
- **Engines:** `BRIGHTTEST_ENGINES=<package>` now resolves each engine kind's own package. A package name of the other kind picks the same flavor (patched or stock) of this kind, and the not-found hint names the package that was looked up.
- **Headless coverage with the state agent:** `--coverage` no longer fails now and then (about 1 run in 14) after a 150 to 230 second stall with `RUN CRASHED`. The injected runtime is no longer coverage-instrumented.
- **E2E and Studio:** focus navigation keeps pressing through a keyboard-style control whose cursor moves inside one focused
  node; the focused selector picks the deepest node; launch with params reaches an already running channel
  ([flow reference](./e2e/flows.md)). Studio serves the last tree instead of an error on transient read failures.
- **CLI:** `brighttest devices --help` prints usage instead of scanning the LAN. `studio --help` now says `--simulator` uses the auto engine (the patched engine when installed, else the bundled stock one), and `mcp --help` lists `app_state_set` and `app_state_snapshot` among the tools that open a net window.
- **Instrument:** `instrument build --sideload` takes the device from `--host`, then `ROKU_HOST` in the shell, then the project `.env`, like `builds install`. The device cache is still not used.
- **Instrument:** `instrument build --reuse` no longer prints a `TOKEN_MISMATCH` note saying `--allow-token-mismatch` was given when you did not pass it.
- **State:** `e2e` state steps and MCP state reads hold a hub watch, so the app agent leaves its slow idle sampling cadence and a read no longer returns a stale snapshot.
- **Device:** `device watch --for` now ends the live watch screen in a terminal; before only the plain output honored it.
- **Issue:** `issue check` and `issue redact` given a directory say `<path> is a directory; pass the files to check ... or - for stdin` instead of `cannot read: EISDIR`.
- **Redaction:** a single 1 MB line is redacted in seconds instead of minutes. npm package specs (`@scope/name`) and Roku model numbers or `model` values are no longer replaced by a name placeholder; hosts, tokens, emails and secrets next to them are still redacted. Serial values written as `serial: v` or `Serial Number: v` are masked.
- **Studio:** the builds upload honors `?filename=` (the `X-Build-Filename` header still works), and the State edit field accepts a string wrapped in double quotes without storing the quote characters.
- **Studio:** the Record layout grid has its own label and test ids (`record-layout-grid`, `record-layout-live`), so they no longer duplicate the Inspect grid, and a saved layout drops tiles that no longer exist.
- **Docs:** 14 mismatches between the full guides and the code are fixed, among them the doctor warning with several cached devices, the 16 MCP tools, `@SGNode` suites running headless by default and the `--simulator` engine.

### Upgrade notes {#upgrade-0-8-0}
- Re-run `npx brighttest skills install` once; see [Migrating from older installs](./guide/agent-skills.md#migrating-from-older-flattened-installs).
- If CI starts failing on the device lane, look for runs that stopped before the final result line, and for tests that
  crashed; they used to count as passes. See [CI integration](./guide/ci.md).
- If a run now fails on a CRASH or FAIL entry in Rooibos's final test report (for example a crash in an `@SGNode`
  `beforeEach`) while the totals said Success, fix that spec.
- If a headless scene run now fails with RUN CRASHED, fix the runtime error printed just above the
  `EXIT_BRIGHTSCRIPT_CRASH` line.
- If a run now fails because an `@async` case in an `@SGNode` suite never finished, make that case call `m.done()` before
  its timeout. See [SceneGraph async tests](./writing-tests/scenegraph-async.md).
- Studio: pass `--host <ip>` (or set `ROKU_HOST`) when several devices are cached, and make sure the dev password is
  available (`--password`, `ROKU_PASSWORD`, a project `.env` or the device cache). `brighttest devices` finds Rokus on your network (SSDP) and saves the dev
  password; Studio can then connect without `--host` only when that is the only cached device.
- E2E flows: give launch params as flat keys with string, number or boolean values ([flow reference](./e2e/flows.md)).

[Full diff](https://github.com/Ramon-Lobo/brighttest/compare/v0.7.0...v0.8.0)

## v0.7.0 - 2026-07-23 {#v0-7-0}

### Features
- **E2E:** assert playback state through the ECP media player, with steadier reads while video plays
  ([flow reference](./e2e/flows.md)).
- **CLI:** `brighttest -v` / `--version` prints the installed version.
- **Examples:** a streaming sample app with on-device video e2e.

[Full diff](https://github.com/Ramon-Lobo/brighttest/compare/v0.6.0...v0.7.0)

## v0.6.0 - 2026-07-23 {#v0-6-0}

### Features
- **Studio:** `brighttest studio` opens a live device mirror with a node overlay, a flow editor with an on-device
  runner, and run history with trace frames kept on disk.
- **E2E:** `runFlow` step for reusable subflows ([flow reference](./e2e/flows.md)).
- **Devices:** `brighttest devices` finds Rokus on your network (SSDP) and saves the dev password so Studio can connect
  without `--host`.

[Full diff](https://github.com/Ramon-Lobo/brighttest/compare/v0.5.0...v0.6.0)

## v0.5.0 - 2026-07-23 {#v0-5-0}

### Features
- **E2E:** `wait` and `assertField` steps; `inspect` shows field and child detail ([flow reference](./e2e/flows.md)).

[Full diff](https://github.com/Ramon-Lobo/brighttest/compare/v0.4.0...v0.5.0)

## v0.4.0 - 2026-07-23 {#v0-4-0}

### Features
- **E2E:** inspect a node's fields and build assertions from them, with a flow authoring skill
  ([authoring](./e2e/authoring.md)).

[Full diff](https://github.com/Ramon-Lobo/brighttest/compare/v0.3.0...v0.4.0)

## v0.3.0 - 2026-07-14 {#v0-3-0}

First tagged release. It lists only what was added after the untagged npm releases 0.1.0 to 0.2.0, which are not
repeated here. Those releases shipped the headless, device and cross-check lanes, the live reporter, the coverage
table, `@deviceOnly`, global context, agent skills, `init` and several ANSI output fixes.

### Breaking changes
- **CLI:** requires Node 22 or later (the engine crashes on Node 18 and 20). [Upgrade notes](#upgrade-0-3-0)

### Features
- **E2E:** on-device lane (`brighttest e2e`) with scripted flows, `record` to scaffold a flow, focus path-finding and
  text entry, build-time id injection, multi-device runs with a deep-link matrix and per-host passwords, and `--video`
  session replay ([overview](./e2e/index.md), [flow reference](./e2e/flows.md)).

### Fixes
- **Reporter:** tests with long names are counted correctly.

### Upgrade notes {#upgrade-0-3-0}
- Upgrade to Node 22 or later.

[Full diff](https://github.com/Ramon-Lobo/brighttest/compare/a8fe9d2...v0.3.0)
