# Engines and patches

::: info At a glance
**What it is for:** knowing which simulator and test framework build runs your headless suites.

**You will:**
- check your engine build
- see what changes on stock engines

**First command:** `npx brighttest doctor --engines`
:::

## What brighttest depends on

Exact pins of `@ramonlobo/brs-node` (simulator) and `@ramonlobo/rooibos-roku` (framework): an upstream release plus ordered patches, versioned `<upstream-version>-bt.<N>`. Stock `brs-node` and `rooibos-roku` also work: a feature missing its patch is detected at startup and falls back or is skipped with a message.

## Which engine am I on?

```sh
brighttest doctor --engines          # patch table, flavor (patched/stock), probe
brighttest doctor --engines --json
```

Each headless run prints one `engine:` line. Choose with the `engines` config block or `BRIGHTTEST_ENGINES` (`auto`, `patched`, `stock` or a package name; the variable wins). See [CLI reference](/guide/cli-reference), [Troubleshooting](/guide/troubleshooting#brighttest-doctor-engines-what-can-the-headless-engine-do).

## A stale engine copy outside brighttest

A copy in the working directory or a parent folder (such as `~/node_modules`) is used before brighttest's own install, so a project can pin its own engine. An old leftover copy therefore replaces the pinned version and its patches silently. A run that uses a copy outside brighttest's own install prints a second line after `engine:`:

```text
engine dir: @ramonlobo/brs-node at ~/node_modules/@ramonlobo/brs-node (outside brighttest's own install)
```

If its version also differs from the one brighttest depends on, one stderr warning gives the engine, both versions and the folder. A copy at the same version warns nothing. `brighttest doctor --engines` prints the same warning and still exits 0. Neither changes a run's exit code, and a project's own engine is not overridden.

To clear it: check `npm ls -g` and `npm ls --prefix ~`, delete or update the folder in the warning, or run from a directory without it.

## Patches stock rooibos lacks

On stock rooibos the run goes on with one stderr warning.

| Patch | Feature | On stock |
|---|---|---|
| `ROO-04` | `globalFields` seeding before each `@SGNode` suite | Ignored; one `lacks ROO-04 globalFields seeding` line per run (all lanes, device too). Seeded widgets read `invalid`. |
| `ROO-LEFTOVERS` | The Leftovers report and the `leftovers` option (`--leftovers`), with engine patch `BRS-13` | Ignored with one warning when you set `leftovers`; otherwise nothing is reported. See [Timers and leftovers](/writing-tests/timers-and-leftovers). |
| `ROO-LEFTOVERS-LOC` | ` at <file>:<line>` on each Leftovers item, with engine patch `BRS-31` | Same report without the location; no warning. See [Timers and leftovers](/writing-tests/timers-and-leftovers). |
| `ROO-05` | Bare `@deviceOnly` = `@tags("deviceOnly")` | Suite runs headless; one warning per `file:line`. Use `@tags("deviceOnly")`. |

You only see these after pinning stock; `auto` resolves the patched build. See [Global context](/writing-tests/global-context), [Headless vs device](/writing-tests/headless-vs-device#device-only-tests-deviceonly).

## Non-device behavior

::: warning `Label.forceUpperCase` (patch `BRS-02`) does not exist on a real Roku
A spec relying on it passes headless and does not match the device. Use uppercase strings or your own conversion; confirm with `--cross-check` or the device lane.
:::

- `doctor --engines` marks the row `NON-DEVICE`; on stock the probe reads absent.
- Patched runs print one stderr line per use, e.g. `nondevice-field: Label.forceUpperCase used in source/tests/Title.spec.bs:12 (non-device behavior: ...)`.
- Package metadata lists it under `nonDevice`; fork-local, not for upstream.

::: warning The `BrsLeftovers` node (patch `BRS-13`) is non-device too
A real Roku has no `BrsLeftovers` node: `CreateObject("roSGNode", "BrsLeftovers")` returns `invalid`. The patched Rooibos uses it for the Leftovers report and does nothing on `invalid`. Patch `BRS-31` adds the file and line that started each item. Do not use it in code that ships to a device. Patch `BRS-12` (Timer and Animation registries as Sets) has no visible behavior. See [Timers and leftovers](/writing-tests/timers-and-leftovers).
:::

## Engine flags (`device-data`)

brighttest reads `package.json#brighttest.flags` instead of guessing from versions.

| Flag | Effect | Without it |
|---|---|---|
| `device-data` (`brs-node`) | Scene lanes (`@SGNode`, `--coverage`) pass `--device-data`, carrying config `deviceInfo` (model, resolution, locale...) into the simulator. | Stock or older than `2.7.1-bt.1`: one-time warning; engine keeps its own identity. |
| `coverage-dir` (`rooibos-roku`) | Device lane copies that dir's `lcov.info` to `--lcov`: `FN`/`FNDA`, `BRDA` and line records (framework records dropped). | Missing/empty file or rooibos below 5.17.0: console LCOV, lines only. |

## Changing engine behavior

It lives in the forks, not this repo: see [delivery model](full:/maintainers#delivery-model).

## Related

- [Headless vs device](/writing-tests/headless-vs-device): lane differences

**Full guide:** [Engines and patches](full:/guide/engines) — the original wording.
