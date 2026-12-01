# Benchmark

`npm run bench` (or `node scripts/bench.js`) records a small table of numbers, with no device. It writes `bench.json` and `bench.md`
to `scripts/bench-out/` (gitignored), or to the directory given by `--out`. The `Bench` workflow runs it on every
release tag and on demand, and uploads the output as an artifact. It is a record, not a gate: compare the table
from one release with the table from the next.

| Section | What it measures |
|---|---|
| lane | wall time of the default (headless) lane on `examples/greenfield-app` and `examples/legacy-app`, median of `--runs` |
| e2e | time per step of an id assertion flow against the fake Roku `large-tree-6k` scenario |
| studio | Studio process CPU while idle against the same fake, sampled over `--ticks` fixed ticks |
| proxy | heap plus buffer memory before and after `--requests` passthrough requests through the net proxy |

Flags: `--out <dir>`, `--only lane,e2e,studio,proxy`, `--runs`, `--steps`, `--ticks`, `--requests`, `--help`.

Numbers depend on the machine. Compare runs from the same runner type, and read a change that is large and
repeated, not a single run.

## Recorded baseline

One local run on a 12-core macOS arm64 machine, Node 22, version 0.8.0, under load (about 14). Treat it as a
reference for order of magnitude; the release table from the `Bench` workflow is the one to compare against.

| Metric | Value |
|---|---|
| greenfield-app default lane (median of 3) | 3410 ms |
| legacy-app default lane (median of 3) | 4411 ms |
| e2e time per step, 6k-node tree | 290.9 ms |
| Studio idle CPU, 6k-node tree | 0.2 % of one core |
| proxy heap + buffers, before / after 300 x 64 KB requests | 24.5 / 55.7 MB |

## Device section (run by hand)

Not run in CI. These need a Roku in developer mode on your network and a lease. Use your own device address and
password from your environment (`ROKU_HOST`, `ROKU_PASSWORD`); never write them into a file in this repository.

1. Default lane on the device, twice (the second run shows the warm install):
   `brighttest device with --as "$BRIGHTTEST_AGENT" --purpose "bench: lane" -- node bin/cli.js --device` from an
   example app directory; note the elapsed time of each run.
2. e2e step time: run an e2e flow with a known number of steps (for example `examples/greenfield-app/flows/home-to-details.e2e.yaml`)
   against the device and divide the elapsed time by the step count.
3. Agent cost: with the instrumented channel running, read performance samples at rest and while a flow
   runs, from Studio's Profile page or the `perf_summary` MCP tool (see `docs/guide/mcp.md`, profiling);
   record CPU and memory of the channel before and after.
4. Studio idle CPU: start Studio against the device, leave the browser tab open and idle for one minute, and
   record the Studio process CPU from your system monitor.

Add the numbers to the release notes next to the CI table.
