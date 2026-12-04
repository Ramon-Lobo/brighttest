# Network recipe: mock, observe, fault

A short, manual recipe for working on one endpoint at the network level: answer it with a mock, watch the requests
the app makes, then make it fail. It uses the same rule format as the [network fixtures](/writing-tests/http-fixtures)
and the [fault model](/guide/net-faults). The build must be instrumented for the network and must carry the hub token (`brighttest instrument build
--net` bakes `BRIGHTTEST_HUB_TOKEN`, so the hub accepts the build). The app's HTTP calls go through the brighttest
hub when the instrumented build is configured for the network (`instrument.net`).

## 1. Mock one endpoint

Write one rule file in your project, for example `fixtures/net/catalog.json`:

```json
[{ "method": "GET", "url": "**/catalog", "status": 200, "json": { "items": [{ "title": "Mocked" }] } }]
```

Load it from a spec with `BTNet_useFixture("fixtures/net/catalog.json")`, from a flow with `net: { fixtures: [...] }`,
or add the same rule on the fly with `BTNet_mock({ url: "**/catalog", json: ... })`. The first matching rule wins and a
rule added later is tried first. `times: 1` stops a rule after one hit.

An agent can add a rule without a file through the MCP tool `net_mock` (see the net window under Limits): it takes `match` (`url` glob, optional `method`) and
`respond` (`status`, `json` or `body`, `headers`, `delayMs`). The mock lives until the MCP session ends.

## 2. Observe the requests

- Spec or flow: `BTNet_requests()` or the `waitForRequest` / `assertRequest` steps. After a run, the redacted log is
  in `.brighttest/net/last-run.ndjson`.
- Agent: the MCP tool `net_requests` lists method, url, status, duration, response `bytes`, whether a mock answered (`mocked`), and the
  headers with credentials redacted. Filter by `method`, `url` glob or `status`.
- CLI: `brighttest net capture` watches live traffic from a device with nothing else running; see below.
- No proxy path available (a backend that cannot go through the hub): build with observe-only mode. Set
  `instrument.net.observe: true` in your brighttest config. The build then never contacts the hub and never rewrites a
  URL. It prints one line per HTTP(S) URL the app sets on a transfer (one line per URL set, not per completed
  request) to the 8085 debug console:

  ```text
  [bt:net] url=https://api.example.test/v1/home?
  ```

  The query string, the fragment and any `user:password@` in the authority are dropped (a trailing `?` says a query
  was present), because they often carry secrets. Path segments are printed as they are, so do not put secrets in a path. The line has no method or status; it only tells you that the request happened. Read it through
  brighttest's log capture or any client on port 8085.

### Watch an app's traffic from the CLI

With a `--net` build installed, `BRIGHTTEST_HUB_TOKEN` exported (the value the app was built with) and the hosts the
app talks to listed in `instrument.net.upstreamHosts`:

```bash
npx brighttest net capture --host 192.168.0.50 --duration 60s --har capture.har
```

The command takes the device lease, serves the hub and prints one masked line per request, for example
`12:01:02 200 GET https://api.example.test/v1/home  passthrough 4.2 KB  143ms`. Use the app while it runs (an app
that is already open starts using the hub within a few seconds of its next request). It stops at `--duration`, on Ctrl-C,
or when a wrapped command ends (`net capture -- <command…>`). The NDJSON log lands in `.brighttest/net/` and `--har`
writes a HAR of the requests that reached the real server. The NDJSON holds no bodies and is written as each request completes, so it keeps every request. The HAR does hold request and response bodies, like the other HAR writers (the Studio export and the headless net record): only your `instrument.net.redact` `bodyKeys` and `jsonPaths` are applied to them, so a value such as `password=hunter2` stays as it is unless a rule covers it. The command prints a warning when `--har` runs with no body rules. Headers, query values and URL userinfo are masked in both files.

A request to a host that is not in `upstreamHosts` is refused with a 403 and shown as `refused`; add the host and capture
again. To read a capture later without the device, run `npx brighttest net list capture.har` and `npx brighttest net show capture.har 3`
(masked again, no bodies). While Studio holds the device, `npx brighttest net list --studio --host <ip>` lists its live requests (masked, no bodies, no lease of its own; see [Studio](/guide/studio#read-studio-s-state-and-traffic-from-the-cli)). To turn what you saw into mocks, run `npx brighttest net convert capture.har -o rules.json` and edit the rules.
When it stops, relaunch the app: it may keep its capture settings until it is relaunched, so do not rely on its normal network path before then. `--duration` needs a unit (`60s`, `2m`, `500ms`); a bare number such as `60` is refused with exit 2.

The hub address is baked into the build, so a build made on one LAN cannot reach the hub from a device on another network: rebuild and install on the network the device is on.

## 3. Make it fail

Change the rule to a fault, or add one next to it. Put `holdMs` inside the `fault` object (or write `kind` and `holdMs`
flat on the rule); with `"fault": "timeout"` alone the hold time stays at its default of 120000 ms:

```json
[{ "url": "**/catalog", "fault": { "kind": "timeout", "holdMs": 5000 } }]
```

`reset`, `timeout` and `status` are described in the [fault model](/guide/net-faults), including the device failure
code the app sees. Run the screen again, then check the app's error state and the request log. Remove the rule (or end
the session or flow) to go back to the real endpoint.

## Limits

- **The MCP net tools see live traffic only through the session hub.** The first `net_requests` or `net_mock` call opens
  a net window: one device lease for the session plus a hub of its own on `instrument.hub.port`. It is released after
  10 minutes without a device call, at the lease cap, on lease loss or at session end, and the hub closes with it.
  Mocks stay until the session ends. The MCP server needs `BRIGHTTEST_HUB_TOKEN` in its environment, set to the same value
  as for `instrument build --net` ([the hub token](./instrument#the-hub-token---net-and-brighttest-hub-token)); otherwise the
  app's requests are refused. See [MCP](./mcp) for details.
  The session hub writes `[brighttest hub] ...` lines to MCP stderr (start, each request with method, path without
  query, status and bytes, and stop). No request bodies.
- Observe-only breadcrumbs and the MCP net tools have been tested headless and against stubs only. They have not been run on a real
  device.
- Mocks and faults need the hub; they do nothing in an observe-only build.
