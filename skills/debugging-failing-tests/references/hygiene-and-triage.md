# Test hygiene and triage

With the patched engines a headless scene run ends with a **Leftovers** report when a suite started a `Timer`, an
`Animation` or a `Task` and left it running. It never changes the verdict or the exit code. Each line names the test
that started it and, with the current engines, `at <file>:<line>` of the statement that set `control = "start"`; a bare
`Timer` entry (no name or location) came from engine glue or an engine without the location patch. Running leftovers
keep their whole component tree alive on the simulator, fire into later tests and cost time on every frame, so they are
a cause of cross-test flakiness and memory growth. Fix: stop them in `@afterEach` / `tearDown`
(`m.timer.control = "stop"`). `--leftovers stop|warn|off` (config `leftovers`, flag wins; default `warn`) stops them at
the end of each suite, only reports, or turns the check off. `stop` is a safety net, not a memory fix. A device prints
no report. With `@ramonlobo/brs-node` 2.7.3-bt.7 or later the same hook also releases detached nodes at each suite boundary (and forces a garbage collection when many observers are alive), so a dropped node stops observing Scene fields; `--leftovers off` skips that too. Opt-outs for diagnosis: `BRS_RELEASE_DETACHED_DISABLE=1`, `BRS_RELEASE_GC_THRESHOLD=0`, `BRS_LAYOUT_SHORTCUTS_DISABLE=1`.

## A hung Task or `Suite test execution exceeded` (coverage lane)

The first Task of a run starts slower under `--coverage` (instrumented code, cold worker). A test host with a short
hard-coded wall-clock deadline (a timer that fails the test after a second or two) can then fail only in the coverage
lane. Do not hard-code short deadlines in test hosts; give the async test the library's own budget with `@async(ms)`
(and `asyncTimeout` where your Rooibos config sets one). If it still hangs, re-run the default lane to separate a code
hang from a coverage-only slowdown, then use `--timeout <sec>` for the run budget.

## `ENGINE OUT OF MEMORY`

The report names the cap that was hit: `(heap budget: app A MB, coverage task C MB, Task hosts T MB each)` with
per-isolate caps, or `(engineHeapMb M per isolate)` with one cap. Each worker isolate has its own heap cap, so read which
role ran out: raise that one in `brighttest.json` `engineHeapBudgetMb` (`{ "app", "coverage", "task" }`), or set
`engineHeapMb` for one cap on every isolate (it wins). `NODE_OPTIONS=--max-old-space-size` is ignored in isolate mode:
brighttest strips it from the engine's environment with one warning, so it will not help. The default caps are lower
than in 0.9.0 (for example the app thread on a 7.9 GB runner), so a suite that passed before can now stop here; restore
the old limit with `engineHeapMb` if the machine has the memory, or run the default lane. The interrupted test is not
counted as failed. See `docs/guide/troubleshooting.md`.
