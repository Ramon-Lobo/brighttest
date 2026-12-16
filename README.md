<p align="center"><img src="docs/public/logo.svg" width="120" alt="brighttest logo"></p>

# brighttest

[![npm](https://img.shields.io/npm/v/brighttest.svg)](https://www.npmjs.com/package/brighttest)
[![Test](https://github.com/Ramon-Lobo/brighttest/actions/workflows/test.yml/badge.svg)](https://github.com/Ramon-Lobo/brighttest/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![GitHub](https://img.shields.io/badge/GitHub-Ramon--Lobo%2Fbrighttest-181717?logo=github)](https://github.com/Ramon-Lobo/brighttest)

**Repository:** <https://github.com/Ramon-Lobo/brighttest> · **Docs:** <https://ramon-lobo.github.io/brighttest/> · **Issues:** <https://github.com/Ramon-Lobo/brighttest/issues>

**A unified test runner for BrightScript / Roku SceneGraph apps.** Write your tests once in
[Rooibos](https://github.com/rokucommunity/rooibos) syntax and run them two ways from the same spec files:

- **Headless** (default) — fast, no device, CI-friendly. Runs on the
  [`brs-engine`](https://github.com/lvcabral/brs-engine) BrightScript simulator.
- **On-device** — deploys to a real Roku and runs the same suites on hardware.

Both lanes produce **code coverage (LCOV)**, and a **cross-check** mode runs your suites on *both* lanes
and diffs the results so you can trust the fast headless lane as a faithful proxy for the device.

For **UI journeys**, the additive [`brighttest e2e`](docs/e2e/index.md) lane drives a real Roku like a
user — launch the channel, move the D-pad, type, and assert on the live SceneGraph — from readable YAML
flow files. Deterministic (no AI in the loop), with focus path-finding, screenshots, and session video.

> brighttest is an independent, community tool for testing BrightScript apps. It is **not** affiliated
> with, endorsed by, or sponsored by Roku, Inc. "Roku" and "BrightScript" are trademarks of their
> respective owners and are used here only to describe what this tool works with.

---

## Why

Testing a Roku channel has traditionally meant packaging tests into the app, sideloading to a device, and
reading results back over telnet — slow, hardware-bound, and awkward in CI. brighttest keeps the mature,
maintained pieces of that workflow (the BrighterScript compiler and the Rooibos framework) but adds a
**headless lane** so the vast majority of your tests — including SceneGraph node tests and `onChange`
observer cascades — run in seconds with no device at all.

It is a thin orchestrator over a proven stack, not a new BrightScript engine:

| Layer | Role |
|---|---|
| [BrighterScript](https://github.com/rokucommunity/brighterscript) (`bsc`) | Compiles/validates `.brs`/`.bs` and hosts the Rooibos plugin |
| [Rooibos](https://github.com/rokucommunity/rooibos) | The test framework — `describe`/`it`, mocks, coverage |
| [brs-engine](https://github.com/lvcabral/brs-engine) | The BrightScript + SceneGraph simulator that runs suites headlessly |

## Features

- **One spec, two lanes** — the exact same `.spec.bs` files run headless and on-device.
- **No device required for most tests** — pure logic, data models, and even `@SGNode` node suites
  (with their `onChange` cascades) run on the simulator.
- **Code coverage + LCOV, headless** — feed Coveralls / Codecov / `genhtml` with no hardware.
- **Cross-check fidelity mode** — diff headless vs device results and fail on any divergence.
- **`@deviceOnly` annotation** — mark the few tests that only make sense on hardware; headless lanes skip
  them automatically.
- **Standard Rooibos syntax** — no lock-in; if you already use Rooibos, your tests work as-is.
- **CI-ready** — non-zero exit on failure, JUnit and LCOV reporters, zero device needed for the default
  and coverage lanes.
- **HTTP fixtures, headless** — mock, fault and record `roUrlTransfer` calls from config rules or per test
  with `BTNet_mock` / `BTNet_requests`; see [HTTP fixtures](docs/writing-tests/http-fixtures.md).
- **Adopt an existing app** — `brighttest assess` (read-only report),
  `brighttest features graph` (dependency graph of the app; the `mapping-a-roku-app` skill turns it into a feature tree and test plan),
  `brighttest init --brownfield` / `--greenfield`, and `brighttest instrument build|verify|census` for a
  debug-only instrumented package with a
  release gate; see [Instrumented builds](docs/guide/instrument.md) and [Assess a project](docs/guide/assess.md).
- **On-device E2E** — a deterministic UI-testing lane (`brighttest e2e`) that drives a real Roku via ECP:
  YAML flows, D-pad focus path-finding, text entry, `id`/text/subtype selectors, per-step screenshots and
  session video, plus `inspect`/`record`/`stamp` authoring tools and multi-device + deep-link matrix runs.
- **Studio** — `brighttest studio` opens a local web app connected to a Roku: live SceneGraph, remote, flow authoring
  and runs with a step trace, an app-state inspector and a Profile page; see [Studio](docs/guide/studio.md).
- **Instrumented builds and app state** — `brighttest instrument build` makes a debug-only package without editing
  your source, so flows can read, set and assert app state; `instrument verify` is the release gate. See
  [Instrumented builds](docs/guide/instrument.md).
- **Network and store fixtures, headless** — a fault model for HTTP, HAR record and replay, `roChannelStore`
  fixtures and a Video/Audio state driver; see [Network fault model](docs/guide/net-faults.md) and
  [roChannelStore fixtures](docs/guide/store-fixtures.md). These run headless; on a device, net-mock flows serve mocks through the instrument hub to an instrument build --net package (see [Flows](docs/e2e/flows.md)). The device failure codes of the fault kinds are not device-verified.
- **Shared devices** — a per-device lease so terminals, worktrees, agents and CI jobs queue instead of colliding;
  see [Sharing a device](docs/guide/device-lease.md).
- **Agent support** — `brighttest assess` (read-only project assessment), `brighttest mcp` (MCP server for a
  device) and `brighttest skills install` (agent skills, safety rules and four Claude subagent definitions); start
  with [Adopting brighttest](docs/guide/adopting.md).

## Requirements

- **Node.js** 22+ (the headless and coverage lanes run on the brs-node simulator, which requires Node 22+).
- **A Roku device in developer mode** — only for `--device` and `--cross-check`.

## Install

```bash
npm i -D brighttest
```

This pulls its runtime dependencies (`brighterscript`, `@ramonlobo/rooibos-roku`, `@ramonlobo/brs-node`).

## Quick start

```bash
npx brighttest                                   # headless run (default) — fast, no device
npx brighttest --no-sgnode                       # headless, skip @SGNode suites (fastest inner loop)
npx brighttest --coverage                        # headless + coverage + LCOV (no device)
npx brighttest --coverage --lcov coverage/lcov.info
npx brighttest --junit reports/junit.xml         # headless + JUnit report
npx brighttest --device   --host <ip> --password <pw>            # on-device run + coverage
npx brighttest --cross-check --host <ip> --password <pw>         # diff headless vs device
```

Device commands share a device safely: each takes a per-device lease and queues while another terminal,
worktree, agent or CI job uses it (`npx brighttest device status` shows who; see the
[device lease guide](https://ramon-lobo.github.io/brighttest/guide/device-lease)).

The command exits non-zero on any test failure, so it drops straight into CI. With `--lcov`, a missing
coverage report also fails the run so CI never silently loses coverage.

### Other commands

```bash
npx brighttest assess [dir]                      # read-only readiness report (no device, no network, writes nothing)
npx brighttest init [--brownfield | --greenfield]  # scaffold brighttest.json and .gitignore entries (plain and --greenfield also add a first spec)
npx brighttest instrument census                 # static scan: scenes, tasks, setUrl sites, registry sections
npx brighttest instrument build [--strict]       # debug-only package; never ship it
npx brighttest instrument verify <zip|dir>       # release gate: exit 3 when instrumentation is found
npx brighttest doctor --host <ip>                # device capability check with the exact fix for each failure
npx brighttest net convert <file.har>            # turn a recorded HAR into net rules
```

### The run modes

| Command | Device? | Coverage? | `@SGNode` node tests? | Speed |
|---|---|---|---|---|
| `brighttest` (default) | no | no | yes (headless) | fast |
| `brighttest --no-sgnode` | no | no | skipped | fastest |
| `brighttest --coverage` | no | yes (+LCOV) | yes (headless) | slower (boots a scene) |
| `brighttest --device …` | yes | yes (+LCOV) | yes | slowest |
| `brighttest --cross-check …` | yes | — | both lanes | slowest (runs both) |

## Writing a test

Put specs under a compiled path — Roku only compiles `source/` and `components/`, so e.g.
`source/tests/Math.spec.bs`:

```brightscript
namespace tests
  @suite("math")
  class MathTests extends rooibos.BaseTestSuite

    @describe("add")

    @it("adds two numbers")
    function _()
      m.assertEqual(2 + 3, 5)
    end function

  end class
end namespace
```

Rooibos gives you `@describe`/`@it`, parameterized tests (`@params`), setup/teardown hooks, and
mocks/stubs/spies. See the [Writing tests guide](docs/writing-tests/index.md) for the full walkthrough.

### SceneGraph node tests

Annotate a suite with `@SGNode("MyComponent")` to host it inside a real node. These run **headless** in the
default and `--coverage` lanes (including `onChange` observer cascades), and on hardware with `--device`.

### Device-only tests

For the rare test that only makes sense on real hardware (behavior tied to render/animation timing, a
firmware quirk the simulator can't reproduce), mark it `@deviceOnly`:

```brightscript
@it("plays the fade-in over real frames")
@deviceOnly
function _()
  ...
end function
```

Headless lanes skip it; `--device` runs it; `--cross-check` reports it as device-only (not a divergence).
It works on a whole `@suite`, a `@describe` group, or a single `@it`.

## Coverage

`--coverage` (headless) and `--device` both emit an LCOV report. Framework-internal records are filtered
out automatically, so the file is ready for Coveralls, Codecov, or `genhtml`:

```bash
npx brighttest --coverage --lcov coverage/lcov.info
genhtml coverage/lcov.info -o coverage/html
```

## On-device E2E

A separate, additive lane drives a **real Roku** through the remote and asserts on the live SceneGraph —
deterministic UI journeys from readable YAML flows. It needs a device in developer mode with ECP
**Network access = Permissive**.

```bash
npx brighttest e2e inspect --host <ip> --app dev              # see the live screen (find ids/text)
npx brighttest e2e run flows/ --host <ip> --password <pw>     # run *.e2e.yaml flows
npx brighttest e2e record --host <ip> --out flows/new.e2e.yaml  # scaffold a flow interactively
npx brighttest e2e stamp ./app --out ./app-e2e               # inject ids onto un-annotated nodes
```

```yaml
# flows/home.e2e.yaml
appId: dev
steps:
  - launch
  - focus: { id: settingsTile }     # arrow-key path-finding to the node
  - press: Select
  - assertText: { id: headerLabel, equals: "Settings" }
  - back
```

Add `--video` for a session replay, `--host a,b,c` to shard across devices, or
`--content-id x,y,z` for a deep-link matrix. Full guide: **[docs/e2e/](docs/e2e/index.md)**.

## Configuration

All optional — sensible defaults apply. Drop a `brighttest.json` at your project root:

```json
{
  "rootDir": ".",
  "sourceGlobs": ["manifest", "source/**/*", "components/**/*"],
  "testsFilePattern": "**/*.spec.bs",
  "stagingDir": ".brighttest",
  "diagnosticFilters": [],
  "globalFields": {}
}
```

- **`sourceGlobs`** — what to compile (bsc `files`). Exclude your real `main` so the test scene boots
  instead of the app.
- **`testsFilePattern`** — selects which specs run, on every lane (headless, scene, coverage, device,
  `--cross-check`): a glob relative to `rootDir`, or a list of globs where a `!` entry removes files. The default
  `**/*.spec.bs` runs every spec under `sourceGlobs`. A pattern that matches no file fails the run.
- **`diagnosticFilters`** — BrighterScript diagnostic codes to silence (e.g. cross-scope/third-party noise).
- **`globalFields`** — seed `m.global` fields (per `@SGNode` type) so widgets that read global context
  construct correctly. See [Global context](docs/writing-tests/global-context.md).

## What it can (and can't) test

- **Unit tests** — pure functions, parsing, formatting, data models, crypto: the fast, headless sweet spot.
- **Integration tests** — `@SGNode` components with their children and `onChange` wiring (headless), and
  the request/response logic of Task/API code, tested as pure functions or against
  [HTTP fixtures](docs/writing-tests/http-fixtures.md) (headless lanes only; `BTNet_*` specs are skipped on `--device`).
- **End-to-end UI** — the [`brighttest e2e`](docs/e2e/index.md) lane drives the full app through the
  remote (launch, D-pad navigation, text entry) and asserts on the live screen, on real hardware.
  `brighttest studio` adds a local web app to inspect the live tree, drive the remote, author, run and
  record flows, and profile on a device ([guide](docs/guide/studio.md)).

## How it works

- Both lanes build with `bsc` + the Rooibos plugin.
- **Headless** runs the compiled Rooibos suites on the `brs-engine` simulator — no device, no real render
  thread. The `--coverage` lane enables the simulator's SceneGraph so `@SGNode` suites and the coverage
  collector work, and writes LCOV.
- **Device** builds with coverage on and hands off to the stock Rooibos CLI to deploy and run on hardware.
- **Cross-check** runs both and diffs per-test results, failing on any divergence.

See [Architecture](docs/architecture.md) and [Motivation & decisions](docs/motivation.md) for the design,
and [Maintainers](docs/maintainers.md) for the simulator patches that make headless SceneGraph testing
faithful.

## Documentation

Full docs live in [`docs/`](docs/) (a VitePress site):

```bash
npm run docs:dev      # local preview
npm run docs:build    # static site → docs/.vitepress/dist
```

Highlights: [Getting started](docs/guide/getting-started.md) ·
[Writing tests](docs/writing-tests/index.md) · [Headless vs device](docs/writing-tests/headless-vs-device.md) ·
[On-device E2E](docs/e2e/index.md) · [CI](docs/guide/ci.md) · [Troubleshooting](docs/guide/troubleshooting.md) ·
[Instrumented builds](docs/guide/instrument.md) · [Assess](docs/guide/assess.md) ·
[Network faults](docs/guide/net-faults.md) · [Examples](docs/guide/examples.md) ·
[Adopting brighttest](docs/guide/adopting.md).

A runnable [example project](examples/sample-app/) exercises every lane (unit, `@SGNode`, coverage,
device, and E2E flows) end to end. The other sample apps (greenfield, legacy, roChannelStore fixtures, ...) are listed
in the [examples guide](docs/guide/examples.md).

## Agent surface (MCP)

`npx brighttest mcp` starts a Model Context Protocol server on stdio so an AI agent can inspect the SceneGraph, press
keys and run e2e flows on a device through brighttest's deterministic primitives. It takes the device from the usual
resolution chain (never from a tool argument) and holds the device lease per call. See the
[MCP guide](docs/guide/mcp.md).

## Contributing

Contributions are welcome — bug reports, docs fixes, and pull requests. Start with
[`CONTRIBUTING.md`](CONTRIBUTING.md) for the dev setup, how to run the test suite and docs locally, the
branch/commit conventions, and the PR checklist. For the internals behind the headless SceneGraph lane,
see [Maintainers](docs/maintainers.md).

- **Bugs / feature requests:** <https://github.com/Ramon-Lobo/brighttest/issues>
- **Questions / ideas:** <https://github.com/Ramon-Lobo/brighttest/discussions>

## Acknowledgements

brighttest stands on [BrighterScript](https://github.com/rokucommunity/brighterscript) and
[Rooibos](https://github.com/rokucommunity/rooibos) by the RokuCommunity, and
[brs-engine](https://github.com/lvcabral/brs-engine) by Marcelo Lv Cabral. Thank you.

## License

MIT.
