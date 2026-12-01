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
With more than one device cached, every command needs `--host <ip>` or `ROKU_HOST`. If another lane holds the lease,
`--wait <duration>` sets how long the device commands (`--device`, `e2e run`, `device with`) queue for it (the default
wait is long). `brighttest studio` has no `--wait`: Studio waits for the lease only through `BRIGHTTEST_LEASE_WAIT` or
`deviceLease.wait` in the config.

macOS has no `timeout`. To bound a command portably, use `perl -e 'alarm 120; exec @ARGV' -- <command>` (here 120 seconds).

1. Default lane on the device, three times (the first run includes the install, the later ones show the warm
   install): from `examples/sample-app`, run `node ../../bin/cli.js --device --host <ip>` and note the elapsed time
   of each run.
2. e2e step time: from the same directory, run an e2e flow with a known number of steps (for example
   `examples/greenfield-app/flows/home-to-details.e2e.yaml`) with `e2e run --host <ip> --screenshots-mode off`, so
   screenshots do not add to the step time, and divide the elapsed time by the step count. `device with` and
   `e2e run` each press Home twice before they start, so launch an instrumented app inside the same lease
   (for example `brighttest device with --as "$BRIGHTTEST_AGENT" --purpose "bench: e2e" -- <command>`) or the Home
   presses will leave it.
3. Agent cost: with the instrumented channel running, read CPU and memory at rest and while a flow runs. Two
   equally valid paths: Studio's Profile page or the `perf_summary` MCP tool (see `docs/guide/mcp.md`, profiling), or
   the raw ECP read `GET http://<ip>:8060/query/chanperf` (CPU percent and memory of the running channel), sampled about
   once a second. Take the sample inside the same lease as the launch: `device with` and `e2e run` press Home twice
   before they start, so a sample taken after a separate launch measures Home, not your channel. Record CPU and memory
   before and after. The agent render time is the lowercase `renderms` key in the ECP `sgnodes` output (the quotes are
   HTML-escaped there).
4. Studio idle CPU: start Studio against the device, leave the browser tab open and idle for one minute, and
   record the Studio process CPU from your system monitor. Studio releases the device after 5 minutes without user
   actions (`deviceLease.studioIdle`). Raise it (for example `studioIdle: 30m` in the config) or click "Take the device"
   first; otherwise CPU drops once Studio yields and you measure the released state.

Add the numbers to the release notes next to the CI table.

### Device baseline (2026-12-01)

One run on one device (Roku Ultra, firmware 16.0.4). Treat it as an order of magnitude, not a reference for other
devices or networks.

| Metric | Value |
|---|---|
| sample-app default lane (median of 3, 13 pass) | 6.53 s |
| e2e flow `home-to-details`, 8 steps | about 2.3 s |
| 200 dispatches with no subscriber | about 215 ms (1.07 ms each) |
| agent `renderMs` | 6 ms (1 ms resolution) |

Extra numbers from the same run (2026-12-01, one run on one device, Roku Ultra, firmware 16.0.4):

| Metric | Value |
|---|---|
| agent CPU at rest (30 samples) | 0.52 % mean |
| agent CPU during the e2e flow (median of the pooled samples) | 0.8 % (per-run means 0.93, 0.88, 0.40 %) |
| agent memory | 20.1 MB, flat across rest and flow |
| Studio holding the device, no browser tab | 1.09 % CPU mean |
| Studio holding the device, one tab open | 3.20 % CPU mean |
| Studio process RSS | about 66 to 131 MB (grows during the first minutes after start) |
