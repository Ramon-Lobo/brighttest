---
name: writing-rooibos-tests
description: Use when writing or editing Rooibos test specs (*.spec.bs) for a Roku/BrightScript project that uses brighttest. Covers suite/test annotations, assertions, test doubles, parameterized tests, headless-vs-device rules, and the common pitfalls that make specs silently fail or not run.
triggers: write a rooibos spec; *.spec.bs; test annotations; rooibos assertions; test doubles and mocks; parameterized tests; spec silently not running
when-not-to-use: Do not use for UI flows against a running app (use writing-e2e-flows), project configuration (use setting-up-brighttest), or diagnosing a red run (use debugging-failing-tests). For where to start or whether brighttest fits at all, use adopting-brighttest.
license: MIT
metadata:
  source: brighttest
---

# Writing Rooibos tests with brighttest

brighttest runs [Rooibos](https://github.com/rokucommunity/rooibos) test specs for BrightScript/Roku
projects. Tests run **headless by default** (no device needed) via the `brighttest` CLI; a device lane
adds real-hardware fidelity and coverage. You write one kind of spec; where it *can* run depends on what
it touches.

## The rules that bite hardest

Follow these six or your specs will fail to build, silently not run, or falsely pass. Details and
symptoms are in [pitfalls.md](pitfalls.md).

1. **Specs must live under a compiled path — `source/`.** Put them in `source/tests/<Thing>.spec.bs`.
   Roku only compiles `source/` and `components/`; a spec in a top-level `tests/` folder gives
   `Use of uninitialized variable` at the generated suite class.
2. **One `@it` immediately above one function.** No blank logic between them; never stack two `@it`s on
   one function. A detached `@it` silently doesn't run.
3. **`assertEqual` is type-strict on numbers.** `150.0 <> 150` and `Float <> Double`. Compare floats to
   float literals (`m.assertEqual(node.opacity, 0.5)`), or use `m.assertTrue(a = b)` for value-only
   numeric checks. SceneGraph numeric fields (`opacity`, `width`, `translation`, padding) come back as floats.
4. **Never commit `@only`.** It focuses the run to just that test/group — CI then silently skips
   everything else. It's a local-iteration aid only.
5. **Each test must be independent** — no reliance on run order or leftover state. Rebuild state in
   `@beforeEach`.
6. **Keep test names short and specific.** A long `@it` name still runs and is read back from the spec for
   the list and the `--junit` file (a name built at run time stays cut). Short names read better in reports.

## Minimum viable spec

```brightscript
namespace tests
  @suite("math utils")
  class MathUtilsTests extends rooibos.BaseTestSuite

    @describe("addNumbers")

    @it("adds two positive numbers")
    function _()
      result = addNumbers(2, 3)     ' source/ code is loaded — call it directly
      m.assertEqual(result, 5)      ' m = the suite instance
    end function

  end class
end namespace
```

- Suite is a `class` that **extends `rooibos.BaseTestSuite`** — that's where every `m.assert…` comes from.
- Wrap suites in `namespace tests` to avoid class-name collisions.
- `function _()` — the name is irrelevant; Rooibos identifies the test by its `@it`. Naming it `_` is the convention.
- Follow **Arrange → Act → Assert**. Prefer a few focused assertions per test over one giant test.

## The core habit: keep logic in pure functions

The single most valuable practice: **push business logic into pure functions and out of SceneGraph node
code.** Pure functions get fast, parameterized, headless tests; nodes stay thin shells you rarely need to
test on a device. When you find yourself writing many `@SGNode` tests, extract the logic instead.

## How tests run (lanes)

| Command | Device? | Coverage? | `@SGNode`? | Use for |
|---|---|---|---|---|
| `brighttest` | no | no | yes (headless) | everyday inner loop |
| `brighttest --no-sgnode` | no | no | skipped | fastest pure-logic loop |
| `brighttest --coverage` | no | yes (+LCOV) | yes (headless) | coverage / CI, no hardware |
| `brighttest --device --host <ip> --password <pw>` | yes | yes | yes | fidelity reference + on-device coverage |
| `brighttest --cross-check --host <ip> --password <pw>` | yes | — | both lanes | confirm headless matches device |

`@SGNode` node suites **run headless by default** (the tool boots a SceneGraph scene) — a device is only
needed for behavior tied to real wall-clock timing. See [limitations.md](limitations.md).

## Simulating Video / Audio state (headless only)

To test how the app reacts to buffering, playing, paused, finished or error, drive the node from the spec with the
`BTMedia_*` helper. It writes ordinary fields step by step (no timers) and works on the scene lanes (default with
`@SGNode` specs, or `--coverage`). It is simulated, not device evidence; `--device` skips these specs and
`--cross-check` reports them as headless-only. Full guide: `docs/writing-tests/media-state.md`.

```brightscript
import "pkg:/source/bt/BTMedia.brs"
' in an @SGNode("Player") suite:
v = m.top.findNode("vid")
BTMedia_load(v)                          ' state = buffering, bufferingStatus steps
BTMedia_play(v, { duration: 10 })        ' state = playing
BTMedia_tick(v, 3)                       ' position advances; reaching duration = finished
BTMedia_fail(v, -3, "boom")              ' errorCode/errorMsg, then state = error
BTMedia_sync(v)                          ' answer the app's last `control` value
```

Also: `BTMedia_pause/resume/stop/finish/next`. Compare `position` with a tolerance (`abs(v.position - 3) < 0.001`), not
`assertEqual`. Plain suites cannot use a function-name `observeField` on a `createObject` Video node; use an
`@SGNode` suite for the observer. `--no-sgnode` has no `roSGNode`, so these specs cannot run there.

## Leave nothing running

A test that starts a `Timer`, an `Animation` or a `Task` and never stops it leaves it running; in the headless simulator
that keeps its component tree alive and its observers firing into later tests. Keep the node in `m` and stop it in
`@afterEach` (or `tearDown`): `m.timer.control = "stop"`. Do not rely on dropping the last reference (that works on a
device only). Do not hard-code short wall-clock deadlines in test hosts; the first Task of a run is slower under
`--coverage`. Give an async test its own budget with the library's `@async(ms)`. Triage of the Leftovers report:
`debugging-failing-tests`; full page: `docs/writing-tests/timers-and-leftovers.md`.

## Reference files — read the one you need

- **[references/pitfalls.md](references/pitfalls.md)** — every common mistake as Symptom → Cause → Fix.
  Read this when a spec won't build, a test doesn't appear in results, or an assertion fails on values that
  look equal.
- **[references/limitations.md](references/limitations.md)** — what the headless lane can't do and the
  workaround: `@deviceOnly`, coverage lanes, `@SGNode` scene needs, `globalFields` seeding for widgets that
  read global context.
- **[references/examples.md](references/examples.md)** — copy-paste-ready suites: pure-logic, parameterized,
  setup/teardown, test doubles (stub/spy/mock), and `@SGNode` node tests.
- **[references/cheatsheet.md](references/cheatsheet.md)** — quick tables of every annotation and every
  assertion, with "use when".
