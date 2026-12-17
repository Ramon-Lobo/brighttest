# Timers and leftovers (headless)

::: info At a glance
**What it is for:** finding and cleaning up Timers, Animations and Tasks a test starts and never stops.

**You will:**
- read the Leftovers report after a run
- stop what a test starts
- choose `warn`, `stop` or `off`

**First command:** `npx brighttest --leftovers warn`
:::

## What a device does

Measured on a Roku Ultra (firmware 16.0.4):

| What the channel did | On the device |
|---|---|
| Started a `Timer`, dropped its only reference | Never fired: freed with the reference |
| Started a `Timer` under a `Group`, removed and dropped the `Group` | Stopped |
| The same, but the removed `Group` is still referenced | Kept firing |
| Started an `Animation` under a parent, removed and dropped the parent | Stopped |
| Started a looping `Task`, dropped the node | The thread kept running |

## What the headless engine does

It keeps every started `Timer` and `Animation` in a list its render loop walks, and every `Task` in a thread table, until stopped. It cannot free one when the last reference goes: weak references do not work in the interpreter's single event-loop turn. So a forgotten `Timer` fires into later tests, costs time every frame and keeps its component's node tree in memory. Measured on the `examples/timer-leftovers` app (8 suites of 14 tests): stopping the leftovers did not lower the app's live heap, which reached about 900 MB with the report off, on and with `--leftovers stop` alike. Leftover Timers are not the main driver of heap growth in a run, so use `--leftovers stop` to keep suites isolated, not as a memory fix.

## The leftover report

The patched engines print, after the failures, each suite that left something running, with the test that started it and the file and line of the statement that started it (for example `Timer at source/tests/Leaky1.spec.bs:15`; identical entries of one test collapse to `x5`). The verdict and the exit code do not change. The JUnit file gets a `brighttest.leftovers` property and a `<system-out>` block with the location of each item. A device run or a stock engine prints nothing. Only what the render thread started is seen, not a `Timer` inside a `Task`.

### Created in one test, started in another

With engine patch `BRS-98` and a Rooibos that prints it, an item created in one test but started while another ran reads `created in <suite > test>, started while <suite > test> was running` (otherwise `started in <suite > test>`). An `Animation` the engine starts itself (second child of a `SequentialAnimation`, children of a repeating `ParallelAnimation`) is reported at its container's start location, or none. A location under `pkg:/source/rooibos/` is never printed. Without the field the report is unchanged.

### Where it started

The location is the statement that set `control = "start"` (or `"run"` for a `Task`), mapped back to your `.bs` file and line with the compiler's source maps; a line it cannot map prints as the engine's staged `pkg:/` location. It needs patch `BRS-31` in the engine and `ROO-LEFTOVERS-LOC` in rooibos-roku; with older patched or stock engines the report is the same without it and nothing warns.

## Clean up automatically: `--leftovers stop`

| Mode | Set with | At the end of each suite |
|---|---|---|
| `warn` (default) | nothing | report, leave running |
| `stop` | `--leftovers stop` or `"leftovers": "stop"` | report, then stop (`Timer`s and `Task`s get `control = "stop"`; `Animation`s stop without touching fields) |
| `off` | `--leftovers off` or `"leftovers": "off"` | nothing |

With brs-node 2.7.3-bt.7+ the hook also releases detached nodes (focus pointers, kept-alive list) at the suite boundary and forces a garbage collection once many observing nodes are alive; it runs in every mode except `off`. Opt-outs: `BRS_RELEASE_DETACHED_DISABLE=1` (no release), `BRS_RELEASE_GC_THRESHOLD=0` (no forced collection), `BRS_LAYOUT_SHORTCUTS_DISABLE=1` (re-run layout on equal-value writes).

The flag wins over `brighttest.json`. `stop` only touches what the suite started. It is stricter than a device (a `Timer` held by a service node keeps firing there), so it is not the default.

## Writing tests that leave nothing behind

- Keep the `Timer` in `m` and set `control = "stop"` in `@afterEach` or `tearDown`.
- Do not rely on dropping the last reference: that works on a device, not in the simulator.
- Give a component that starts a `Timer` in `init()` a way to stop it, and call it from the test.

## What this does not cover

- `Timer`s and `Animation`s the render thread did not start (those inside `Task` threads).
- A `Task` that ends by itself is not a leftover.
- `roUrlTransfer`, `roMessagePort` timeouts and `Video` or `Audio` playback are not tracked.

## Related

- [Setup & teardown](/writing-tests/setup-teardown): where to stop things
- [Headless vs device](/writing-tests/headless-vs-device): lanes and cross-check
- [CLI reference](/guide/cli-reference): the `--leftovers` flag

**Full guide:** [Timers and leftovers](full:/writing-tests/timers-and-leftovers) — the original wording.
