# rsg2-ts-only fixture (source only)

A generic RSG 2.0 shaped project whose UI logic is TypeScript (TSX). The only BrightScript is the mount boilerplate
(`source/main.brs`, `components/BaseAppScene.xml|brs`), which has no logic to test.

## Status: not built, not run on a device

Never built with `rk` (needs Node 24 and pnpm 11) and never sideloaded. Shapes marked `GUESSED` in comments are not
confirmed by the SDK docs. Brighttest's headless, Rooibos, coverage and instrument lanes target BrightScript source,
so this project has no spec for them; the device lanes (e2e, inspect, screenshot) are the ones that apply to it.
