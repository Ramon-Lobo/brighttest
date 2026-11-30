# 9. Headless vs device

You write one kind of test, but where it can *run* depends on what it touches. Understanding the split lets
you keep the vast majority of tests in the fast headless lane.

## Run modes

| Command | Device? | Coverage? | Node (`@SGNode`) tests? | Speed |
|---|---|---|---|---|
| `brighttest` (default) | no | no | **yes (headless)** | fast¹ |
| `brighttest --no-sgnode` | no | no | skipped | fastest |
| `brighttest --coverage` | no | **yes (+LCOV)** | **yes (headless)** | slower (runs a scene) |
| `brighttest --coverage --no-sgnode` | no | yes (+LCOV) | skipped | slower |
| `brighttest --device …` | yes | yes (+LCOV) | **yes** | slowest |
| `brighttest --cross-check …` | yes | — | both lanes | slowest (both lanes) |

¹ The default lane runs `@SGNode` suites headless when your project has them (it boots a SceneGraph scene
for that). With no node specs — or with `--no-sgnode` — it uses the faster SceneGraph-off driver. So
node tests run **by default**; `--no-sgnode` is the opt-out when you want the quickest possible inner loop.

`--cross-check` runs every suite **both** headless and on the device and diffs the results — it fails if any
test behaves differently, so you can trust the headless lane as a proxy for the device. See
[Verifying fidelity](#verifying-fidelity-cross-check).

## The capability matrix

| Your test touches… | Headless (default) | Headless `--coverage` | Device |
|---|---|---|---|
| Pure logic — math, parsing, formatting, validation, state | ✅ | ✅ | ✅ |
| Strings, arrays, associative arrays | ✅ | ✅ | ✅ |
| `roByteArray`, base64, `roRegex`, `roDateTime` | ✅ | ✅ | ✅ |
| Crypto — `roEVPDigest` (md5), `roHMAC`, `roEVPCipher` | ✅ | ✅ | ✅ |
| **Code coverage / LCOV** | — | ✅ **(no device!)** | ✅ |
| `@SGNode` component **logic** — call funcs/subs, computed state | ✅¹ | ✅ | ✅ |
| `@SGNode` **`onChange` observer cascades** — set field → handler reacts | ✅¹ | ✅ | ✅ |
| Real wall-clock render timing — animations, Task I/O, live remote input | ⚠️ simulated | ⚠️ simulated | ✅ (reference) |

¹ The default lane runs `@SGNode` suites headless when your project has them (booting a scene); pass
`--no-sgnode` to skip them and use the faster SceneGraph-off driver. Only `--no-sgnode` turns these two
rows into ❌ for the default lane.

**Coverage and full `@SGNode` component behaviour — including `onChange` observer cascades — are no longer
device-only.** They run headless (by default, and under `--coverage`), made faithful by two patches: node
suites complete, and `onChange` fires synchronously. A complex widget cross-checked at **95/95, 0
divergent**. What stays device-only is behaviour tied to **real wall-clock timing** — animations playing
out over frames, Task-node I/O, live remote input. The device lane is the **fidelity reference**;
`--cross-check` polices it.

::: tip Headless coverage + node tests — no device required
`brighttest --coverage` runs the **stock Rooibos runner on the brs-node simulator** (SceneGraph enabled),
writes LCOV, **and** runs `@SGNode` node suites — the latter via a small [rooibos-roku
patch](/maintainers-history#sgnode-headless-patch) brighttest ships. It's slower than the default lane (it boots a
scene), so use the default for the fast inner loop and `--coverage` when you want coverage and/or node
tests — including in CI, with no hardware.
:::

On the device lane, a run that prints no `[Rooibos Result]` line is a failure, a crashed test counts as a failure,
and the run aborts after `--idle-timeout` seconds without output (default 120) or `--timeout` (default 900). The device
is leased, so a second run queues instead of replacing the first ([device lease](/guide/device-lease)). All flags:
[CLI reference](/guide/cli-reference).

## Why the split exists

- The **default** headless lane runs a lightweight driver on brs-node with SceneGraph disabled — fastest,
  but no coverage (coverage instrumentation reports through a SceneGraph collector node).
- The **`--coverage`** lane enables brs-node's SceneGraph and runs Rooibos's real scene-based runner, so the
  coverage collector's field observers work — yielding coverage + LCOV headless.
- **`@SGNode` node tests** also run in the `--coverage` lane, in full. Two brs-node/Rooibos gaps had to be
  closed, both via patches brighttest ships: node suites didn't *complete* (Rooibos's promise library relies
  on a field observer brs-node rejects → [rooibos-roku patch](/maintainers-history#sgnode-headless-patch)), and XML
  `onChange` handlers didn't *fire* mid-test (brs-node batches notifications →
  [brs-node patch](/maintainers-history#brs-node-onchange-patch) dispatches them synchronously, like real Roku).
  What's still best verified on **device**: behaviour tied to real wall-clock render timing.

There is no desktop Roku emulator, but coverage and full `@SGNode` component testing no longer require
hardware.

## Deciding where a test runs

```mermaid
flowchart TD
  q{"Does the test need a real<br/>SceneGraph node or coverage?"}
  q -->|No| h["Headless — your default.<br/>Fast, runs in CI, no hardware."]
  q -->|Yes| d["Device — run with --device.<br/>Gate to merge/nightly in CI."]
```

You usually don't mark tests for a lane — a test runs headless if the code it exercises works on the
simulator, and the device lane simply runs *everything* (including the headless-capable tests) and adds
coverage. The one exception is a test you *know* only makes sense on hardware: mark it
[`@deviceOnly`](#device-only-tests-deviceonly) so the headless lanes skip it instead of failing on a
simulator-vs-firmware difference.

**Playback state.** A spec that needs a `Video` or `Audio` node to move through buffering, playing or error uses the
headless-only [`BTMedia_*` helper](/writing-tests/media-state). It is skipped on `--device` and listed as headless-only
by `--cross-check`.

## Device-only tests (`@deviceOnly`) {#device-only-tests-deviceonly}

Some behaviour is real only on hardware — a value that depends on actual render/animation timing, a
firmware quirk the simulator doesn't reproduce, or a node that only initializes correctly on a device.
Rather than quarantine the whole spec file, mark the individual test (or group, or suite) `@deviceOnly`:

```brightscript
@it("plays the fade-in over real frames")
@deviceOnly
function _()
    ...
end function
```

- **Headless lanes** (`brighttest`, `brighttest --coverage`) **skip** `@deviceOnly` tests.
- **The device lane** (`brighttest --device`) **runs** them.
- **`--cross-check`** reports them as *device-only* (they ran on the device but not headless) — which is
  expected, not a divergence.

It works on any level — a whole suite, a `@describe` group, or a single `@it`:

```brightscript
@suite("Real playback")
@deviceOnly                      ' every test in this suite is device-only
class PlaybackTests extends rooibos.BaseTestSuite
```

`@deviceOnly` is exactly equivalent to `@tags("deviceOnly")` — it's just a clearer name.
**Bare `@deviceOnly` needs the patched rooibos (default).** On stock `rooibos-roku` it is not an annotation, so the
test runs headless; brighttest warns with `file:line` on the headless lanes. On stock, write `@tags("deviceOnly")`. Under the hood
the headless lanes pass `tags: ['!deviceOnly']` to Rooibos, which excludes anything carrying that tag.

::: tip Reach for this sparingly
Prefer extracting logic into a pure function you can test headless (see
[Designing for the fast lane](#designing-for-the-fast-lane)). `@deviceOnly` is for the residue that
genuinely can't be a faithful headless test — not a way to avoid a failing assertion.
:::

## Designing for the fast lane

The single most valuable habit: **keep business logic in pure functions, out of node code.** Then almost
everything is headless-testable.

**Instead of** logic buried in a node callback:

```brightscript
sub onPriceChanged()
    if m.top.price > 100 then
        m.top.badge = "premium"
    else
        m.top.badge = "standard"
    end if
end sub
```

**Extract** the decision into a pure function:

```brightscript
' pure — headless-testable
function tierForPrice(price as integer) as string
    if price > 100 then return "premium"
    return "standard"
end function
```

```brightscript
sub onPriceChanged()
    m.top.badge = tierForPrice(m.top.price)   ' node stays thin
end sub
```

Now `tierForPrice` gets fast, parameterized headless tests, and the node needs at most a thin device test.

## Verifying fidelity (cross-check)

The headless simulator (brs-node) is a re-implementation, not the real firmware, so in rare cases a test
can behave differently on device (e.g. `roEVPDigest` returns `""` for an empty-string md5 on hardware but
the correct hash on the simulator). To keep the fast headless lane trustworthy, run the cross-check:

```bash
npx brighttest --cross-check --host <roku-ip> --password <dev-pw>
```

It runs every suite, `@SGNode` node suites included, **both** headless and on the device, matches tests by name, and reports:

```
agree            : 76   (same result in both lanes)
device-only      : 0    (ran on device but not headless)
DIVERGENT        : 0    (headless ≠ device — fidelity risk)
✓ No divergence. Headless results match the device for all 76 shared tests.
```

Because `@SGNode` suites now run headless too, they're cross-checked as well — the example above includes
this project's Theme node suite, verified identical on both lanes.

Any divergent test is listed with its headless vs device result, and the run fails (exit ≠ 0). A run also fails
(exit 1) when either leg is incomplete, because a diff of a partial run proves nothing:

- the headless leg was stopped (a kill reason such as a timeout), its process died on a signal or exited non-zero
  before Rooibos shut down, or fewer tests ran than the summary declared;
- the device run timed out, or printed no `[Rooibos Result]` line;
- either lane produced no test results at all;
- some headless tests did not run on the device and are not an explained skip. `BTNet_` and `BTMedia_` suites are the
  explained skips (headless-only by design); anything else headless-only usually means the device run stopped early.

Incomplete legs are listed under "Incomplete leg(s)" before the exit. A host or password that is missing or ambiguous
exits 2 before any run starts. Run it
periodically (e.g. nightly) so you learn immediately if the simulator stops being a faithful proxy for your
code. This turns "the simulator might differ" from an unknown risk into a monitored one.

## Practical workflow

- **Every change:** run `npx brighttest` (headless, no device) — runs everything, `@SGNode` included. For a
  sub-second pure-logic loop, add `--no-sgnode` to skip the scene boot.
- **Coverage in CI (no device):** `npx brighttest --coverage --lcov coverage/lcov.info`.
- **Before merge / nightly:** `npx brighttest --device …` for on-device coverage + real render timing, and
  `npx brighttest --cross-check …` to confirm headless still matches the device.

## Device identity (`deviceInfo`)

With no `deviceInfo` block nothing changes: headless runs use the engine's own identity (model `8000X`, 720p UI,
wired connection). Add a block to `brighttest.json` and the headless run reports that identity to `roDeviceInfo`, so a
branch on `GetUIResolution()` or `GetConnectionType()` takes the path it would on that device. Every key is
optional, unknown keys are an error, and **setting any key switches the defaults of the other keys** to Ultra-like
values from a Roku Ultra (model `4850X`, 1080p UI, Wi-Fi):

```json
{ "deviceInfo": { "uiResolution": "720p", "connectionType": "WiredConnection" } }
```

| Key | Values | Default once a block is set |
| --- | --- | --- |
| `model` | model string, e.g. `4850X` | `4850X` |
| `uiResolution` | `480p`, `720p`, `1080p` | `1080p` |
| `connectionType` | `WiredConnection`, `WiFiConnection` | `WiFiConnection` |
| `locale` | any `xx_YY` string, e.g. `fr_CA` | engine default (`en_US`) |
| `osVersion` | the engine's encoded firmware string, e.g. `48G.04E05531A` (15.0.4 build 5531) | engine default |
| `friendlyName` | any non-empty string | engine default |
| `country` | two-letter uppercase code, e.g. `CA` (reported as the country code) | engine default |

Limits to know:

- **Scene lanes need an engine with `device-data`.** `@SGNode` specs and `--coverage` run on the scene lanes, which pass the block to
  the engine with `--device-data`. That flag exists only in the patched `@ramonlobo/brs-node` 2.7.1-bt.1 or later; with an engine without it (stock, or
  patched before 2.7.1-bt.1) brighttest prints a one-time warning and the scene lanes keep the engine identity (`8000X`, 720p, wired).
- **`model` cannot simulate a TV.** The engine's models table is not available on this path, so `GetModelType` is
  always `STB` and `GetModelDisplayName` is `Roku (<model>)`.
- **`locale`:** the engine ships translations only for `de_DE`, `es_ES`, `es_MX`, `fr_CA`, `it_IT` and `pt_BR`, plus
  built-in `en_US`; other values are accepted but have no terms.
- Do not put secrets in this block.

## Common questions

**"Can I get coverage headless?"** Yes — `brighttest --coverage` produces coverage + LCOV with no device.

**"My crypto test — headless or device?"** Headless works: brs-node implements `roEVPDigest`/`roHMAC`.

**"Can I run `@SGNode` tests without a device?"** Yes — they run headless in the **default** lane and under
`--coverage`, including `onChange` cascades. Only real wall-clock timing (animations, Task I/O) needs
`--device`; use `--cross-check` to confirm fidelity.

**"Can I skip `@SGNode` suites for a faster run?"** Yes — `npx brighttest --no-sgnode` skips them and uses
the SceneGraph-off driver. That's the only case where the default lane won't run your node tests.

Next: a cookbook of ready-to-adapt recipes.
