# HAR record and replay

Source: `docs/writing-tests/http-fixtures.md`, `node bin/cli.js --help`. Headless lanes only.

## Record

Recording passes requests to the real origin, so it needs the human's OK for each upstream host.

1. The human (or you, with their OK) lists the hosts in `brighttest.json`:
   `{ "instrument": { "net": { "upstreamHosts": ["api.example.test"], "redact": { "jsonPaths": ["$.user.email"] } } } }`
2. Run `npx brighttest --net-record fixtures/net/home.har` (without a file name the HAR goes to
   `.brighttest/net/<run>.har`).
3. Without `upstreamHosts` the command exits 2 with `net.record requires net.upstreamHosts`. `--net-record` with
   `--device` or `--cross-check` also exits 2. Verified at this version.
4. Record only with a test account, never real user credentials.
5. Clean the HAR before it goes anywhere. The defaults redact the `Authorization`, `Proxy-Authorization`, `Cookie`,
   `Set-Cookie` and `X-Api-Key` headers, `x-roku-reserved-*` headers, any header name containing `token`, `secret`,
   `key` or `session`, and the `token`, `access_token` and `sig` query keys (`lib/instrument/net-rules.js`). JSON
   request and response bodies (a token in response JSON) are redacted through `instrument.net.redact.jsonPaths`.
   Form-encoded bodies (`application/x-www-form-urlencoded`, for example a login POST) are redacted by query name
   through `instrument.net.redact.query`, defaults included; `jsonPaths` do not apply to them. Other body types are
   not changed. Add each secret field to `instrument.net.redact` (`headers`, `query` or `jsonPaths`) and record
   again, or delete the HAR. Open
   the file and read it: check cookies, tokens, user ids and real hostnames. Never commit a HAR without the human's
   OK, and do not paste its contents into a report.

## Record from a device instead

`npx brighttest net capture --duration 60s --har fixtures/net/home.har --as "$BRIGHTTEST_AGENT" --purpose "<why>"`
records a running app on a leased device (needs a `--net` build, `BRIGHTTEST_HUB_TOKEN` and `upstreamHosts`). The HAR
holds bodies with only `bodyKeys` and `jsonPaths` applied, and the command warns when none are set; add the rules and
capture again, or read and clean the file as in step 5. The NDJSON next to it has no bodies. Then use `net convert`
below, or list the HAR under `fixtures`. Relaunch the app after the capture. Not device-verified at this version.

## Replay

Add the HAR to `instrument.net.fixtures` (for example `"fixtures/net/*.har"`), drop `--net-record`, and set
`"unmatched": "fail"` so a request the HAR does not cover fails loudly. The suite then runs offline.

## Turn the HAR into rules to edit

```bash
npx brighttest net convert fixtures/net/home.har -o fixtures/net/home.rules.json
```

- One rule per entry (`har-1`, `har-2`, ...) in recorded order. A URL requested more than once gets `times: 1` on all
  but the last rule.
- Redacted values stay redacted (query values become `*`, headers are blanked); entries whose body still holds a
  redacted value are reported on stderr.
- Exit 0 on success (a `wrote N rule(s)` line); exit 1 for a missing or non-HAR file. Both checked in bash and zsh.
- Without `-o` the rules print to stdout.

Then edit the rule file by hand, for example to turn one response into a fault or a `responses` sequence, and list
it under `instrument.net.fixtures`.

## Not covered

Recording on a device, WebSocket traffic and anything not made through a rewritten `setUrl`: unverified, do not
claim them.
