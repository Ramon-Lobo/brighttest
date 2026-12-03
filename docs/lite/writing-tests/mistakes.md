# 12. Common mistakes

::: info At a glance
**What it is for:** recognising the test-writing errors nearly everyone hits, and fixing them fast.

**You will:**
- match a symptom to its cause
- apply the fix
- jump to the page that explains it

**First file:** your failing spec. For tool/setup issues, see [Troubleshooting & how it works](/guide/troubleshooting).
:::

## Structure and build

Errors from where and how specs are written.

### Spec in the wrong folder → "Use of uninitialized variable"

- **Symptom:** build/run error at your suite class, e.g. `Use of uninitialized variable` at the generated `RuntimeConfig`.
- **Cause:** the spec is outside a compiled path (like a top-level `tests/`). Roku compiles only `source/` and `components/`.
- **Fix:** put specs under `source/`, e.g. `source/tests/MyThing.spec.bs`.

### `@it` not attached to its function

- **Symptom:** a test silently does not run, or a build error about a duplicate/unknown function.
- **Cause:** `@it` (or `@describe`) separated from its function, or two `@it`s on one function.
- **Fix:** each `@it` is immediately followed by exactly one function.

```brightscript
@it("does the thing")     ' ✅ directly above its function
function _()
  ...
end function
```

### Forgetting the `tests` namespace / suite name collisions

- **Symptom:** odd build errors when two suites share a class name.
- **Fix:** wrap suites in `namespace tests` (or another namespace); give each suite class a unique name.

### Very long `@it` / `@describe` names

- **What happens:** Rooibos cuts a long name in its own console output (about 49 characters in its failure tree, about
  64 in the start marker, and the end marker loses its `(PASS)`/`(FAIL)` marker). brighttest builds each case from the
  start marker, takes its status from the tree, and reads a still-cut name back from the spec file, so a failing case
  keeps its full name, suite and file in the terminal and in `--junit`.
- **Limits:** a name built at run time (not a literal `@it("...")` on one line) stays cut, and a doubled quote in a short name prints as `''` in Rooibos's markers. A failing `@params` row is placed by the source line of its `@params(...)` annotation (a crashed row, which has none, by its printed params); this reads the spec file and understands multi-line annotations, `@ignoreParams` and `@onlyParams`. When a row cannot be placed (the spec file is unreadable, or the printed params match no annotation or several), none of that suite's `@params` rows that Rooibos did not mark itself is reported as passed: they fail as `result unknown`, so JUnit keeps Rooibos's test count but can list more failures than Rooibos counted. A failure in a suite that was never streamed stays one failure of its own, labelled with its suite and `@params` line. When Rooibos counts more tests than brighttest could name, the run fails with one `(unreported test N)` entry in JUnit per missing count (it does not say which test). The device lane uses the same code but has not yet been run on hardware.
- **Fix:** none needed. Short names still read better in reports.

## Assertions

Type-strict comparisons and weak tests.

### `assertEqual` fails on numbers that look equal

- **Symptom:** `expected "2147483647 (Float)" to equal "2147483647 (Double)"`.
- **Cause:** `assertEqual` is type-strict across numeric subtypes (Float, Double, Integer).
- **Fix:** when only the value matters, use `=` in `assertTrue`: `m.assertTrue(value = 2147483647)`.

### Comparing a float field to an integer literal

- **Symptom:** `expected "150 (Float)" to equal "150 (Integer)"` though the numbers look identical.
- **Cause:** `assertEqual` is **type-strict**. SceneGraph numeric fields (`opacity`, `width`, `translation`, padding,
  any `float` field) return floats, and `150.0 <> 150`.
- **Fix:** compare to float literals: `m.assertEqual(node.opacity, 0.5)`, `m.assertEqual(t[0], 150.0)`. `as float`
  test params are already floats, so parameterized tests sidestep this.

### Asserting too much in one test

- **Symptom:** a failing test with ten assertions; you cannot tell which behaviour broke.
- **Fix:** split into focused (or parameterized) tests. One clear reason to fail per test.

### Not watching a test fail

- **Symptom:** a test that "always passes", even when the code is broken.
- **Cause:** the assertion does not exercise the thing (e.g. asserting a constant).
- **Fix:** temporarily break the code or expectation, confirm it fails, restore. A test you have not seen fail is not
  protecting you. See [Your first test](/writing-tests/first-test).

## Test design

State and dependencies that make tests fragile.

### Tests that depend on each other

- **Symptom:** passes alone, fails in the full suite (or vice versa).
- **Cause:** shared mutable state leaking between tests.
- **Fix:** rebuild state in `@beforeEach`; never rely on run order. See [Setup & teardown](/writing-tests/setup-teardown).

### Leaving `@only` in committed code

- **Symptom:** CI reports very few tests; most are silently skipped.
- **Cause:** `@only` (a debugging focus aid) left on a test or group.
- **Fix:** remove `@only` before committing; keep it for local iteration.

### Un-injectable dependencies (hard-to-test code)

- **Symptom:** you cannot test a function without a real device/network/clock because it builds them itself.
- **Cause:** it calls `CreateObject("roDateTime")`, makes a request, or reads the registry directly.
- **Fix:** pass the dependency in as a parameter; inject a fake in the test. See
  [Mocks, stubs & spies](/writing-tests/test-doubles).

::: code-group
```brightscript [Hard to test]
function greet(name) : hour = CreateObject("roDateTime").getHours() : ...
```
```brightscript [Easy to test]
function greet(name, clock) : hour = clock.nowHour() : ...
```
:::

## Lanes

Surprises about what each run does.

### Trying to run a SceneGraph node test headless

- **Symptom:** a crash / no result for an `@SGNode` test under `npx brighttest`.
- **Cause:** node tests need the real render thread; the headless simulator cannot provide it.
- **Fix:** run node tests with `--device`. Better: extract the logic into a pure function tested headless. See
  [SceneGraph & async tests](/writing-tests/scenegraph-async).

### Expecting coverage from the *default* lane

- **Symptom:** no coverage numbers from `npx brighttest`.
- **Cause:** the default lane skips coverage for speed.
- **Fix:** run `npx brighttest --coverage`: coverage + LCOV, no device. `--device` also produces coverage. See [CI](/guide/ci).

### Surprised the default run boots a scene

- **Symptom:** `npx brighttest` is slower than expected on a project with `@SGNode` specs.
- **Cause:** the default lane runs `@SGNode` suites headless (no device), booting a SceneGraph scene: slower than the
  SceneGraph-off driver used with no node specs.
- **Fix:** nothing is wrong; node tests run by default on purpose. For the quickest pure-logic loop, add `--no-sgnode`.
  Node behaviour (incl. `onChange` cascades) stays covered by default/`--coverage`/`--device` runs.

## Related

- [Troubleshooting & how it works](/guide/troubleshooting): tool and setup issues
- [Setup & teardown](/writing-tests/setup-teardown): clean state per test
- [Mocks, stubs & spies](/writing-tests/test-doubles): injecting fakes
- [Headless vs device](/writing-tests/headless-vs-device): what runs where

**Full guide:** [Common mistakes](full:/writing-tests/mistakes) — the original wording.
