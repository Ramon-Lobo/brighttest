---
layout: home
title: brighttest
markdownStyles: false
---

<Landing full>

## What is brighttest?

A thin, config-driven CLI over a mature stack — **BrighterScript + Rooibos + brs-node** — for testing
**plain BrightScript** Roku projects. You write tests once in [Rooibos](https://github.com/rokucommunity/rooibos)
syntax; brighttest runs them in whichever lane you need.

```bash
npm i -D brighttest
npx brighttest                                              # headless (no device) — default
npx brighttest --coverage --lcov coverage/lcov.info        # headless + coverage (no device)
npx brighttest --device --host <roku-ip> --password <dev-pw>          # on real hardware (fidelity)
```

Adding brighttest to an existing app, or starting a new one? Follow **[Adopting brighttest](/guide/adopting)**.
For AI coding agents, see **[Agent skills](/guide/agent-skills)** and the **[MCP server](/guide/mcp)**.

New to testing on Roku? Start with the **[Writing tests guide](/writing-tests/)** — it assumes no prior
experience with any of these tools.

## Two kinds of testing

- **Logic** — Rooibos unit/integration specs, run headless (fast CI, coverage) or on device. This is the
  bulk of your tests. Start at the [Writing tests guide](/writing-tests/).
- **UI journeys** — the [on-device E2E lane](/e2e/) drives a real Roku like a user (launch, D-pad, text)
  and asserts on the live screen. Additive — for the critical flows only a real device can prove.

```bash
npx brighttest e2e inspect --host <roku-ip> --app dev     # see the live screen
npx brighttest e2e run flows/ --host <roku-ip> --password <dev-pw>   # run YAML flows
```

</Landing>
