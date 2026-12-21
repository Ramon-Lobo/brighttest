# RSG 2.0 (TypeScript SDK) and brighttest

"RSG 2.0" is Roku's TypeScript SDK for SceneGraph. This page says what that is, what brighttest covers in a project
that uses it today, what is planned, and what to do if you maintain a BrightScript project and want to try it.

Each claim carries an evidence level. **Verified**: we read the SDK source or a Roku page and cite it. **Reported**:
second-hand (Roku staff or a third party) or a page we could not fetch ourselves. **Unknown**: not checked. Sources
were read on 2026-12-17: the SDK repository `gitlab.com/rokudev/rsg-sdk` (version 2.20.0 at the clone) and the Roku
developer documentation at `developer.roku.com/dev/docs` (the SDK getting-started pages, `channel-manifest` and
`deprecated-apis`).

## What it is

| Claim | Level |
|---|---|
| It is not a new SceneGraph: no new node set, no new XML syntax and no new BrightScript APIs. Apps or single components are written in TSX with SolidJS and compiled ahead of time to Hermes bytecode. | Verified (SDK source and docs) |
| TypeScript runs on Hermes in its own thread. BrightScript, SceneGraph and rendering stay as they are. | Verified (Roku overview, seen through search excerpts) and Reported (Roku staff Q&A) |
| A TypeScript component reaches BrightScript only through an anchor node: a SceneGraph component declared in TypeScript with typed input and output fields, mounted from BrightScript with `createChild`. Only fields cross the boundary, asynchronously; there is no synchronous `callFunc`. | Verified (SDK example and docs) |
| It is a public beta (opened 2026-10-29), sideload only. Publishing to the store is not allowed during the beta; the target is reported as fall 2027. | Verified for the beta and sideload, Reported for the date |
| The minimum Roku OS is 16.0, and the manifest declares `rsg_version=2.0`. | Verified (SDK file `roku-os-requirements.json`; `rk` scaffolds the manifest) |
| It is opt-in. No BrightScript deprecation date has been announced. | Reported |
| Roku's own tests for TypeScript components run under Jest with `@roku-sdk/testing-library`, with no device and no Hermes. | Verified (SDK source) |

## What brighttest covers today

brighttest covers the **BrightScript half** of a project. The headless engine runs BrightScript and SceneGraph XML; it
does **not** run TypeScript, TSX or Hermes by default, so TypeScript components are not executed there unless you opt in with the experimental `--ts-host` (below). A BrightScript scene that
creates an anchor node will not find a working component in the headless engine (the simulation of that is **Unknown**:
not yet tried, planned below).

| brighttest feature | On a hybrid or TypeScript project |
|---|---|
| Headless, Rooibos, coverage and instrumentation | Cover your BrightScript source only. |
| `brighttest assess` | Detects the project and reports the scope (see [Assess a project](./assess.md)). |
| Device lanes (`--device`, e2e, `inspect`, `screenshot`) | Work against a sideloaded package. One sample TypeScript app was sideloaded and driven on a Roku Ultra (16.0.4) with `assertVisible`, `assertText`, `inspect` and `screenshot`. How anchor nodes appear in the node tree for fields that hold arrays or objects is **Unknown**. |
| Rooibos `@SGNode` specs on a hybrid app | **Unknown** on device; not applicable to the TypeScript side headless. |

When a headless or cross-check run sees `rsg_version=2.0`, a `roku-config.*` file or an `@roku-sdk/*` dependency, it
prints one note that TypeScript components are not executed (with `--ts-host` it prints a note that the host is
experimental instead). The note does not change the exit code.

## Running the TypeScript bundle headless (experimental) {#running-the-typescript-bundle-headless-experimental}

`brighttest --ts-host` runs the **built** TypeScript bundle in the headless engine, so a BrightScript spec can test the
seam of a hybrid app without a device. It is off by default; without the flag nothing changes. Status: **experimental**.
It is built on the frozen Tree Manipulation v1 interfaces, but the `roku.*` globals around them are not frozen, and
nothing about its timing or globals has been checked on a device.

What it does:

- It reads the bundle named by `ts_path=pkg:/...` in the manifest. It looks for the file in the project, then in
  `dist-build/bundle/` and `dist-build/pkg-dir/` (what `rk build` writes). It does not run `rk`: build the bundle first.
  A missing `ts_path` or bundle exits 2 and says what was tried.
- The bundle is app code. It runs in its own worker thread, in a `vm` context that has only the `roku` global (no Node
  or web globals) and with `eval` and `new Function` off. Loading the bundle is limited to 5 seconds.
- Anchor components the bundle declares are registered before your XML is parsed, so `<MyAnchor/>` in XML and
  `createChild("MyAnchor")` both create them. Every such node becomes an anchor: its input fields are sent to the bundle
  (at once, and on every later write from BrightScript), and the bundle's output fields and tree edits are applied to the
  node.
- The seam is synchronous at the engine's hooks: after BrightScript writes an input, the next statement already sees the
  bundle's output fields and its children. A bundle that does not answer within 10 seconds ends the host with
  `BT-RSG2-TS-TIMEOUT`.
- The host forces the scene lane (`@SGNode` suites), because the anchor lives in the SceneGraph.

What fails closed: a `roku.*` member the host does not provide (for example `roku.crypto`) ends the host with
`BT-RSG2-UNSUPPORTED`, naming the member. So do an output field the component did not declare, a bundle that never calls
`roku.Setup.initApiObject`, and a base component other than `Group` or `Node`. The host prints one
`[brighttest] ts-host error (CODE)` line, and the run exits 1 even when every spec passed.

What is not covered yet: timers, `fetch` and other globals a larger app needs (each missing one will show up as
`BT-RSG2-UNSUPPORTED`); the transaction error callback is stored and never called; removing an anchor node does not
tell the bundle; arrays and objects are copied on every write, so the "always changed" device behavior is not modeled;
`--ts-host` cannot be combined with `--shards`, `--device`, `--cross-check` or `--no-sgnode`.

## What is planned

Nothing below is built. It is the intended order, and it can change.

1. A small project in the repository that mixes BrightScript and one TypeScript anchor node, used by the tests.
2. Running Roku's Jest tests for TypeScript components from the brighttest command line, with their reports merged.
3. ~~A headless stand-in for an anchor node~~: partly done, see `--ts-host` above (experimental, not device-checked).
4. A written contract for the device lanes on hybrid apps.

## How to try it on an existing BrightScript project

1. **Check the manifest.** Set `rsg_version` on purpose. Roku's manifest documentation reports `1.3` as required to
   pass certification from 2026-10-01 and says an absent value means `1.2` on a device (Reported: we did not re-read
   the manifest page on 2026-12-17). A version the device does not support fails when the app runs, not when it is
   built (Verified, SDK manifest document). `brighttest assess` prints a warning for an absent, older or unknown value.
2. **Run `brighttest assess .`** and fix what it flags. Your existing BrightScript tests keep working as before.
3. **Check the toolchain for the TypeScript part only.** The SDK needs Node 24 or newer and pnpm 11 or newer (Verified,
   SDK package files). brighttest and your BrightScript tests keep their own Node requirement.
4. **Add one anchor node.** Add a `roku-config.ts` with the app entry point, declare the anchor node in TypeScript,
   register it in `main()`, and set `rsg_version` to `2.0` for the hybrid package.
5. **Mount it from BrightScript.** Create it with `createChild`, set its input fields and observe its output fields.
   Do not plan on `callFunc` across the boundary.
6. **Build and sideload** with Roku's `rk` tool or your own deploy. A hybrid package sideloads like any other.
7. **Test each half.** BrightScript with brighttest. TypeScript components with Roku's Jest setup. The whole app on a
   device with the brighttest device lanes.

Pitfalls the SDK documents: an anchor input whose name collides with a base interface field of another type is fatal
when the node is created; only scalar values are change-stable across the boundary, so arrays and objects always count
as changed; some browser globals (`URL`, `TextDecoder`, `structuredClone`) are missing on the device. All three are
Verified in the SDK knowledge base and not tested by us.

## Related

- [Assess a project](./assess.md)
- [Adopting brighttest](./adopting.md)
- [CLI reference](./cli-reference.md)
