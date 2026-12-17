# Timers and leftovers (headless)

A test that starts a `Timer`, an `Animation` or a `Task` and never stops it leaves it running. On a Roku the thing usually
dies with its last reference; in the simulator that runs your headless suites it does not, so it keeps ticking, its
observers keep firing into later tests, and everything it can reach stays in memory for the rest of the run. This page
says what a device does, what the headless engine does instead, how brighttest reports the difference, and how to write
tests that leave nothing behind.

## What a device does

Measured on a Roku Ultra (firmware 16.0.4) with a probe channel, one case at a time:

| What the channel did | On the device |
|---|---|
| Started a repeating `Timer`, then dropped its only reference | It never fired: the node is freed with its last reference |
| Started a one-shot `Timer` of a few seconds, then dropped its only reference | It never fired |
| Appended a `Timer` to a `Group`, started it, then removed the `Group` from the tree and dropped it | It stopped when the `Group` went away |
| The same, with a custom component that declares the `Timer` in its XML `<children>` | It stopped when the component went away |
| The same, but the removed `Group` is still referenced from a variable | It **kept firing**: a node that is alive keeps its running `Timer`, in the tree or not |
| Started an `Animation` under a parent, then removed the parent and dropped it | It stopped |
| Started a `Task` that loops forever, then dropped the `Task` node | The **thread kept running**: a running `Task` does not die with its node |

So a running `Timer` lives exactly as long as something holds the node, and a running `Task` lives until it ends or you
stop it.

## What the headless engine does

The engine keeps every started `Timer` and `Animation` in a list that its render loop walks on every pass, and every
`Task` in a thread table, until it is stopped (or, for a one-shot `Timer`, until it fires). The list holds the node
strongly, so nothing a started `Timer` can reach is ever freed. Nothing in a JavaScript engine can say "nobody else
holds this node", and weak references do not help here: the interpreter runs the whole suite in one uninterrupted
turn of the event loop, and V8 keeps a weakly referenced object alive until the turn ends. So the engine cannot copy the
device's "dropped reference" rule, and a test that forgets a `Timer` has these effects in a long run:

- **It fires into later tests.** A repeating `Timer`'s observer keeps running while other suites are under test.
- **It costs time on every frame.** The render loop checks each running `Timer` and runs the observers that fire.
- **It holds memory.** The observer's component, and its whole node tree, stay reachable. Measured on the `examples/timer-leftovers` app (8 suites of 14 tests): stopping the leftovers did not lower the app's live heap, which reached about 900 MB with the report off, on and with `--leftovers stop` alike. Leftover Timers are not the main driver of heap growth in a run, so use `--leftovers stop` to keep suites isolated, not as a memory fix.

## The leftover report

With the patched engines (the default), each suite that starts something and leaves it running is reported after the
run:

```text
  Leftovers (2 suites)

  ! 4 Timers, 1 Animation, 1 Task still running after Leaky 1
    started in leftovers > starts a repeating Timer and never stops it: Timer at source/tests/Leaky1.spec.bs:15
    started in leftovers > starts a repeating Timer held only by a local variable: Timer at source/tests/Leaky1.spec.bs:26
    started in (setup, beforeEach or outside a test): Timer#heartbeat at components/LeakyWidget.brs:17
    ...

  Stop them in tearDown/afterEach, or run with --leftovers stop. See docs/writing-tests/timers-and-leftovers.md
```

Each line names the test that started the item (the suite's own setup, `@beforeEach` and the code under test count as
"outside a test" when nothing else was running) and the file and line of the statement that started it. Items started by
the same test are listed together, and identical entries collapse (`ShortTask at source/tests/Leaky7.spec.bs:121 x5`).
The report never changes the verdict or the exit code. The same lines go into the JUnit file (`brighttest.leftovers`
property and a `<system-out>` block, with the location on each item) and into the raw engine output (`LEFTOVERS` and
`LEFTOVER` lines, see the log under `.brighttest/`).

### Created in one test, started in another

An entry names the test that started the item. A `Timer` or `Animation` can be created in one test and started later by an
observer that a field write in another test fires, so the report would blame the later test. With the patched engine
`BRS-98` and a Rooibos that prints it, an item whose creating test differs from the one that was running when it started
is listed as `created in <suite > test>, started while <suite > test> was running`; the same item otherwise reads
`started in <suite > test>` as before. An `Animation` that the engine itself starts (the second child of a
`SequentialAnimation`, or the children of a `ParallelAnimation` that repeats) is reported at the file and line where its
container was started, and has no location when the container had none. A location inside the Rooibos runner
(`pkg:/source/rooibos/`) is never printed, because it is not your code. Without the field the report is the same as
before.

### Where it started

The location is the statement that set `control = "start"` (or `"run"` for a `Task`), in whatever function holds it: a
helper that your test calls is named, not the test that called the helper. brighttest maps the engine's position in the
generated `.brs` back to your `.bs` file with the source maps the compiler writes next to the staged files, so the path is
relative to your project root and the line is the one you see in your editor. When it cannot map a line (framework glue,
a file outside the project, a missing map) it prints the staged `pkg:/` location as the engine reported it.

The location needs the patched engine with `BRS-31` and the patched Rooibos with `ROO-LEFTOVERS-LOC` (see
[Engines](/guide/engines)). With an older patched engine, or a stock one, the report is the same without the
` at <file>:<line>` part and nothing warns. The location is simulator-only information, like the whole report: a device
reports nothing.

Only what the **render thread** started is reported. A `Timer` created inside a `Task`'s own thread is not seen.
The device lane and a stock engine print nothing: they cannot say what is running.

## Clean up automatically: `--leftovers stop`

| Mode | Set with | What happens at the end of each suite |
|---|---|---|
| `warn` (default) | nothing | Report what is still running; leave it running |
| `stop` | `--leftovers stop` or `"leftovers": "stop"` in `brighttest.json` | Report it, then stop it: `Timer`s and `Task`s get `control = "stop"`, `Animation`s are stopped without touching their fields |
| `off` | `--leftovers off` or `"leftovers": "off"` | Do nothing, not even the check |

The flag wins over `brighttest.json`. `stop` only touches what the suite itself started (everything that was running
before the suite began is left alone). It is not the default because it is stricter than a device: a `Timer` held by
something that outlives the suite (a service node, a global field) keeps firing on a device, and `stop` stops it. If your
suites need such a `Timer` to run on, keep `warn` and stop the others in `tearDown`.

With `@ramonlobo/brs-node` 2.7.3-bt.7 the same hook also releases detached state at the suite boundary: the focus pointers and the kept-alive list that would hold a dropped detached node, plus a garbage collection once many observing nodes are alive, so a node a suite dropped stops observing Scene and global fields. That release runs inside the Leftovers hook, so it happens in every mode except `off`; with `--leftovers off` it does not run. Two environment variables switch parts of it off when you need to rule them out: `BRS_RELEASE_DETACHED_DISABLE=1` skips the release, and `BRS_RELEASE_GC_THRESHOLD=0` keeps the release but never forces the garbage collection. The same engine also skips a layout run when a write sets a field to the value it already holds (`BRS_LAYOUT_SHORTCUTS_DISABLE=1` turns that off). See the [CLI reference](/guide/cli-reference#environment-variables).

## Writing tests that leave nothing behind

- Stop what you start. Keep the `Timer` in `m` and stop it in `@afterEach`, or in `tearDown` for the suite:

  ```brightscript
  @afterEach
  function _()
    if m.timer <> invalid then m.timer.control = "stop"
  end function
  ```

- Do not rely on dropping the last reference. It works on a device and not in the simulator.
- A component that starts a `Timer` in `init()` needs a way to stop it (a field or a method its owner calls before it
  removes the component). Call that from the test.
- Prefer `fire` observers on a short one-shot over a repeating `Timer` when a test only needs one callback.
- Use the fixtures to see it: `examples/timer-leftovers` leaves things running on purpose.

## What this does not cover

- `Timer`s and `Animation`s the render thread did not start (those inside `Task` threads).
- A `Task` that ends by itself is not a leftover. `stop` ends a `Task` that is still running.
- `roUrlTransfer`, `roMessagePort` timeouts and `Video` or `Audio` playback are not tracked.
- It reports; it does not prove the device agrees. Check on the device lane when a `Timer` matters.
