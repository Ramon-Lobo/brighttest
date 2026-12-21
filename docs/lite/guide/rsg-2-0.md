# RSG 2.0 (TypeScript SDK) and brighttest

::: info At a glance
**What it is for:** knowing what brighttest covers in a project that uses Roku's TypeScript SDK for SceneGraph.

**You will:**
- Learn what RSG 2.0 is and what it is not
- See which brighttest lanes apply today
- Follow a short how-to for an existing BrightScript project

**First command:** `npx brighttest assess .`
:::

Levels: **Verified** (read in the SDK source or a Roku page), **Reported** (second-hand or not re-read), **Unknown**.
Sources read 2026-12-17: `gitlab.com/rokudev/rsg-sdk` (2.20.0) and `developer.roku.com/dev/docs`.

## What it is

- Not a new SceneGraph: no new nodes, XML syntax or BrightScript APIs. TSX with SolidJS, compiled to Hermes bytecode
  (Verified).
- TypeScript runs on Hermes in its own thread. It reaches BrightScript only through an anchor node, with fields
  crossing asynchronously and no `callFunc` (Verified).
- Public beta since 2026-10-29, sideload only, Roku OS 16.0 or newer, manifest `rsg_version=2.0` (Verified). Store
  publishing is reported for fall 2027 (Reported). It is opt-in; no BrightScript deprecation date (Reported).

## What brighttest covers today

brighttest covers the **BrightScript half**. The headless engine does **not** run TypeScript, TSX or Hermes by default, so
TypeScript components are not executed there unless you opt in with the experimental `--ts-host` (below). How a headless BrightScript scene behaves when it creates an anchor
node is **Unknown**.

- Headless, Rooibos, coverage and instrumentation cover your BrightScript source only.
- `brighttest assess` detects the project and reports the scope (see [Assess a project](/guide/assess)).
- Device lanes (`--device`, e2e, `inspect`, `screenshot`) worked on one sideloaded sample on a Roku Ultra (16.0.4).
  Anchor-node field serialization of arrays and objects is **Unknown**. Rooibos `@SGNode` specs on a hybrid app are
  **Unknown** on device.

A headless or cross-check run that sees `rsg_version=2.0`, a `roku-config.*` file or an `@roku-sdk/*` dependency prints
one note that TypeScript is not executed. The exit code does not change.

## Running the TypeScript bundle headless (experimental)

`brighttest --ts-host` runs the **built** bundle (manifest `ts_path`; looked up in the project, then `dist-build/bundle/`
and `dist-build/pkg-dir/`) in the headless engine, on the scene lane, so a BrightScript spec can test the seam. Off by
default. **Experimental**: built on the frozen Tree Manipulation v1 interfaces, not checked on a device.

- The bundle runs in a worker and a `vm` context with only the `roku` global, `eval` off, 5 seconds to load.
- Declared anchor components exist from XML and `createChild`; input fields go to the bundle, output fields and tree
  edits come back, and the next BrightScript statement already sees them. No answer in 10 seconds is `BT-RSG2-TS-TIMEOUT`.
- Fails closed: a missing `roku.*` member such as `roku.crypto` (`BT-RSG2-UNSUPPORTED`), an undeclared output field, no `roku.Setup.initApiObject` call, or a
  base other than `Group` or `Node` prints `[brighttest] ts-host error (CODE)` and the run exits 1.
- Not covered yet: timers, `fetch`, the transaction error callback, telling the bundle when an anchor is removed.
  Cannot be combined with `--shards`, `--device`, `--cross-check` or `--no-sgnode` (exit 2).

## What is planned

Not built; the order can change: a mixed BrightScript and TypeScript project for the tests, Roku's Jest tests run from
the brighttest command line with merged reports, a headless stand-in for an anchor node, and a device-lane contract for
hybrid apps.

## How to try it on an existing BrightScript project

1. Set `rsg_version` on purpose. Roku's manifest docs report `1.3` as required for certification from 2026-10-01 and an
   absent value as `1.2` (Reported, not re-read). An unsupported version fails at run time (Verified). `assess` warns
   on an absent, older or unknown value.
2. Run `brighttest assess .` and fix what it flags.
3. For the TypeScript part only, use Node 24 or newer and pnpm 11 or newer (Verified). brighttest keeps its own Node
   requirement.
4. Add a `roku-config.ts`, declare one anchor node, register it in `main()`, set `rsg_version` to `2.0`.
5. Mount it from BrightScript with `createChild`; set input fields and observe output fields.
6. Build and sideload with Roku's `rk` tool or your own deploy.
7. Test BrightScript with brighttest, TypeScript with Roku's Jest setup, the whole app on a device.

SDK-documented pitfalls (Verified, not tested by us): anchor field name collisions with a base field of another type
are fatal; arrays and objects always count as changed; `URL`, `TextDecoder` and `structuredClone` are missing on the
device.

## Related

- [Assess a project](/guide/assess)
- [Adopting brighttest](/guide/adopting)

**Full guide:** [RSG 2.0 (TypeScript SDK) and brighttest](full:/guide/rsg-2-0) — the original wording.
