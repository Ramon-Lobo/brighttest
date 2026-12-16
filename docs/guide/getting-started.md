# Quick start

Adding brighttest to an existing app or starting a new one? See [Adopting brighttest](./adopting.md).

## Requirements

- **Node.js** 22+ (the whole toolchain is Node-based; the brs-node simulator requires Node 22+).
- A Roku project containing plain BrightScript under `source/` (and optionally `components/`).
- For the **device lane only**: a Roku in developer mode (its IP + developer password).

## Install

```bash
npm i -D brighttest
```

This brings the toolchain with it (`brighterscript`, `rooibos-roku`, `brs-node`) — nothing else to install.

## Configure (optional)

Defaults work for a conventional layout. To customize, add `brighttest.json` at your project root:

```json
{
  "rootDir": ".",
  "sourceGlobs": ["manifest", "source/**/*", "components/**/*"],
  "testsFilePattern": "**/*.spec.bs",
  "stagingDir": ".brighttest"
}
```

For editor completion and validation, add `"$schema": "./node_modules/brighttest/schema/brighttest.schema.json"` to the file. The schema ships in the package at `schema/brighttest.schema.json`; every key is optional and unknown top-level keys are allowed, but an unknown key inside `deviceInfo` makes the config fail to load.

| Key | Meaning | Default |
|---|---|---|
| `rootDir` | Project root that globs resolve against. | `.` |
| `sourceGlobs` | Files compiled into the test build. Roku only executes `source/` and `components/`. | `["manifest","source/**/*","components/**/*"]` |
| `testsFilePattern` | Selects which spec files run, on every lane (headless, headless-scene, headless-coverage, device and `--cross-check`). A glob relative to `rootDir`, or a list of globs where a `!` entry removes files. Brighttest turns it into the Rooibos `includeFilters` and leaves the other `.spec.bs` files out of the build. The default `**/*.spec.bs` changes nothing. A pattern that matches no file fails the run (non-zero exit) with a message naming the pattern and the root. The feature tree also reads its leading folder. | `**/*.spec.bs` |
| `stagingDir` | Scratch dir for generated builds/config. Git-ignore it. | `.brighttest` |

::: tip A plain `source/main.brs`
On the default scene lane (when any `@SGNode` spec exists and coverage is off) the Rooibos plugin does not hook a plain `source/main.brs`, so the app's own `Main()` would run instead of the test runner and its event loop would hang the headless run. brighttest now leaves that file out of the test build by itself: it appends `!source/main.brs` (using the file's real casing) to the effective `sourceGlobs` on that lane and logs a line, unless you already exclude it or your globs do not compile it.  `brighttest init` does not write that exclusion into `brighttest.json`. The coverage, device and plain `--no-sgnode` lanes keep the file, because code elsewhere may call helpers defined in it. A Main in another `.brs` file is not covered: exclude it yourself.
:::

::: tip Git-ignore the scratch dirs
Add `.brighttest/`, `coverage/`, and `reports/` to your `.gitignore`.
:::

## Write your first test

Specs must live under a **compiled** path — e.g. `source/tests/` — because Roku only compiles `source/`
and `components/`. Create `source/tests/Example.spec.bs`:

```brightscript
namespace tests
  @suite("example")
  class ExampleTests extends rooibos.BaseTestSuite
    @describe("math")
    @it("adds numbers")
    function _()
      m.assertEqual(2 + 3, 5)
    end function
  end class
end namespace
```

Then walk through it in detail in the [Writing tests guide](/writing-tests/).

## Point brighttest at your Roku

Headless runs need no device. For the device lane, `e2e`, `doctor`, Studio and MCP, save your Roku once:

```sh
npx brighttest setup                  # finds Rokus on your network, checks the one you pick, asks before saving
npx brighttest setup --host 192.0.2.10   # same, for a known address
```

Setup writes `ROKU_HOST=<ip>` to the project `.env` and adds `.env` to `.gitignore` in a git work tree. It checks
the device like `doctor` (device info only: no lease, no keypress). It never asks for, stores or prints the dev
password: set `ROKU_PASSWORD` in your environment, or run `brighttest devices` to cache it. Agents and scripts use
`brighttest setup --host <ip> --write --json`. In CI, set `ROKU_HOST` and `ROKU_PASSWORD` as secrets instead (see
[CI integration](/guide/ci)).

## Run

```bash
# Headless (default) — no device. Runs everything, including @SGNode node suites:
npx brighttest
npx brighttest --junit reports/junit.xml        # also write a JUnit report
npx brighttest --no-sgnode                      # skip @SGNode for the fastest inner loop

# Headless WITH coverage — still no device (writes LCOV):
npx brighttest --coverage
npx brighttest --coverage --lcov coverage/lcov.info

# On a real Roku (coverage + @SGNode, the fidelity reference):
npx brighttest --device --host <roku-ip> --password <dev-pw> --lcov coverage/lcov.info
```

Every device command (`--device`, `--cross-check`, `e2e`, `doctor`, `device`, Studio, MCP) resolves the target in one order: `--host` (also `ip:pw`), then `ROKU_HOST` in the shell, then `ROKU_HOST` in the project `.env`, then the cached device (only when exactly one device is cached; with several, device commands ask you to pass `--host` or run `brighttest setup`, while `doctor` warns and uses the last one). The shell variable wins over `.env`. The password comes from `--password`, the inline `ip:pw`, `ROKU_PASSWORD`, or the cache. `doctor` and `brighttest setup` show where the host came from.


Add scripts to `package.json`:

```json
{
  "scripts": {
    "test": "brighttest --junit reports/junit.xml",
    "test:device": "brighttest --device"
  }
}
```

## Adopting an existing app

Run `npx brighttest assess` first: it is read-only and offline, and it recommends `brownfield` (an app you will not edit)
or `greenfield` (a new app built with brighttest in mind). Then `npx brighttest init --brownfield` or
`npx brighttest init --greenfield` sets the project up (plain `init` is the scaffold described above). Both are covered in
[Assess a project](./assess) and [Instrumented builds](./instrument#brownfield-setup-init-brownfield). A device check before a
device run: `npx brighttest doctor --host <ip>` ([Troubleshooting](./troubleshooting#brighttest-doctor-is-the-device-ready)).

## Network fixtures in a headless run

`--net-record [file]` and `--net-unmatched <fail|passthrough>` apply to the headless lanes only (with `--device` or
`--cross-check` they exit 2). They are described in [Instrumented builds](./instrument#headless-network-fixtures-flags-config-and-run-records);
the rule format is in [HTTP fixtures](/writing-tests/http-fixtures).

## Exit codes

`0` on success, `1` on any failure, `2` on a usage or engine-resolution error (an unreadable `brighttest.json` currently exits 1; a `--config` path that does not exist is ignored and the defaults are used). A device run with no result line, a
crashed test, a timeout or an idle abort is a failure too. A device run that cannot get the device in time exits `75`
(see [Sharing a device](/guide/device-lease#exit-codes)). With `--lcov`, a **missing** coverage report also
fails the run, so CI never silently loses coverage.

## Sharing the device

`--device` and `--cross-check` take a per-device [lease](/guide/device-lease) and queue behind other users of the
same Roku (`--wait`, `--as`, `--purpose`; `--device any` picks from `deviceLease.pool`). A device run also stops when the
device prints nothing for `--idle-timeout` seconds (default 120) or after `--timeout` (default 900).

## CLI reference

Every lane flag and subcommand (`init`, `skills`, `instrument`, `e2e`, `studio`, `doctor`, `mcp`, `device`, ...) is
listed in the [CLI reference](/guide/cli-reference); `npx brighttest --help` prints the same.
