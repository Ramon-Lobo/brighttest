# Changelog

All notable changes for users of brighttest. Internal refactors, tests and CI changes are left out.
Versions follow semver; while on 0.x, a minor release may contain breaking changes, always listed first.

## Unreleased {#unreleased}

### Improvements
- **RSG 2.0, `brighttest ts`:** runs the project's own Jest (TypeScript components) as a child process on the project's Node and reports it in brighttest's format: a summary, an optional JUnit file with one `brighttest.ts` suite (`--junit`), and with `--coverage` a separate "Coverage: TypeScript" table and LCOV file (`--ts-lcov`, default `coverage/ts/lcov.info`), never combined with BrightScript coverage. Results come from Jest's `--json --outputFile` file; it fails closed (exit 1) on a failed test, a suite that failed to run, a missing or unreadable results file or no tests, and exits 3 when coverage was asked for and Jest wrote no `lcov.info`. New config block `ts`. Without the subcommand nothing changes. See [CLI reference](/guide/cli-reference#brighttest-ts).
- **RSG 2.0, `--ts` on the headless lanes:** `brighttest [--coverage] --ts` runs the BrightScript lane, then the project's Jest, and reports both: the `--junit` file gets a second suite `brighttest.ts` after the existing one, `--coverage` prints a "Coverage: BrightScript" and a "Coverage: TypeScript" table (each with its own total, never combined), and the TypeScript LCOV goes to `--ts-lcov` (default `coverage/ts/lcov.info`) while `--lcov` stays BrightScript only. The exit code is the worse of the two parts. `--ts` with `--device`, `--cross-check` or `--shards` exits 2. Without `--ts` nothing changes. See [CLI reference](/guide/cli-reference).
- **RSG 2.0, experimental `--ts-host`:** opt-in headless flag that runs the built TypeScript bundle (manifest `ts_path`) next to the BrightScript app, so a spec can write an anchor node's input fields and read the bundle's output fields and tree edits. Scene lane only; fails closed with `BT-RSG2-UNSUPPORTED` for a `roku.*` member it does not provide; not checked on a device. Off by default, nothing changes without it. See [RSG 2.0](/guide/rsg-2-0#running-the-typescript-bundle-headless-experimental).

## v0.10.2 - 2026-12-21 {#v0-10-2}

### Improvements
- **State commands keep the running app:** a bare `brighttest state get`, `state set` or `state snapshot` takes its own short lease but presses no Home (only `device with` and `e2e run` do), so it reads or changes an app that is already running. When no app is running, `state get` exits `1` with the device's `Channel not running` message. This was already the behavior; it is now documented and pinned by tests.
- **RSG 2.0 (TypeScript SDK):** new page [RSG 2.0 (TypeScript SDK) and brighttest](/guide/rsg-2-0) on what brighttest covers (the BrightScript half; the headless engine does not run TypeScript). `brighttest assess` reports `project.rsg2` for a project with `rsg_version=2.0`, a `roku-config.*` file or an `@roku-sdk/*` dependency, and warns on an absent, older than 1.3 or unknown `rsg_version`. A headless or cross-check run on such a project prints one note that TypeScript components are not executed; exit codes are unchanged.
- **Engines:** pins `@ramonlobo/brs-node` 2.7.3-bt.9 and `@ramonlobo/rooibos-roku` 5.17.0-bt.8. Grid, list and target-group item components are reused when the content is set again (fewer node creations on a content refresh), leftover items carry the label of the test that created them, and a node made with `createObject("roSGNode")` in a component or the Scene reports its creator as `getParent()` (main thread and Task contexts are unchanged).
- **Headless (opt-in sharding):** `--shards <n|auto>` (or `"shards"` in `brighttest.json`) runs the spec files in several engine processes at once and merges the results, which shortens a large suite on a runner with spare CPUs. Spec files stay whole and in order, balanced by earlier run times or test counts; each shard gets its share of the memory budget. JUnit becomes one file, coverage one table and one LCOV (the union of the shards' lines), and any failed or crashed shard fails the run and is named. A failure after the first shard is checked by running every spec once in one process, so a spec that depends on state left by another spec is caught (`shardGroups` keeps such specs together). Without the flag nothing changes. See [Sharding the headless lanes](/guide/cli-reference#sharding-the-headless-lanes).
- **Examples:** the example apps now declare `rsg_version=1.3` in their manifests (`legacy-app` keeps no value, as the old-default case). The headless lane ignores the value.

### Fixes
- **Leftovers report:** an item created in one test and started during another reads "created in X, started while Y was running"; an animation the engine starts itself reports its container's start location; locations inside the Rooibos runner are no longer printed (needs brs-node 2.7.3-bt.8 and rooibos-roku 5.17.0-bt.8).
- **Cross-check:** `agree` now counts every test that ran in both lanes. A test whose name is long enough to cut Rooibos's `END It:` line (it loses its `(PASS)`) was left out of the comparison, so `agree` fell short of the test count and the "all N shared tests" line was too low; it is now matched by the full name on the `It:` line, and its result comes from the report tree. Two tests with the same name in one describe are also counted separately. Fixes #832.
- **Device lanes:** the abort printout now shows every backtrace frame, with its `file/line:` line, when the device prints other console lines (a blank line, a second `Runtime Error:` line, a debugger log line) between `Backtrace:` and `#0`. Those lines stay in the printed block in their original order. The saved console was always complete. Fixes #837.
- **CLI:** a `testsFilePattern` that matches no `.bs`/`.brs` file now prints one line (`brighttest: <message>`) and exits 2 instead of an uncaught exception with a stack trace and exit 1; `brighttest --help` now says that `testsFilePattern` selects the spec files for every lane, as a glob relative to `rootDir` or an absolute path. Fixes #833.
- **Device lanes:** `--device` and `--cross-check` now pass the dev password to the Rooibos child through its environment (`ROKU_PASSWORD`) instead of a `--password=` argument, so it no longer shows in the process list of the machine. The password sources are unchanged (`--password`, `ip:pw`, `ROKU_PASSWORD`, the cache).
- **Engines:** an old engine copy in a parent `node_modules` (for example in your home folder) no longer replaces brighttest's pinned engine without a word. The engine search order is unchanged, so a project can still pin its own engine, but a run that uses a copy outside brighttest's own install now prints its folder on a second line after `engine:`. When that copy's version also differs from the one brighttest depends on, one warning names both versions and how to remove the copy. `brighttest doctor --engines` reports the same warning. Exit codes are unchanged. See [Engines](/guide/engines#a-stale-engine-copy-outside-brighttest).

[Full diff](https://github.com/Ramon-Lobo/brighttest/compare/v0.10.1...v0.10.2)

## v0.10.1 - 2026-12-10 {#v0-10-1}

### Improvements
- **Headless speed and CPU:** the engine no longer spins while it waits: `Sleep()` blocks instead of using a core, and the scene loop sleeps while a Task fan-out slot is full. It also skips work nobody reads: no frame read-back or post when nothing consumes frames, and writing a value a field already holds no longer re-runs the layout (`BRS_LAYOUT_SHORTCUTS_DISABLE=1` turns the layout shortcut off). A node costs less memory at creation, and the coverage lane's LCOV print phase is much faster.
- **Headless build:** the brighterscript build step is faster on large projects. The build child memoises `Program.getFirstScopeForFile`, bsc's hottest function, and drops the memo whenever a file or scope changes. The staged package is byte-identical and errors are reported unchanged. `BRIGHTTEST_BSC_MEMO=0` builds with the stock compiler.
- **Engines:** `@ramonlobo/brs-node` 2.7.3-bt.7 (was 2.7.3-bt.5) and `@ramonlobo/rooibos-roku` 5.17.0-bt.7 (was 5.17.0-bt.6). Everything above that mentions the engine comes from these two builds.

### Fixes
- **Headless (scene lanes):** a suite that drops a detached node no longer leaves it alive and observing. At the suite boundary the engine releases the focus pointers and the kept-alive list that held it, and forces a garbage collection once many observing nodes are alive, so dropped nodes stop reacting to Scene and global field writes and slowing later suites. The release runs inside the Leftovers hook, so it happens in every mode except `--leftovers off`. To rule it out, set `BRS_RELEASE_DETACHED_DISABLE=1` (no release) or `BRS_RELEASE_GC_THRESHOLD=0` (no forced collection). See [Timers and leftovers](/writing-tests/timers-and-leftovers).
- **Headless (scene lanes):** a field write mirrored from a Task is no longer echoed back to its own thread.

[Full diff](https://github.com/Ramon-Lobo/brighttest/compare/v0.10.0...v0.10.1)

## v0.10.0 - 2026-12-09 {#v0-10-0}

### Breaking changes
- **Headless:** with a patched engine, the default heap of the engine's app thread is now lower than the single cap it replaces (for example 7.9 GB runner: 4096 to 2048 MB with `--coverage`, 6067 to 2483 MB without). A suite whose app thread needs more now stops with `ENGINE OUT OF MEMORY`. See the upgrade notes below for every number and how to get the old behavior back. [Upgrade notes](#upgrade-next)
- **Headless:** a `--max-old-space-size` in `NODE_OPTIONS` no longer applies to headless runs (it silently overrode the per-isolate caps). It is removed from the engine's environment with one warning; use `engineHeapMb` or `engineHeapBudgetMb` in `brighttest.json` instead.

### Improvements
- **Memory and speed (headless):** the engines now use far less memory and time on large suites. On a 3500-test suite on a 2 vCPU / 7.9 GB Linux VM, the default lane peaked at 6.8 GB and ran out of memory at about 926 tests before, and now finishes with a 2.1 GB peak in 220 s. The coverage lane was killed for lack of memory at about 262 tests before, and now finishes with a 2.8 GB peak in 390 s. The gains come from less memory per node, no spinning idle waits, constant-time message queues, faster Task round trips (up to about 50x on a micro test), and the coverage change below. See [troubleshooting](/guide/troubleshooting#ci-memory-for-the-headless-coverage-lane).
- **Heap budget per isolate (headless):** the engine's app thread, coverage task and Task hosts each get their own heap cap, derived from the machine's memory, instead of one `--max-old-space-size` for all of them, so V8 no longer keeps garbage up to a very high limit on the small isolates. `engineHeapMb` still wins (one cap for every isolate); the new `engineHeapBudgetMb` (`{ "app", "coverage", "task" }`) sets one role. It is validated only when used and warns when a value is above the machine's memory. Needs the patched engines; a stock engine warns. See [troubleshooting](/guide/troubleshooting#headless-engine-runs-out-of-memory).
- **Coverage hit counts (headless):** `--coverage` now reports each line, function and branch once per component instance by default, which bounds the engine's message queue on hot code (a 256k-iteration loop went from 304 s / 4.3 GB to about 9 s / 0.4 GB with the same covered lines). Coverage percentages are unchanged, but the `DA:`, `FNDA:` and `BRDA:` counts in the LCOV are now 1 per component instance. Set `coverageHitCounts: "exact"` in `brighttest.json` for per-execution counts at the old memory and time cost; an older or stock engine warns and ignores it. The else arm of an else-if ladder is no longer lost in the default mode.
- **Leftovers report (headless):** a run now reports the Timers, Animations and Tasks a suite started and left running (a `Timer` you never stop keeps firing into later suites and keeps its node tree in memory; a device frees it, the simulator cannot). After the failures a `Leftovers` section names each suite, the test and the file and line that started each item, mapped back to your `.bs` (`Timer at source/tests/Leaky1.spec.bs:15`); the JUnit file gets a `brighttest.leftovers` property and a `<system-out>` block. The verdict and exit code do not change. `--leftovers stop` (or `"leftovers": "stop"`) also stops them when the suite ends, `--leftovers off` skips the check. See [Timers and leftovers](/writing-tests/timers-and-leftovers).
- **Engines:** `@ramonlobo/brs-node` 2.7.3-bt.5 (was 2.7.3-bt.2) and `@ramonlobo/rooibos-roku` 5.17.0-bt.6 (was 5.17.0-bt.2; bt.3 must not be used). Besides the items above: posts and field writes from a Task keep their order, a Task that runs out of memory ends the app cleanly, the root `m` and Task snapshots have correct lifetimes, and a component's root `m` stays alive across nested calls, which fixes coverage-only timeouts in suites that use `roUrlTransfer`.

### Fixes
- **Headless (both lanes):** a brighttest process that is killed without a chance to clean up (SIGKILL, a timeout wrapper, an out-of-memory kill) no longer leaves its engine running. The engine ends itself and its helpers within about a second; before, orphans kept using a full core and several GB for 25 minutes or more. See [troubleshooting](/guide/troubleshooting#headless-coverage-says-coverage-step-failed).
- **Headless:** two runs of one project at the same time no longer empty each other's build (`Cannot zip package: missing manifest file`). The first run keeps `.brighttest/<lane>/`; a run that finds it in use stages in `.brighttest/<lane>.<pid>/` and removes it on exit. See [troubleshooting](/guide/troubleshooting#cannot-zip-package-missing-manifest-file-when-runs-overlap).
- **Headless coverage:** an engine worker that runs out of heap mid-run is now reported as `ENGINE OUT OF MEMORY after N test(s) (engineHeapMb M per isolate)` (the line names the budget) with the engine's error line and a hint, instead of only `RUN CRASHED (process exited with code 1)`. The interrupted test is not counted as failed, and its in-flight request is listed apart under `Network failures`. Exit **3** when every completed test passed, else **1**. See [troubleshooting](/guide/troubleshooting#a-worker-runs-out-of-heap-in-the-middle-of-the-run).

### Upgrade notes {#upgrade-next}
- **Headless heap:** before, every isolate got one `--max-old-space-size`; now the app thread gets what is left of 3/4 of the memory, kept between 2048 and 4096 MB. Coverage lane: 4 GB machine 3072 to 2048 MB, 7.9 GB runner 4096 to 2048, 16 GB 6144 to 4096, 32 GB or more 8192 to 4096. Without `--coverage` (scene lane): 7.9 GB runner 6067 to 2483, 16 GB or more 8192 to 4096. To get the old behavior back, set `engineHeapMb` in `brighttest.json` (one cap for every isolate, for example `"engineHeapMb": 8192`), or raise only the app thread with `engineHeapBudgetMb` (`{ "app": 6144 }`). Replace any `--max-old-space-size` in `NODE_OPTIONS` with these keys.
- If a script compares LCOV hit counts, expect 1 per component instance, or set `coverageHitCounts: "exact"`.

[Full diff](https://github.com/Ramon-Lobo/brighttest/compare/v0.9.0...v0.10.0)

## v0.9.0 - 2026-12-05 {#v0-9-0}

### Breaking changes
- **Headless coverage:** a run whose tests all passed but whose coverage step failed and left no LCOV now exits **3** (was 1). Scripts that treat any non-zero code the same are unaffected; scripts that test for exactly 1 should also accept 3. See [troubleshooting](/guide/troubleshooting#headless-coverage-says-coverage-step-failed). [Upgrade notes](#upgrade-unreleased)
- **Net capture:** a bare number for `--duration` (such as `60`, which meant 60 ms) is now refused with exit 2 and asks for a unit (`60s`, `2m`, `500ms`). Its own exit 2 refusals (not argument-parser or lease errors) now start with a code (`USAGE`, `NO_HUB_TOKEN`, ...). `device with` and `device lock` now reject unknown options such as `--duration` with exit 2 (use `--max`); `device with --duration 2m` used to be ignored and run with the default 60 min hold. See [network recipe](/guide/network-recipe#watch-an-app-s-traffic-from-the-cli).
- **E2E:** flow steps are checked when the flow is parsed. Unknown step keys fail instead of being ignored, counts (`count`, `max`, `maxPresses`) must be whole numbers from 1 to 1000, and timeouts whole seconds from 1 to 3600 (`1.5`, `0` and out-of-range values are rejected; `wait` takes 0 to 3600000 ms). Text fields stay strings, so `007` is no longer turned into 7. The parser also fails with a line number on a mis-indented step, a duplicate key in one block or leftover top-level content (it used to drop the rest of the flow silently). A folder named `screens` can no longer be run as `e2e screens`; use `e2e ./screens`. See [flow reference](/e2e/flows#steps).
- **CLI:** the main command is strict: an unknown flag or subcommand (with a closest-match hint), a value flag with no value, a non-numeric `--timeout`, a missing `--config` file and invalid config JSON now exit 2 and name the problem. Before, they were ignored, fell back to defaults or printed a stack trace.
- **Headless:** a pass now needs proof the run finished. The scene lane needs the summary, result or shutdown marker; the lane without SceneGraph fails on a non-zero engine exit and needs the result line of this run; and the driver honours suite and group level `@ignore` and `@only`, so test counts can change. A stale JUnit file is deleted before the run, and a timeout or abort writes a failing JUnit.
- **Cross-check:** `--cross-check` now fails (exit 1) when either leg is incomplete: the headless leg was stopped, died on a signal or ran fewer tests than it declared; the device run printed no `[Rooibos Result]` line; a lane produced no results; or headless tests did not run on the device and are not an explained skip (`BTNet_` and `BTMedia_` suites). See [headless vs device](/writing-tests/headless-vs-device#verifying-fidelity-cross-check).
- **CLI:** `net list --studio` lists the newest 100 rows by default (it listed up to 500); `--limit` still takes 1 to 500. See [CLI reference](/guide/cli-reference#net-list-studio).

### Security
- **Masking:** `net list`, `net show`, `net list --studio` and the lines `net capture` prints now mask URL fragment parameters (`#access_token=...`) and URLs inside error text, like query values; the `--out` NDJSON is unchanged. Studio's network list and every HAR file (Studio export, `--net-record`, `recordHttp`) strip `user:pass@` from request URLs. See [CLI reference](/guide/cli-reference#brighttest-net-list-and-brighttest-net-show).
- **MCP:** `app_state`, `app_state_get` and `app_state_snapshot` now mask values under sensitive key names and under `instrument.state.redact.paths` (shown as `<redacted:key>`), as Studio does; before, MCP returned them in the clear. An unreadable agent node is `STATE_UNREADABLE` (was `STATE_NOT_PUBLISHED` in `app_state_get`). `net_requests` rows gain `bytes`. See [MCP](/guide/mcp).
- **Net proxy:** credential headers are dropped when a redirect leaves the original origin.
- **Dependencies:** `cross-spawn` and `decode-uri-component` are overridden past advisories that affected production installs. The skills installer deletes only inside its own root folder.

### Features
- **Screen maps and focus routes:** `e2e screens check [<file|dir>...]` validates map files offline. `e2e screens learn --name <name>` captures a draft map with arrow keys (device lease, no Home press, asks first or needs `--yes`, `--dry-run` presses nothing); it walks focus back to the start, names the map after the screen's outer node when `--name` is omitted, and refuses a duplicate name. `learn --via <flow>` reaches the screen with an authored flow, so screens behind Select can be learned; it takes the lease once, with the Home press `e2e run` makes. `e2e run --save-learned` writes draft maps from the run's focus moves. Edges may now use the key `Select` on an exit to a named screen (format still `brighttest-screen/v1`, but older versions reject such a map and `e2e screens check` exits 3 there). Maps listed in `e2e.screens` now steer `focus:`, and a press that contradicts a map fails with `ROUTE_DRIFT` (the code now shows in the console line). See [screen maps](/e2e/screen-maps#learn-a-map-on-a-device) and [CLI reference](/guide/cli-reference#e2e-screens-learn-and-e2e-screens-check-host).
- **E2E `focus:`:** plans its route from the settled tree (fewest guesses, then fewest presses), re-plans when focus lands elsewhere, backtracks when a node has no exit toward the target, steers by scene-space positions so nested layouts work, and can cross screens with the new `screen: <name>` key. Flows in one `e2e run` also learn failed presses from each other. A tight budget ends with `gave up after <n> presses`; the `not converging` guard is gone. See [flow reference](/e2e/flows#focus-navigation).
- **Agent skills:** the new `writing-focus-route-maps` skill covers writing and reviewing screen maps. See [agent skills](/guide/agent-skills).
- **App state from the shell:** `brighttest state get` reads the app's published state over ECP (masked, `--wait` defaults to 0). `state set` changes it (`--path` with `--value`, `--string` or `--value-file`, or an atomic `--ops-file`; `--layer`, `--dry-run`, `--yes`) and `state snapshot --out <file>` copies it to the masked fixture Studio loads. `state set` and `state snapshot` need `BRIGHTTEST_HUB_TOKEN` and a confirmation, and there is no restore. `state get --studio` and `net list --studio` read through the Studio that holds the device (no lease; exit `69` none, `75` non-Studio holder). See [app state](/e2e/app-state#change-state-from-the-command-line) and [CLI reference](/guide/cli-reference#brighttest-state-set).
- **Net capture:** `brighttest net capture` watches an app's live traffic under the device lease: one masked line per request, an NDJSON log and optional `--har`, with `-- <command>` to run a command under the same lease (an `e2e run` inside it no longer starts a second hub). `net list` and `net show` read a capture offline, masked, with no bodies printed. See [network recipe](/guide/network-recipe#watch-an-app-s-traffic-from-the-cli) and [CLI reference](/guide/cli-reference#brighttest-net-capture).
- **Device lease:** `device ask-release` asks the holder to let go (an idle Studio yields within about a second; nothing is forced). The foreground advisory now says the dev channel was already in front and ends with `Last brighttest activity here: ...`, and the wait line prints before a short wait can time out. See [device lease](/guide/device-lease#foreground-advisory).
- **Studio:** `studio --host` with no value shows a device picker; several cached devices and no `--host` now starts with no device instead of exiting; connecting from the Devices page creates the instrument hub; and the screen monitor shows "No device connected" instead of a broken image. Server capture serves a capture card as MJPEG (`--feed-list`, `--feed <device>`, `studio.feed`) with fixes for device naming, stuck devices and stalled frames. `GET /api/state` reuses a recent tree read (`treeAgeMs`, `?fresh=1` forces a new one). See [Studio](/guide/studio).
- **Config:** `brighttest.json` has a JSON schema (`schema/brighttest.schema.json`) for editor completion, and `engineHeapMb` sets the headless engine heap (scene, coverage and cross-check lanes default to the smaller of 8192 MB and three quarters of memory). See [quick start](/guide/getting-started#configure-optional) and [troubleshooting](/guide/troubleshooting#headless-engine-runs-out-of-memory).
- **Engines:** `@ramonlobo/brs-node` 2.7.3-bt.1 (was 2.7.1-bt.1), `brs-node` ~2.7.3 (was ~2.7.1) and `@ramonlobo/rooibos-roku` 5.17.0-bt.2 (was 5.17.0-bt.1, which also writes the coverage hits to `tmp:/rooibos-coverage-hits.json`).
- **Instrument:** with no hub session and no hub or `/input` activity for 60 s the app agent publishes every four times `publish.intervalMs`, which cuts idle render-thread work, and it retries a failed state ack batch once. See [instrument](/guide/instrument).
- **E2E record:** `e2e record --no-enter-at-prompt` makes Enter at the `t` or `p` prompt only end the answer. See [authoring](/e2e/authoring#record-—-scaffold-a-flow-interactively).

### Fixes
- **Reports:** a `--junit` or `--lcov` path that cannot be written prints `[brighttest <lane>] could not write --junit <path>: <reason>` and exits 1 on every lane (`e2e run` used to stay green). Lease exit codes (75, 77, 78) are never replaced. See [JUnit output](/e2e/scaling#junit-output).
- **Headless:** a passing test with an `@it` name of 59 characters or longer is no longer dropped from the terminal list and `--junit` in a project with an `@SGNode` suite; failing long-named tests and `@params` rows keep their full names and are placed by source line, and a run that streamed fewer tests than Rooibos counted fails instead of undercounting. See [common mistakes](/writing-tests/mistakes#very-long-it-describe-names).
- **Headless coverage:** the default `--coverage` heap is now a per-isolate budget, so two isolates no longer ask for more memory than the machine has (an explicit `engineHeapMb` still wins), and a crash while the coverage results are handed over ends with `COVERAGE STEP FAILED: all N test(s) passed` instead of `RUN CRASHED`. See [troubleshooting](/guide/troubleshooting#ci-memory-for-the-headless-coverage-lane).
- **Coverage signals:** a SIGTERM, SIGINT or SIGHUP during a `--coverage` or headless scene run now prints the pass and fail tally so far, and a heap overflow while the coverage results are saved names `engineHeapMb`.
- **E2E:** one failing host no longer drops the other hosts (summary, output and JUnit cover every host); log assertions fail with "capture lost" when the device console closes; probes are bounded by the step's timeout; and `--cross-check` runs its two legs at the same time.
- **Memory and size limits:** the net proxy keeps at most 64 MB of bodies in memory and spills older ones to disk, and the Studio profile pull is capped at 64 MiB (HTTP 413 above). The MCP server stops a live tool call when the client sends `notifications/cancelled`.

### Upgrade notes {#upgrade-unreleased}
- If a CI step tests for exit code 1 on a headless coverage run, also accept 3: it means every test passed but the
  coverage step failed and no LCOV was written. See [Troubleshooting](./guide/troubleshooting.md#headless-coverage-says-coverage-step-failed).
- Pass a unit to `net capture --duration` (`60s`, not `60`), use `--max` instead of `--duration` on `device with` and `device lock`, and fix any flow the stricter parser now rejects.
- Scripts that passed a misspelled flag, a bad `--timeout` or a missing `--config` file used to run on regardless; they now exit 2. Headless run counts can change because suite and group `@ignore` and `@only` are honoured.

[Full diff](https://github.com/Ramon-Lobo/brighttest/compare/v0.8.0...v0.9.0)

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
