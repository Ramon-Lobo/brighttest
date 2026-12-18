# rsg2-hybrid fixture (source only)

A generic hybrid RSG 2.0 project: BrightScript logic plus one TSX anchor node.

- `components/BaseAppScene.xml|bs`: BrightScript scene. Mounts the anchor with `createChild("CounterPanel")`,
  writes its input fields, observes its output fields. No XML file exists for `CounterPanel` (it is declared in TS).
- `source/Logic.bs`: pure BrightScript helpers.
- `source/tests/Logic.spec.bs`: Rooibos spec for the BrightScript half; runs headless.
- `source/tests/Seam.spec.bs`: Rooibos spec that mounts the anchor through the scene; it needs the anchor node, so
  it is expected not to work headless today (see `test/integration/rsg2-probe.test.js` for the recorded baseline).
- `roku-config.ts`, `src/CounterPanel.tsx`: the TypeScript half.

## Status: not built, not run on a device

The TypeScript half has never been built with `rk` (needs Node 24 and pnpm 11) and nothing here was sideloaded.
Shapes marked `GUESSED` in comments are not confirmed by the SDK docs and may not compile.
Confirmed shapes (from the SDK anchor-node example docs): `defineAnchorNode({ componentName, extends, inputFields,
outputFields }, impl)` with `FieldType.*`, `roku-config.ts` with `app.entryPoint` and `manifestEntries.rsg_version`,
`createChild(name)` / `ObserveField` / field writes from BrightScript, `rsg_version=2.0` in the manifest.
