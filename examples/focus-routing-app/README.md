# focus-routing-app

A small, generic Roku channel whose screens route focus in BrightScript (`onKeyEvent` + `setFocus`), the way many
settings panels do. Nothing about the routing is visible through ECP (custom fields are never dumped), so a
`focus:` step has to work from geometry and from what it observes. Invented content only. It is the fixture for
e2e focus-navigation device checks; it has no unit specs, its acceptance is a device run.

## Screens

Launch `contentId` picks the screen (default `nested`). `drift=1` swaps one route on the two panel screens (and stops Right on `tabA`); `drift=2` makes Select on `b1` of the `tabs` screen do nothing. The nested and flat screens are different screens: they have the same buttons inside different containers, so a run never reuses what it learned on one for the other.

| `contentId` | Screen                                                                                   | What it exercises                                                                        |
| ----------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `nested`    | `NestedPanel`: a centred vertical `LayoutGroup` of row `LayoutGroup`s                    | bounds are relative to each parent, so the toggle and `clear4` look closer than they are |
| `flat`      | `FlatPanel`: same ids, every node a direct child with an explicit translation            | dead ends: `fieldA` and `fieldB` offer no Down; the larger-delta axis leads into them    |
| `lists`     | side nav (`navA..navC`) left, `plainList` (no wrap) and `wrapList` (wraps), 4 items each | an exit by Left, list end behaviour                                                      |
| `keyboard`  | `MiniKeyboard` (`kb`) above a `Done` button (`kbDone`)                                   | how many presses the keyboard drains before handing focus on                             |
| `memory`    | `memTop`, a row `memA..memC` that remembers its last item, `memBottom`, side nav         | focus memory                                                                             |
| `tabs`      | tab row `tabA`/`tabB` above pane A (`a1..a3`) or pane B (`b1..b4`)                       | three screen maps joined by exits (arrow and Select); the hidden pane is not in the tree |

Panel routes (nested and flat share them; the panel routes, the nodes do not). The toggle (`toggle`, 3 items)
moves between its items itself and hands Up from the first and Down from the last to the panel (no wrapping).

| from             | Down                | Up                   | Right      | Left           |
| ---------------- | ------------------- | -------------------- | ---------- | -------------- |
| `saveA`          | `saveB`             | none                 | `fieldA`   | none           |
| `fieldA`         | none                | none                 | none       | `saveA`        |
| `saveB`          | `toggle`            | `saveA`              | `fieldB`   | none           |
| `fieldB`         | none                | none                 | none       | `saveB`        |
| `toggle`         | `saveC` (last item) | `saveB` (first item) | none       | none           |
| `saveC`          | `apply`             | `toggle`             | `fieldC`   | none           |
| `fieldC`         | none                | none                 | none       | `saveC`        |
| `apply`          | `clear1`            | `saveC`              | none       | none           |
| `clear1..clear4` | none                | `apply`              | next clear | previous clear |

Shortest routes from the start (`saveA`). These are the minimum, not the expected press count of a `focus:` step:

- `toggle`: Down x2 (`saveB`, `toggle`).
- `clear4`: Down x7 (`saveB`, three toggle items, `saveC`, `apply`, `clear1`) then Right x3 = 10 presses (shortest).
- Drift (`drift=1`): Down from `saveB` goes to `saveC`, skipping the toggle. `clear4` is then Down x4, Right x3 = 7 (shortest).

Tabs screen: focus starts on `a1` (pane A). Up from `a1` goes to `tabA`; Right on `tabA` shows pane B and focuses
`tabB`; Down from `tabB` goes to `b1`. Left on `tabB` shows pane A and focuses `tabA`. Panes keep no focus memory.
Select on `b1` opens a details panel (`details`, buttons `d1` and `d2`, focus starts on `d1`); Down and Up move between
them, and Back closes the panel in the app's own `onKeyEvent` (no map declares that). With `drift=1`, Right on `tabA`
does nothing; with `drift=2`, Select on `b1` does nothing. Shortest routes: `a1` to `b4` is 6 presses (Up, Right,
Down x4); `b4` to `a2` is 7 (Up x4, Left, Down x2); `a1` to `d2` is 5 (Up, Right, Down, Select, Down: two exits, one
of them Select). The maps are in `flows/screens/` (`tabs-a`, `tabs-b`, `tabs-details`); the first two name each other
as arrow exits and `tabs-b` names `tabs-details` as a Select exit. `tabs-b` has `absent: [details]`, because the panel
overlays pane B and the pane's buttons stay in the tree.

A target that is visible on the current screen is reached on that screen only. `tabB` stays in the tree on `tabs-a`
and `tabA` stays in the tree on `tabs-b`, but neither map names the other tab, so `focus: { id: tabB }` from pane A
never crosses screens (with the committed maps, which are not `complete`, the walk explores on screen; with a
`complete` copy it fails with `no route`). Move to the other tab with a plain press, or target a node inside the other
pane (`b4`, `a2`), which does cross.

Memory screen: from `memTop`, Down enters the row at `memA` the first time and at the last focused item after that;
Left from `memA` exits to `navA`, Right from the nav returns to the remembered item.

## Flows (`flows/`)

| Flow                | Expected on a device                                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `nested-toggle`     | reaches `toggle` within `maxPresses` (30); shortest route 2                                                                                |
| `nested-clear4`     | reaches `clear4` within `maxPresses` (30); shortest route 10                                                                               |
| `flat-toggle`       | control, reaches `toggle` within `maxPresses` (30); shortest route 2                                                                       |
| `flat-clear4`       | reaches `clear4` within `maxPresses` (30); shortest route 10 (a first attempt that goes right must step back out of the `fieldB` dead end) |
| `flat-manual-route` | control with explicit presses, always passes (Down x7, Right x3)                                                                           |
| `flat-drift`        | Down x4 to `clear1`, then `focus:` to `clear4` (shortest 3 more presses)                                                                   |
| `lists-exit`        | Left to the nav, Right back, `focus:` to `navB`                                                                                            |
| `keyboard-drain`    | exploratory, the Down count is whatever the keyboard needs; record it                                                                      |
| `memory-row`        | row remembers `memC` across Up and Down                                                                                                    |
| `tabs-cross`        | `focus:` to `b4` (6 presses across screens), then to `a2` with `screen: tabs-a` (7 presses)                                                |
| `tabs-drift`        | `drift=1`: Right on `tabA` does nothing, so the exit to `tabs-b` is stale; expected to fail with `ROUTE_DRIFT` naming the exit edge        |
| `tabs-select`       | `focus:` to `d2` through the Select exit on `b1` (5 presses, exactly one Select)                                                           |
| `tabs-select-drift` | `drift=2`: Select on `b1` does nothing; expected to fail with `ROUTE_DRIFT` right after the one Select press (nothing pressed after it)    |

The `focus:` flows are the ones a navigation change should be judged on; the manual-route flow is the baseline that
tells a fixture or device problem apart from a `focus:` problem.

## Run on a real Roku (through the lease)

Run from the repository root. `<ip>` is the device, `<me>` your agent name. Installing and running both take the
device lease; never bypass it.

```
cd examples/focus-routing-app
zip -r /absolute/scratch/dir/focus-routing.zip manifest source components images
cd ../..
node bin/cli.js builds install /absolute/scratch/dir/focus-routing.zip --host <ip> --as <me> --purpose "focus fixture install"
node bin/cli.js e2e run examples/focus-routing-app/flows --host <ip> --as <me> --purpose "focus fixture run"
```

Run one flow with `e2e run examples/focus-routing-app/flows/flat-clear4.e2e.yaml --host <ip>`. Add `--junit <file>`
to keep the results. The press count of each `focus:` step is in the step detail as `{id: "clear4"} (N presses)`;
note it next to the shortest routes above.

Pass criterion: the step reaches the target within `maxPresses` (30). Measured on a Roku Ultra, three runs each,
identical every time: with the maps `flat-clear4` and `nested-clear4` take 10 presses (the shortest route); without
the maps (geometry planner only) both take 13.

What to expect: the `flat-manual-route` and `*-toggle` controls pass; the others pass
when `focus:` handles parent-relative bounds and dead ends, and fail with `focus:` errors (`gave up after 30
presses`, `reached an edge`) when it does not. Keyboard drain counts, list wrap behaviour and focus memory are
device facts: record what you see.

Screen maps: `brighttest.json` points `e2e.screens` at `flows/screens`. Every edge has a `ref` to the source line that defines it.

| Map                                | Screen           | Kind     | Notes                                                                                                                         |
| ---------------------------------- | ---------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `flat-panel`, `nested-panel`       | `flat`, `nested` | complete | the panel routes above; `toggle` has `composites` (2 inner presses per Up and Down); the nested map matches on its row groups |
| `memory`                           | `memory`         | complete | the row entry is a list (`memA`, `memB` or `memC`): which one depends on the remembered item                                  |
| `lists`                            | `lists`          | partial  | only the side-nav and list Left/Right routes; list Up/Down and wrap are device facts, so they are left to the navigator       |
| `keyboard`                         | `keyboard`       | partial  | only the `kbDone` edges; how many presses the keyboard drains before `kb` hands off Down is a device fact                     |
| `tabs-a`, `tabs-b`, `tabs-details` | `tabs`           | partial  | see the tabs section above                                                                                                    |

Check them
offline with `node bin/cli.js e2e screens check examples/focus-routing-app/flows/screens`. The `tabs` flows route across
those maps: the `focus:` step walks to the exit, presses it once, checks that the named screen opened, and goes on.

The channel reads only `contentId` and `drift` from the launch parameters.
