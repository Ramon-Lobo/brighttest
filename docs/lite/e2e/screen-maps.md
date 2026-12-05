# Screen maps

::: info At a glance
**What it is for:** telling `focus:` which arrow key moves focus where on one screen, and which exits lead to other screens, instead of guessing from geometry.

**You will:**
- Learn a map on a device with `e2e screens learn`
- Or write one by hand in `brighttest-screen/v1`
- Use maps in flows through `e2e.screens`
- Keep them fresh with `check --host` and `--update`

**First command:** `brighttest e2e screens learn --dry-run`
:::

The examples use a made-up `demo-app`.

## What a screen map is

A map is one JSON file, `<name>.screen.json`, in the schema `brighttest-screen/v1`. It describes one screen or menu:
how to recognise it (`match`), the nodes on it, and an edge for each key that matters (`from` a node, `key` an arrow key, `to`
a node, nothing, or another screen). `Select` is allowed only on an edge that exits to a named screen.

- Maps are optional. A flow with no maps behaves exactly as described in [Focus navigation](/e2e/flows#focus-navigation).
- A map predicts; it never replaces the read. Every press is still followed by a settled tree read.
- A map that disagrees with the device fails the step with `ROUTE_DRIFT`, so a stale map is loud, not silent.

## Learn a map on a device

`e2e screens learn` captures a draft map of the screen the device is showing, using arrow keys only. It never presses
Select, Back or Home, so put the device on the screen first (or reach it with a flow, see [`--via`](#reach-the-screen-with-a-flow-via)). It never writes a `Select` exit either: write those by
hand (see [Routes across screens](#routes-across-screens)). `--update` keeps the exits you wrote that it cannot observe.

```sh
brighttest e2e screens learn --host 192.168.0.50 --dry-run
brighttest e2e screens learn --host 192.168.0.50 --yes
```

Start with `--dry-run`: it reads the tree once, presses nothing, and prints the plan (screen label, focused node,
candidates, match rule, keys, press budget) and the edges predicted from geometry. Then run it for real. On a terminal
it asks `Press arrow keys on this screen (up to <budget>)? [y/N]`; without a terminal it needs `--yes`.

Things to know:

- **Lease.** It takes the [device lease](/guide/device-lease), releases it while the question waits, and takes it again
  before the first press, reading the screen again then. If the screen changed, it stops with exit `2`.
- **Refusals.** It refuses (exit `2`) when the app is not in front (`--app`, default `dev`), a system dialog is in
  front, or nothing is focused.
- **Name.** Without `--name`, the map is named after the id of the outermost visible node with an id, below the Scene
  (the focused node itself when it has no such ancestor). That is also the name `e2e screens check --host` matches, and
  it is the same with or without `--via`. With `--name <name>` your name is kept as given. A name is lowercase letters,
  digits and dashes; if that id is not a valid name, `learn` refuses before pressing and asks for `--name`.
- **Where it goes.** `<first e2e.screens folder>/<name>.screen.json`, else `flows/screens/<name>.screen.json`. `--out <file>`
  picks another path.
- **Overwrite and clashes.** It never replaces a file without `--force`. It also refuses (exit `2`) when another map in
  the library already has the name; `--force` writes anyway with a warning. After the run it warns when the draft's
  match rule is identical to another map's, because both would match the same screens.
- **Budget and keys.** `--max-presses` (1 to 1000, default 150), `--keys` (arrow keys only, default
  `Up,Down,Left,Right`) and `--inner-cap` (most presses spent draining one list or keyboard axis, default 12; a value above 199 is silently capped at 199).
- **Return to start.** After the last key it walks focus back to the node it started on, over the edges it learned and
  within the same press budget. The summary says `returned to start: yes|no|skipped`. This is only reported: it never
  changes the exit code or `complete`. It is skipped, with the reason, when pressing is unsafe (the app left, a dialog
  or crash appeared, Ctrl-C, focus or the screen was lost, or an error).
- **Ctrl-C.** Pressed during the run, it stops, puts the device back and writes the partial draft, then exits `130`. A second Ctrl-C gives up at
  once.

### Reach the screen with a flow: `--via`

A screen behind Select (a settings page, a details page) cannot be reached with arrow keys. `--via <flow>` runs an
authored flow first, under the same lease, then captures the screen it left:

```sh
brighttest e2e screens learn --via flows/open-settings.e2e.yaml --dry-run
brighttest e2e screens learn --via flows/open-settings.e2e.yaml --name settings-menu
brighttest e2e screens learn --via flows/open-settings.e2e.yaml --update flows/screens/settings-menu.screen.json --yes
```

- **Offline checks first (exit `2`, no device call).** The flow file must exist and load as a flow, be inside the project, have no net,
  state or log steps (`assertLog`, `expectNoLog`: log capture is off), also in subflows it names with `runFlow`, and its
  screen maps must resolve, with the same messages as `e2e run`.
- **One question, before the lease.** On a terminal it asks `Run <file> (<n> steps; it presses the keys it lists), then press arrow keys on the screen it reaches (up to <budget>)? [y/N]`.
  `N` or Ctrl-C exits `2` with `not confirmed; no keys pressed`. Without a terminal it needs `--yes` (exit `2` and no
  device call otherwise). `--dry-run` and `--yes` skip the question.
- **One lease window, with Home hygiene.** The lease is taken once, with the Home press `e2e run` makes (per the
  `deviceLease.hygiene` setting), and held from the flow through the end of the capture. It is not released for the
  question and taken again. The default `--purpose` is `e2e screens learn --via <file>`. Plain `learn` has no hygiene.
- **The flow's keys are its own.** It may press any key it lists, as in `e2e run`, including `focus:` steps that cross
  screens. The capture after it still presses arrow keys only, and never a `Select` exit. It returns to the start
  node of the screen it learned, not to the screen before the flow.
- **Nothing else is written or started.** The flow takes no screenshots, no video, no log capture, no hub and no
  route facts, and it writes no draft trace.
- **Failures.** A failing step exits `1` with `the --via flow failed at step <n> (<kind>): <message>; nothing learned`
  and no draft. A `requires:` the device does not meet exits `2`. Ctrl-C during the flow stops before the next device
  call and exits `130` with no draft; Ctrl-C during the capture writes the partial draft first, as without `--via`.
- **After the flow.** The plan is read on the screen the flow left, with the same refusals as plain `learn` (app not in
  front, dialog, nothing focused). The app is `--app`, else the flow's `appId`, else `dev`. The plan gains a
  `reached via: <file> (<n> steps)` line. `--dry-run --via` runs the flow (its keys are pressed), prints the plan and
  presses no exploration key.
- **Draft.** As without `--via`, with `provenance.createdFrom` set to `via <flow path>`. `--update` keeps the file's
  provenance.

The draft says `"complete": true` only when the run exhausted every key, hit no error, left no focusable node unreached
and tried all four arrows. Otherwise it says `"complete": false`. Always review a draft before you rely on it.

### Exit codes

| Exit | Meaning |
|---|---|
| 0 | Ok: a draft written after a complete run, or one that ended on the press budget, the wall clock or unreachable nodes. Also `--dry-run`, and `--update` without `--force` (nothing is written) |
| 1 | Unexpected error, or an abnormal stop (left the screen and could not return, app left, dialog, crash, focus lost); the draft is still written. Also a `--via` flow step that failed (no draft), and a failed write: the draft goes to a temp file, or to stdout |
| 2 | Usage error or refusal (app not in front, dialog, nothing focused, no terminal without `--yes`, output exists without `--force`, screen changed after the question, not confirmed (`N`, or Ctrl-C, at the prompt), `--update` with `--dry-run` or `--out`, the file appeared meanwhile when writing). With `--via`: the flow is missing, is outside the project, is not a flow, has net, state or log steps, or its maps are invalid; its `requires:` is not met |
| 3 | The draft or merge failed validation, or the `--update` file fails validation |
| 75 | The device is busy: see the [lease exit codes](/guide/device-lease#exit-codes) |
| 130 | Stopped with Ctrl-C (the partial draft is written first; during a `--via` flow, no draft) |

## Drafts from a run

`brighttest e2e run <flow…> --save-learned` turns the `focus:` moves of a run into draft maps, with no extra key
presses. It is off by default. When the run ends, each screen the run walked that has nodes with ids gets one `<name>.screen.json` in the first
`e2e.screens` folder (else `flows/screens`), the same place `screens learn` writes. A file that already exists is never
overwritten, so a reviewed map is safe, and a draft whose name any map in your screen library already uses is refused too; the summary says how many drafts were written and which were refused, with
paths relative to the project.

Drafts land in the live library, so later runs load them. A failed or aborted run still writes drafts from the presses
it verified. Select exits are never recorded in drafts (drafts are arrow-only); write them by hand. A draft records only the moves the run made, so it is never marked `"complete": true`. Review it, then add what the
run did not reach (or run `screens learn --update`). The same run always gives the same file: sorted edges and names
taken from the screen (a name Windows reserves, such as `con`, gets a `-screen` suffix).

## Write a map by hand

You can also write a map yourself. Save it as `flows/screens/demo-menu.screen.json` (the `name` must equal the file
name without `.screen.json`). An agent can write one from your app source with the `writing-focus-route-maps`
skill (see [agent skills](/guide/agent-skills)). Example file:

```json
{
  "schema": "brighttest-screen/v1",
  "name": "demo-menu",
  "match": { "present": ["menuList"] },
  "edges": [
    { "from": "homeTile", "key": "Down", "to": "settingsTile" },
    { "from": "settingsTile", "key": "Down", "to": null },
    { "from": "settingsTile", "key": "Right", "to": { "screen": "demo-settings" } }
  ]
}
```

The parts:

- **`match`**: when the map applies. `present` lists refs that must be visible (at least one); optional `absent` lists
  refs that must not be; optional `focusWithin` is a ref that must hold focus or contain it.
- **`nodes`**: optional aliases that turn a ref into a selector (`id`, `subtype`, `text`, `textContains`, `uri`,
  `index`), for when an id is not unique. A ref without an alias is a node id.
- **`composites`**: optional, for a list or keyboard whose inner cursor is invisible: `inner` presses per key before
  focus leaves it, and `wrap` keys that never leave it.
- **`edges`**: `{ from, key, to }`. `key` is an arrow key, or `Select` on an exit to a named screen only (rule S16).
  `to` is a node ref, a list of refs (any one of them), `null` (the key moves nothing) or `{ "screen": "<name>" }` /
  `{ "screen": null }` (focus leaves for another screen). An edge to a named screen is an exit, and exits are used for
  routing: `focus:` can walk them (see [Routes across screens](#routes-across-screens)). An edge can add `when`
  (`present` and `absent` refs), `note`, `ref` and `observed`.

Check the file offline, with no device and no lease. This example prints a warning that its exit screen `demo-settings` is
not in the library, and still exits `0`; add a `demo-settings` map or ignore it:

```sh
brighttest e2e screens check flows/screens
brighttest e2e screens check flows/screens --json
```

Without a path it checks `flows/screens/` in the current directory (the `e2e.screens` setting is not read offline). Exit `0` valid, `2` usage error or a path that does not
exist, `3` a map is invalid or unreadable, or a directory holds no maps. Each finding names the file and the JSON
pointer of the fault.

### Complete or partial

- **Partial** (`complete` unset or `false`): list the edges you know. Any (node, key) pair you leave out gets a geometry
  guess, as without a map.
- **Complete** (`"complete": true`): you claim every exit is listed. The planner drops geometry edges for that screen
  and uses only map and observed moves. If no listed route reaches the target, the step fails with `no route to <target>`,
  naming the map as complete.

Set `complete` by hand only when it is true: an edge left out of a complete map is a route the navigator will never try.

## Use maps in flows

Point the project at the maps in `brighttest.json`:

```json
{ "e2e": { "screens": ["flows/screens"] } }
```

`e2e.screens` is a path or a list of paths (folders or `.screen.json` files, relative to the project root, inside it).
Unset means no maps. A bad value stops `e2e run` with exit `2`.

Then write flows as usual. `focus:` recognises the screen on every settled read, and the step detail names the map:

```yaml
appId: dev
steps:
  - launch
  - focus: { id: clearButton }   # {id: clearButton} (7 presses on screen "demo-menu": map 7)
```

To narrow the maps a flow uses, set `config.screens` in the flow to a list of library names or paths ending in
`.screen.json`; `config.screens: []` turns maps off for that flow.

### How the planner uses a map

When it picks a press, the navigator ranks what it knows, best first: what this run observed, then the map's edges,
then the reverse of a move seen earlier, then a hint from another flow, then geometry. It compares routes by
out-of-beam guesses first, then presses, then unknown edges.

A partial map therefore falls back to geometry for every pair it does not list, and a short geometry guess can beat a
longer route made only of map edges. A wrong guess costs presses: the navigator undoes it and re-plans. Three remedies:

- list the blocked key as a `null` edge, for example `{ "from": "fieldC", "key": "Down", "to": null }`;
- list every blocked key on the screen;
- set `"complete": true` once every exit is listed.

### When the device disagrees

If a press contradicts the recognised map, the step fails at once with `ROUTE_DRIFT` and the message gives the file, the
JSON pointer of the entry and the press that disagreed. Either the app changed or the map was wrong. Maps never change by
themselves during a run.

## Routes across screens

When the target of a `focus:` step is not on the current screen, the step can walk the exits of your maps to reach it.
A step crosses screens only when all of these hold: the flow has maps, the target is not on the current tree, the
current screen is recognised by a map, the target's screen is known and is another one, and a route of named exits
leads there. Otherwise the step behaves as before, with the same messages and press counts. A target that is visible
on the current screen is reached on that screen only, even with `screen:` set.

```yaml
appId: dev
steps:
  - launch
  - focus: { id: infoButton }                       # on another screen: one map names it, so that is the target screen
  - focus: { id: backTile, screen: demo-menu }      # name the target screen yourself
```

- **The `screen:` key.** `screen: <name>` on a `focus` step names the screen map the target is on. The name must be one
  of the flow's maps; otherwise the flow fails before any device call with `focus step at line N names screen "x",
  which is not among this flow's screen maps`.
- **Inference.** Without `screen:`, and only for a selector that is exactly `{ id: X }`, the navigator looks for the
  maps that name `X` (as a `match` ref, an edge node, a composite or a `nodes` alias), other than the current screen's.
  Exactly one: that is the target screen. Several: the step fails with 0 presses and says `screen maps "p" and "q" both
  name it: add screen: <name> to the step`. None, or any other selector: no crossing; the usual "not found on screen"
  error gets the hint `add screen: <name> to reach it through the screen maps`.
- **Exit keys.** An exit is an edge whose `to` is `{ "screen": "<name>" }`. Its key is an arrow key, or `Select`.
  `Select` is accepted only on an exit to a named screen (rule S16 of the schema); it is rejected on any other edge,
  and Back and Home are never edge keys. The format is still `brighttest-screen/v1`, so a brighttest version older
  than this feature rejects a map that uses `Select`. Maps without it are unchanged.
- **The walk.** Breadth first over the exits: fewest exits first, then fewer `Select` exits, then edge order. For
  each exit the navigator walks on the current screen to the exit's `from` node (arrow keys only), presses the exit key
  once, checks that the named screen opened, and plans again from the new screen. An arrow exit on a list or
  keyboard keeps pressing until focus leaves it; `Select` is never repeated.
- **Select safety.** `Select` can open a screen, toggle a setting or start playback, so it is pressed only as an exit
  press, under these rules:
  - **Check before.** The press happens only if a settled read shows the exit's screen, focus on the exit's `from`
    node and the exit's `when` holding. Otherwise the step fails with `focus is not on the exit "b1" of screen
    "tabs-b" (on "b2"); exit not pressed`, and nothing is pressed. This applies to arrow exits too.
  - **One press.** `Select` is pressed once per exit, never inside an on-screen walk, a drain or the capture.
  - **Arrival check.** After the press the navigator reads the tree (and once more if needed). If the named screen's
    map matches, it has arrived. Otherwise the step fails with `ROUTE_DRIFT` against the exit edge: the screen did
    not change, another mapped screen opened (`should open screen "b", but opened screen "c"`), or no map matches the
    new screen. After a `Select` the last message adds that `Select` may have started playback or opened a screen the
    maps do not describe.
  - **No retry, no undo.** A drift after an exit press is never retried and never answered with a key press: there is
    no safe opposite of `Select`. The step fails where the device is.
  - **Order.** At equal exit counts, a route of arrow exits is preferred to one with a `Select` exit.
- **Do not put `Select` exits on toggles.** Never declare a `Select` exit on an item that toggles a setting, starts
  playback or confirms a dialog: the router will press it to get somewhere. There is no technical guard; this is for
  the person writing the map. Give the exit's target screen a specific match rule (a `present` node that only that
  screen has), because arrival is judged by it.
- **Drift on arrival, budget and hop cap.** A stale exit or match rule fails the step with `ROUTE_DRIFT` naming the file
  and the exit edge. One `maxPresses` covers the whole step, every press (arrow or `Select`) counts, and a step that
  runs out mid-route says `; crossing screens "a" -> "b" (reached "a")`. At most 8 exits per step, and a step never
  returns to a screen it left (`screen route loops back to "a"`).
- **The step detail** says so: `{id: "b4"} (6 presses across screens "tabs-a" -> "tabs-b": map 6)`.

A visible tab is a case to know. When the other tab stays in the tree on both screens, `focus:` to it takes the
on-screen walk, because a visible target never crosses. Write the move to the other tab as a plain `press`, or target a
node inside the other pane, which does cross.

## Keep maps fresh

Two commands help.

```sh
brighttest e2e screens check --host 192.168.0.50
brighttest e2e screens learn --host 192.168.0.50 --update flows/screens/demo-menu.screen.json
```

- **`check --host`** reads the tree once under the lease (no key presses, no Home presses). It reports which map
  recognises the screen now and which of its refs do not resolve. Recognition there is by name only: a map is
  recognised when its name is the id of the outermost visible node with an id, below the Scene. The full match rules are
  not applied yet. Because only the name is compared, a pane-level id can match broadly: a pane that stays in the tree
  keeps its id there after focus moves, so a map named after that id can match more than one screen. Put the device on the screen first. Maps are the ones named, else the `e2e.screens` setting, else
  `flows/screens/`.
- **`learn --update <file>`** explores the screen again and prints the diff against that map. It writes only with
  `--force`. Without `--name` the name in the file is used, and that file never counts as a name clash. Edges the file
  has and this run did not see are listed as "not observed" and kept (an edge whose key this run saw wrap is "dropped").
  In the merge, `complete`, provenance, `match` and `nodes` stay as they are. An unchanged edge keeps its `ref` and
  `note`; an edge whose target changed takes the new result and loses them. A composite this run saw replaces the
  file's entry.

Re-learn after a layout change, and when a step fails with `ROUTE_DRIFT`. Run `e2e screens check` in CI to catch a map
that no longer validates.

## What is not available yet

- `e2e screens learn` captures one screen with arrow keys only. It does not follow exits and it never writes a `Select`
  exit, so those are written by hand.
- Back and Home cannot be exits: where Back goes depends on the app's history, and Home leaves the app.

## Related

- [Flow reference: screen maps](/e2e/flows#screen-maps): matching, library, errors and `ROUTE_DRIFT`
- [Authoring flows](/e2e/authoring): `inspect`, `record` and making an app selectable
- [CLI reference: e2e screens](/guide/cli-reference#e2e-screens-learn-and-e2e-screens-check-host): every flag and exit code
- [Device lease](/guide/device-lease): why `learn` and `check --host` can wait or exit `75`

**Full guide:** [Screen maps](full:/e2e/screen-maps) — the original wording.
