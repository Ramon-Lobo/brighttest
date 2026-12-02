---
layout: home
title: brighttest
markdownStyles: false
---

<Landing>

::: info At a glance
**What it is for:** brighttest tests plain BrightScript Roku projects. You write a test once in Rooibos syntax, and
run it headless (fast, in CI, with coverage and even SceneGraph nodes, no device) or on a real Roku to confirm
fidelity.

**You will:**
- Install it and run your first headless test
- Choose between logic tests and UI journeys
- Find the guide for your situation: a new app, an existing app, CI, or AI agents

**First command:** `npm i -D brighttest`
:::

## What is brighttest?

It is a thin, config-driven CLI over **BrighterScript + Rooibos + brs-node**.

::: code-group
```sh [Headless (default)]
npm i -D brighttest
npx brighttest                                        # no device
```
```sh [Headless + coverage]
npx brighttest --coverage --lcov coverage/lcov.info   # no device
```
```sh [On a real Roku]
npx brighttest --device --host <roku-ip> --password <dev-pw>
```
:::

## Where to start

Pick the row that matches you.

| You are | Start with |
|---|---|
| New to testing on Roku | [Writing tests guide](/writing-tests/). It assumes no prior experience. |
| Adding brighttest to an existing app, or starting a new one | [Adopting brighttest](/guide/adopting) |
| Using AI coding agents | [Agent skills](/guide/agent-skills) and the [MCP server](/guide/mcp) |
| Curious why it exists | [Motivation](/motivation) |

## Two kinds of testing

You will usually do both, in this proportion.

1. **Logic:** Rooibos unit and integration specs, run headless (fast CI, coverage) or on a device. Most of your tests
   are these. Start at the [Writing tests guide](/writing-tests/).
2. **UI journeys:** the [on-device E2E lane](/e2e/) drives a real Roku like a user and asserts on the live screen.
   It is additive, for the critical flows only a real device can prove.

```sh
npx brighttest e2e inspect --host <roku-ip> --app dev                 # see the live screen
npx brighttest e2e run flows/ --host <roku-ip> --password <dev-pw>    # run YAML flows
```

## Related

- [Command cheat sheet](/cheat-sheet)
- [CLI reference](/guide/cli-reference)
- The source is on GitHub: [Ramon-Lobo/brighttest](https://github.com/Ramon-Lobo/brighttest)

**Full guide:** [Overview](full:/)

</Landing>
