# Config keys, `init` and `skills install`

Evidence: checked against `lib/config.js`, `bin/cli.js` (`INIT_HELP`, `SKILLS_HELP`) and `docs/guide/cli-reference.md`.
Not device-verified.

## More `brighttest.json` keys

All optional. Full reference: `docs/guide/cli-reference.md`, `docs/guide/engines.md`.

| Key | Meaning | Default |
|---|---|---|
| `engines` | Which brs-node / rooibos build runs: `auto`, `patched`, `stock` or a package name (per kind: `brsNode`, `rooibos`). Env `BRIGHTTEST_ENGINES` wins. A copy in the working directory or a parent `node_modules` is used before brighttest's own; a differing version prints a warning, also shown by `doctor --engines` | `auto` (patched) |
| `deviceInfo` | Device identity the headless scene lane reports (`model`, `osVersion`, `locale`, `uiResolution`, `connectionType`, `friendlyName`, `country`); unset leaves the engine identity | unset |
| `deviceLease` | Device lease settings: `enabled`, `pool` (hosts for `--device any`), `maxHold`, `wait`, `sessionIdle`, `sessionMax`, `studioIdle`, `studioYield`, `hygiene` | lease on, `wait` 30m, `maxHold` 60m |
| `deviceIdleTimeout` | Seconds without device output before the idle watchdog aborts (`0` disables); `--idle-timeout` wins | 120 |
| `engineHeapMb` | Heap in MB (integer, at least 256) of the headless engine child; the fast headless lane keeps the engine default unless set | min(8192, 3/4 of memory), floor 512; with `--coverage` per isolate: half of 3/4 of memory, at least 4096, at most 8192 and 3/4 of memory |
| `engineHeapBudgetMb` | Per-isolate heap caps in MB, `{ app, coverage, task }` (each integer, at least 256, each optional), for a patched engine with per-isolate caps; ignored when `engineHeapMb` is set; a `--max-old-space-size` in `NODE_OPTIONS` is removed from the engine environment with one warning | derived from memory: app thread 2048 to 4096, coverage task and Task hosts 1536 |
| `coverageHitCounts` | `"first"` or `"exact"`: coverage hit counts per component instance (small, fast; percentages unchanged from rooibos-roku 5.17.0-bt.6, older builds can under-report else arms of else-if ladders) or per execution (costly on hot code); needs rooibos-roku 5.17.0-bt.4+ | `first` |
| `shards` | `1` to `64` or `"auto"`: run the headless spec files in that many engine processes at once on a runner with spare CPUs and memory, and merge JUnit and LCOV (`--shards` wins; see `docs/guide/cli-reference.md`) | unset (one process) |
| `shardGroups` | With `shards`: lists of spec globs that must run in the same shard (for specs that rely on state an earlier spec leaves in the Scene or registry) | unset |
| `leftovers` | `"warn"`, `"stop"` or `"off"`: report, also stop, or ignore the Timers, Animations and Tasks a suite leaves running (headless scene lanes, patched engines only); `--leftovers` wins | `warn` |
| `instrument` | Instrumented-build block: `enabled`, `strict`, `exclude`, `state`, `net` (written by `init --brownfield`; see `instrumenting-a-roku-app`) | off |
| `diagnosticFilters` | Extra BrighterScript diagnostic codes to silence in the test, headless and instrument builds (1107 is always filtered); `instrument build` prints a ready-to-paste line | `[1107]` |

Full key reference: `docs/guide/cli-reference.md`, `docs/guide/engines.md`.

There is no top-level `net` key: HTTP mocking rules live under `instrument.net` and in a flow's `config.net`.

## `init`

`npx brighttest init` writes `brighttest.json`, a first spec (`source/tests/Example.spec.bs`), git-ignore entries and an
npm `test` script; existing files are kept unless `--force`.

- `init --brownfield`: for an app you will not edit. Runs the instrument census and writes the `instrument` block; adds no
  example spec or npm script. An existing `brighttest.json` is merged, not overwritten: valid keys are kept, missing ones
  added, wrong-typed ones fixed (each change listed, a `.bak` kept when it writes); a valid file is left untouched.
  `--dry-run` prints the plan and writes nothing (brownfield only; other modes exit 2). Run it before building even when
  `brighttest.json` exists.
- `init --greenfield`: for a new app; also copies the `BTStore.brs` and `BTHttp.brs` helpers into `source/brighttest/` and
  adds `BT_AGENT=false` to the manifest `bs_const`. Cannot be combined with `--brownfield`.

## `skills install`

```sh
npx brighttest skills install --agent claude --with-hook --with-mcp
```

Merges into what is there and never overwrites files it did not create (`--force` overrides). Also writes an always-on
safety block (device lease, secrets, claims) for each detected agent. `--with-hook` merges the device-lease guard hook into
`.claude/settings.json`; `--with-mcp` merges the brighttest MCP server into `.mcp.json`. Both refuse invalid JSON.
`skills uninstall` removes what install merged. `skills list` shows the bundled skills and detected agents.
