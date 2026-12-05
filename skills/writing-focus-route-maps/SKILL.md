---
name: writing-focus-route-maps
description: Use when a `focus:` step in a brighttest e2e flow wastes presses, fails with `no route to` or `ROUTE_DRIFT`, or crosses a menu whose key routing lives in app code. Writes and reviews screen maps (`flows/screens/<name>.screen.json`, schema `brighttest-screen/v1`) from app source, or reviews a draft captured by `e2e screens learn`, then validates them with `e2e screens check`.
triggers: screen map; focus route map; screen.json; e2e screens learn; e2e screens check; ROUTE_DRIFT; no route to; focus step takes too many presses; onKeyEvent focus routing
when-not-to-use: Do not use for writing the flow itself (use writing-e2e-flows), for one-off remote control by an agent (use using-brighttest-mcp), or for any device command without a lease name (use using-a-roku-device-safely). A screen where geometry already works needs no map.
license: MIT
metadata:
  source: brighttest
---

# Writing focus route maps

A screen map tells `focus:` which arrow key moves focus where on one screen, so it does not guess from geometry.
Maps are optional, data only (JSON), and never change by themselves. A wrong map fails loudly with `ROUTE_DRIFT`.

Evidence: `e2e screens --help`, `docs/e2e/screen-maps.md` and `lib/e2e/screen-maps.js` at this version. Not
device-verified by this skill. Examples use a made-up `demo-app`.

## Hard rules

- Never invent an edge. Every edge you write from source carries `ref` (`file:line`). No source, no edge: leave the
  pair out (a partial map falls back to geometry for it).
- Set `"complete": true` only when every exit of the screen is listed. A missing edge in a complete map is a route
  the navigator never tries.
- Edges are arrow keys (`Up`, `Down`, `Left`, `Right`), plus `Select` only as an exit to a named screen
  (`"to": { "screen": "<name>" }`). Back and Home are never edges.
- `e2e screens learn` stays arrow-only and never writes a Select edge, so write Select exits by hand, from source. To
  capture or re-learn a screen behind Select, use `--via <flow>` (a flow that reaches it), then re-learn with `--via`.
- Never declare a Select exit on an item that toggles a setting, starts playback or confirms a dialog: the router
  presses it to get somewhere.
- Give a Select exit's target screen a specific match rule (a `present` node that only that screen has).
- Exits are routes: `focus:` walks them. Name the target screen, and prefer complete maps on both sides.
- No device unless the user gave you a `BRIGHTTEST_AGENT` name and a purpose. Then go through a lane or
  `npx brighttest device with --as "$BRIGHTTEST_AGENT" --purpose "<why>" -- <cmd>`. Never `--no-lease`.
  Load `using-a-roku-device-safely` before the first device command. Exit 75 means busy: stop and report.
- Edit only `flows/screens/` (and `brighttest.json` `e2e.screens` if the user agrees). Never edit app source.
- Say "not device-verified" for any map that was only checked offline.

## Workflow

1. **Decide whether a map is needed.** Run the flow; a `focus:` step that takes many presses, `no route to` or a
   wrong guess on a menu is the signal. Stop if geometry works.
2. **Pick one screen or menu** and a name: lowercase letters, digits and dashes, at most 48 characters (`demo-menu`).
   If `check --host` will be used, name it after the id of the screen's outermost visible node (it recognises a map
   only by that name; with `learn`, omit `--name`). The file is `flows/screens/<name>.screen.json` and `name` inside equals the file name.
3. **Get the facts**, either way:
   - From source: follow `references/reading-focus-code.md`.
   - From a device: follow `references/capturing-and-reviewing.md` (needs a lease name), then review the draft.
4. **Write the file** in the shape of `references/screen-map-format.md`. Start partial (`complete` unset). A partial map can route in
   more presses than the source needs (geometry fills unlisted keys); set `complete: true` once "Before you finish" holds.
5. **Validate offline:** `npx brighttest e2e screens check flows/screens` (no device, no lease). Result `0` valid (warnings
   allowed), `2` usage error or a missing path, `3` a map is invalid or none was found. Fix each finding at its JSON pointer and re-run.
   Stop and report if it still reports an invalid map after two fixes you cannot explain.
6. **Wire it in** if missing: `brighttest.json` `{ "e2e": { "screens": ["flows/screens"] } }`. Without it `e2e run`
   uses no maps. A flow can narrow with `config: { screens: [demo-menu] }`.
7. **Run the flow** only if you have a lease name; otherwise hand the run command to the human. `ROUTE_DRIFT` means the
   map or the app is wrong: fix the entry the message names, or re-learn; never silence it by deleting the edge.
8. **Hand back:** files written, what each edge's `ref` is, which keys you left unlisted and why, whether `complete` is
   set and the proof, `check` result, and "not device-verified" where it applies.

## Reference files

- **[references/screen-map-format.md](references/screen-map-format.md)** — every key, cap, edge form, validation rule, warning and exit code.
- **[references/reading-focus-code.md](references/reading-focus-code.md)** — turning `onKeyEvent`, `setFocus`, lists and groups into edges and `composites`.
- **[references/capturing-and-reviewing.md](references/capturing-and-reviewing.md)** — `e2e screens learn` (including `--via` for screens behind Select), and the review checklist for a draft.
