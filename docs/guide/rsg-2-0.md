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
does **not** run TypeScript, TSX or Hermes, so TypeScript components are never executed there. A BrightScript scene that
creates an anchor node will not find a working component in the headless engine (the simulation of that is **Unknown**:
not yet tried, planned below).

| brighttest feature | On a hybrid or TypeScript project |
|---|---|
| Headless, Rooibos, coverage and instrumentation | Cover your BrightScript source only. |
| `brighttest assess` | Detects the project and reports the scope (see [Assess a project](./assess.md)). |
| Device lanes (`--device`, e2e, `inspect`, `screenshot`) | Work against a sideloaded package. One sample TypeScript app was sideloaded and driven on a Roku Ultra (16.0.4) with `assertVisible`, `assertText`, `inspect` and `screenshot`. How anchor nodes appear in the node tree for fields that hold arrays or objects is **Unknown**. |
| Rooibos `@SGNode` specs on a hybrid app | **Unknown** on device; not applicable to the TypeScript side headless. |

When a headless or cross-check run sees `rsg_version=2.0`, a `roku-config.*` file or an `@roku-sdk/*` dependency, it
prints one note that TypeScript components are not executed. The note does not change the exit code.

## What is planned

Nothing below is built. It is the intended order, and it can change.

1. A small project in the repository that mixes BrightScript and one TypeScript anchor node, used by the tests.
2. Running Roku's Jest tests for TypeScript components from the brighttest command line, with their reports merged.
3. A headless stand-in for an anchor node, so a BrightScript scene that creates one can be tested.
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
