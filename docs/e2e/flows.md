# Flow reference

A flow is a small YAML file (`*.e2e.yaml`) describing a scripted UI journey. It parses to an internal
step model that the runner executes against the device.

## File shape

```yaml
appId: dev              # channel to launch (default: dev). --app overrides it.
config: { timeout: 8 }  # optional per-flow overrides (timeout in seconds, noSystemDialog, redactState, ready*)
requires: { firmware: ">=12.5" }  # optional: skip the flow on a device that does not match
steps:
  - launch
  - assertVisible: { id: homeScreen }
  - ...
```

A step is either a **bare word** (`launch`, `back`, `home`) or a **single-key map** (`press: Select`,
`assertVisible: { id: x }`). Values are scalars or inline maps like `{ id: foo, count: 2 }`, which may
nest. This is a deliberately small YAML subset, and the parser rejects these with a line-referenced error:

- tabs, and any line that is indented differently from its block (a mis-indented or orphaned line);
- a duplicate key in a block map (the error names the first line that set it);
- a block line that is not `key: value`, an unterminated string or inline map or list, and trailing text after an
  inline value;
- an unknown step name, an unknown key inside a step map, and a flow with no `steps:` sequence or an empty one.

It does not catch everything: a top-level key other than `appId`, `config`, `steps` and `requires` is ignored, a
duplicate key inside an inline `{ … }` map keeps the last value, and YAML extras such as anchors are read as plain
text. Check those by eye.

## Steps

| Step | Meaning |
|---|---|
| `launch` / `launch: { contentId, mediaType }` | Start the app, optionally deep-linking |
| `press: <Key>` / `press: { key, count }` | One or N keypresses (`Up`/`Down`/`Left`/`Right`/`Select`/`Back`/…) |
| `holdKey: { key, ms }` | Hold a key down for `ms` milliseconds (keydown, wait, keyup; see below). The map form is required: a scalar `holdKey: Right` is a parse error |
| `requires: { … }` | Skip the rest of the flow unless the device matches (see below) |
| `pressUntil: { key, visible: <selector>, max }` | Repeat a key until a selector appears (e.g. scroll a row) |
| `focus: <selector>` | Arrow-key **path-find** focus onto a node (see below) |
| `text: "hello"` | Type text into the focused field via `Lit_` keypresses |
| `assertVisible: <selector>` | Poll until the selector is present (else fail) |
| `assertGone: <selector>` | Poll until the selector is absent |
| `assertText: { …selector, equals \| contains }` | Assert a node's text |
| `assertField: { …selector, field, equals \| contains }` | Assert **any** field the node exposes (any value `inspect` shows) |
| `assertFocused: <selector>` | Assert the node currently has focus |
| `assertState: { path, equals \| contains }` | Assert a value in the app's published state ([App state](/e2e/app-state)); with `layer: node\|m` and `node: { id }` it reads that node through the hub |
| `assertPlaying` / `assertMedia: { state }` | Assert ECP media-player state (reliable during video) |
| `wait: <ms>` / `wait: { ms }` | Pause a fixed number of **milliseconds** (contrast the second-based `timeout`) |
| `waitFor: { …selector, timeout }` | Explicit wait for a selector |
| `runFlow: { file, env? }` | Run a reusable subflow inline (path relative to this flow); `env` values substitute `${name}` in it |
| `assertLog: <text>` / `assertLog: { pattern, timeout }` | Poll the device log until a line contains `text` (or matches `"/regex/"`) |
| `expectNoLog: <text>` | Fail if any log line so far in this flow matches |
| `screenshot: <name>` | Save a PNG/JPG artifact |
| `back` / `home` | Convenience for `press: Back` / `press: Home` |

**Key names are validated.** `press`, `pressUntil` and `holdKey` accept only the ECP key names `Home`, `Rev`, `Fwd`, `Play`, `Select`, `Left`, `Right`, `Down`, `Up`, `Back`, `InstantReplay`, `Info`, `Backspace`, `Search`, `Enter`, `FindRemote`, `VolumeDown`, `VolumeMute`, `VolumeUp`, `PowerOff`, `ChannelUp`, `ChannelDown`, `InputTuner`, `InputHDMI1`..`InputHDMI4`, `InputAV1`, plus `Lit_<char>` (one literal character). Names are case-sensitive. A typo such as `press: Rigth` fails when the flow is parsed, by `e2e lint` and by `e2e run` alike, with `unknown key "Rigth"; valid keys: …`. When every flow in a run fails this validation (or a bad `requires:` / `holdKey`), the run stops before the first device request.

**Step values are validated when the flow is parsed.** A bad value fails `e2e lint` and `e2e run` with a line-referenced error, before any device request:

- **Map keys.** `press`, `holdKey`, `wait`, `assertPlaying`, `assertLog`, `expectNoLog` and the selector steps (`assertVisible`, `assertGone`, `assertFocused`, `pressUntil`) accept only the keys their entry in the step catalog lists. Another key fails with `unknown key "<name>" (valid keys: …)`, so a typo such as `cuont` is no longer ignored.
- **Counts are whole numbers from 1 to 1000.** This covers `press: { key, count }`, `pressUntil: { …, max }` and `focus: { …, maxPresses }`. `0`, a negative number, a fraction, `NaN` and anything above 1000 are errors; before, `0` was silently replaced by the default. Leave the key out to get the default (1 press, `max` 20).
- **Timeouts are whole seconds from 1 to 3600.** This covers `timeout` on `waitFor`, `assertPlaying`, `assertMedia`, `assertState`, `assertLog` and `expectNoLog`. A fractional value such as `timeout: 1.5` is rejected (use `2`), as are `0`, negative values and anything above 3600. Leave it out for the step default (`config.timeout`).
- **`wait` is milliseconds from 0 to 3600000** and `holdKey` `ms` is 1 to 30000.
- **Text stays text.** `text`, selector fields (`id`, `subtype`, `text`, `textContains`, `uri`), `equals`, `contains`, `field` and `pattern` are kept as strings. A bare number or boolean becomes its text, and a map, list or `null` is an error. A scalar with a leading zero (`007`, `0000`) is read as text, not as a number, so a code such as `id: 007` matches `007`.

**`holdKey: { key, ms }`** sends `keydown`, waits `ms` (1 to 30000), then sends `keyup`. The `keyup` is always attempted, also when the `keydown` or the wait fails, so a key is not left held on the device. If the hold itself failed, that error is reported and a failing `keyup` is appended as `(keyup also failed: …)`; if only the `keyup` failed, the step fails with `keyup <Key> failed (HTTP <status>)`. The `keyup` is retried like any queued request (a repeated keyup is harmless). Limits: Ctrl-C or SIGTERM in the middle of a hold can leave the key down on the device (the lease handler re-raises the signal), and a Studio abort during a hold still sends the `keyup`, up to `ms` later. `holdKey` without a map or a `key`, and a non-boolean `config.noSystemDialog`, are parse errors.

**`requires:`** skips instead of failing. Put it at the top of the flow or as a step (a step-level `requires` skips the rest of the flow from that step; earlier steps keep their result). Keys, all optional but at least one:

| Key | Meaning |
|---|---|
| `firmware: ">=12.5"` | Software version (always quote it: an unquoted `12.10` is a number and is rejected, because YAML would read it as 12.1) compared per dotted number; operators `>=` (default when bare), `>`, `<=`, `<`, `=` |
| `videoMode: 1080p` | Equals the device's reported video mode (falls back to `ui-resolution` when the device has no `video-mode`), case-insensitive |
| `deviceClass: box` | One of `tv`, `box`, `stick` (from `is-tv` and `is-stick`) |

The values come from the `device-info` record the run already reads at the start (no extra request). A value the device did not report counts as unmet and the reason says so. A skipped flow prints `○ <flow> skipped: <reason>`, counts in the summary as `N skipped`, and does not change the exit code. If every flow in the run is skipped, nothing was tested, so the run prints `no flow ran: N skipped by requires:` and exits 1 (a run where some flow ran and passed still exits 0). Pass `--fail-on-skip` to `e2e run` to make any skip (a skipped flow, or a step-level `requires` that skipped the rest of a flow) exit 1 with `--fail-on-skip: N skipped by requires: <flow: reason; …>`; without the flag nothing changes. Skipped flows are counted separately from step counts. A `requires` inside a sub-flow (`runFlow`), flow-level or step-level, skips the whole parent flow from that `runFlow` step on, not just the sub-flow. Studio shows a skip as a `skipped` event and does not mark the run failed. With `--junit <file>` the reason is also written to the JUnit file as `<skipped message="…">` (see [Scaling & CI](/e2e/scaling#junit-output)).

**`config: { noSystemDialog: true }`** refuses to act while a system dialog is the foreground: before `press`, `holdKey`, `text`, `back`, `home`, `focus` and `pressUntil` the runner reads the tree and fails the step with `noSystemDialog: a system dialog is in front; refusing to <action>` (no key is sent), and a `launch` that ends with a system dialog in front fails with the same prefix. It reuses the launch readiness gate's detection (root node subtype `SystemDialog` or `StdDlgSystem`), whose shapes are not yet confirmed on hardware.

**Launch parameters apply on a fresh launch only.** Params are the flat keys of the `launch` map, for example `launch: { netdiag: "http://127.0.0.1:8787/status/503" }`; do not nest them under a `params:` key, because the nested object is sent as `params=[object Object]`. The runner rejects any launch param whose value is not a string, number or boolean (objects, arrays and null), before any device call. The legacy example app reads `scene=`, `netdiag=`, `noinput=`, `stress=`, `stresskb=`, `stressfields=` and `stresstree=` in `examples/legacy-app/source/main.brs`. Write a value as it is, including one with `://` such as a URL: brighttest percent-encodes every key and value when it sends the launch request, so do not encode a value by hand (it would be encoded twice and the channel would receive the encoded text). Params reach the channel only when it starts, and Roku ignores them if the channel is already running. When params are set, the runner presses Home and waits 800 ms before it launches, so they always reach a fresh start. `examples/legacy-app/flows/network-legacy.e2e.yaml` passes `netdiag` with the same URL that `examples/legacy-app/source/Config.brs` uses as its default, so a pass of that flow does not prove the param path worked.

**Net-mock flows** (any flow with `config.net` or a `mockHttp`, `waitForRequest`, `assertRequest`, `recordHttp` or `clearHttp` step) need a channel built with `instrument build --net` and the instrument hub. `e2e run` starts the hub, and `BRIGHTTEST_HUB_TOKEN` must be the same value at build and run time. `examples/greenfield-app/flows/network.e2e.yaml` and `examples/legacy-app/flows/network-legacy.e2e.yaml` are both net-mock flows.

**State flows** (any flow with `config.state` or a `waitForAgent`, `setState`, `snapshot`, `restore` or `callFunc` step) need a channel built with `instrument build` (the state agent) and the instrument hub, which `e2e run` starts inside the device lease. `BRIGHTTEST_HUB_TOKEN` must be the same at build and run time. A state step needs a hello from the agent that arrived since the flow started, so the flow must launch the app (`launch`) before its state steps; `waitForAgent` waits for that new hello, and a hello from an earlier flow does not count. A build that never says hello fails right after `launch` with `STATE_NOT_INSTRUMENTED` instead of waiting out step timeouts. A relaunched agent only receives commands queued after its hello, never earlier ones.

**A flow may start without a Home step.** Nothing requires `home` or `press: Home` before `launch`. The runner
presses Home twice (best effort) when it acquires the device lease, before the first flow, but not between flows, so a later flow
starts from wherever the previous one left the device. `launch` with no params sends the launch request and waits
for readiness; if the channel is already running, Roku keeps it and its current screen, and `launch` does not
restart it. Only a `launch` with params presses Home first (800 ms wait), so the app starts fresh. If a flow needs
a known first screen, begin it with `home` and then `launch` (or give `launch` params).

| Step | Meaning |
|---|---|
| `waitForAgent: { timeout: 10 }` | Wait (seconds) until the agent has said hello since this flow started; takes only `timeout` (bare `waitForAgent` uses the step timeout) |
| `setState: { layer: global, path: user.tier, value: premium }` | One write. `layer` is `global` (default), `scene`, `node` (add `node: { id: heroTitle }`) or `registry` (`path` is `<section>.<key>`) |
| `setState: { layer: global, ops: [ { path: a, value: 1 }, { path: b, value: 2 } ] }` | A batch sent as one command with one ack. Every op is checked first (path, type, no crossing a node reference); if any fails, nothing is applied and the error names it as `ops[N]` (0-based). A failure that only shows once an earlier op of the same batch has applied (for example writing `a.b` after setting `a` to a number) leaves the earlier ops applied, with no rollback, and says how many. Not available for `registry` |
| `snapshot: fresh_home` | Store the agent's state layers under a name, scoped to this flow |
| `snapshot: { name: fresh_home, nodes: [ heroTitle, homePanel ] }` | Same, and also store the listed nodes' fields so `restore` can write them back. `nodes` is a non-empty list of node id strings; repeated ids are dropped. `restore` rejects `nodes` (it restores whatever the snapshot holds) |
| `restore: fresh_home` | Write a snapshot of this flow back (best effort); an unknown name fails with `STATE_SNAPSHOT_NOT_FOUND` before anything is sent |
| `callFunc: { node: { id: homePanel }, fn: resetHome, args: [] }` | Call a node function with at most one argument (`args[0]`; pass an object to send several values). `fn` must be listed in `instrument.state.callable` in `brighttest.json` (names compared ignoring case, see [Callable names](./app-state.md#callable-names)); otherwise the flow fails when it starts, before its first step runs. There is no name-prefix exemption |

**Snapshots** live in the hub's memory only: at most 20 per run, each at most 64 KB, scoped to one flow (its file path plus the run label, so same-named flows or parameter units never share them), dropped when the flow ends and lost when the run ends. This differs from the earlier plan to write snapshot files under `.brighttest/state/`; nothing is written to disk. A full store fails the `snapshot` step with a message saying so.

Every state step takes `ack: applied | reflected` and `timeout:` (seconds, greater than 0; omit it for the step default, which is the flow's `config.timeout`). The default ack comes from `config: { state: { ack: reflected } }` and is `applied` otherwise. The step waits up to its timeout even if the hub's own, shorter ack limits have passed, because a late ack still counts. A failure reports the ack phase reached (`received`, `applied`, `reflected` or `none`) and carries a typed code: `STATE_ACK_TIMEOUT`, `STATE_CMD_FAILED`, `STATE_NOT_INSTRUMENTED`, `STATE_NO_HUB`, `STATE_SNAPSHOT_NOT_FOUND`, `STATE_TOO_LARGE`, `STATE_BAD_COMMAND`. Unknown keys, wrong types and bad layers are rejected when the flow is parsed (a validation error, so the run stops before any device call). `dispatch` is not a flow step yet (the agent answers "not supported" until a later release).

**Launch readiness.** `launch` on the dev channel does not return on the first sgnodes answer: it waits until the dev channel is in front (`active-app`), sgnodes answers under a short client timeout (a slow or `FAILED` read counts as not-ready), two consecutive reads have the same focus signature, and no osd facade or root system dialog is on top. A Home reading is tolerated for a grace window after launch, then fails the launch; a 404/5xx on the launch request right after a sideload is treated as "maybe launched" and the same checks decide. After 3 consecutive failed sgnodes reads, readiness accepts the `/query/app-ui` tree instead (see [Tree source fallback](scaling.md#tree-source-fallback)). All timing values live in one object (`READY_DEFAULTS` in `lib/e2e/ready.js`) and a flow can override them under `config:` with `readyTimeout`, `readyInterval`, `readySgnodesTimeout`, `readyHomeGrace` (milliseconds) and `readyStableReads`; `readyNode: <id>` additionally waits for that node to exist. The defaults are starting values pending device data, and the osd/dialog shapes are not yet confirmed on hardware.

**Device logs.** Inside the device lease the lane opens the device's BrightScript console on port 8085 (one connection per run; the device allows only one client, so a telnet session or another tool holding it makes `assertLog`/`expectNoLog` fail with that reason). Lines are ANSI-stripped, a partial line is flushed after 250 ms, and the history the console replays on connect is discarded, so a flow only sees its own output. `assertLog` polls for a matching line; `expectNoLog` checks what has been captured so far and does not wait. The flow's lines are saved next to the screenshots as `<flow>.log` (`seq<TAB>line`). A `Brightscript Debugger>` prompt means the app crashed: the step fails with the parsed backtrace, Home is pressed, and a failure bundle `<flow>-failure/` is written for any failed step (`error.json`, `log-tail.txt` with the last 50 lines, `tree.xml`, and the screenshot or `screenshot-error.json`). Set `ROKU_LOG_PORT` to use a console port other than 8085.

Assertions **poll** until satisfied or the step timeout elapses (`config.timeout`, `--timeout`, default
10s), so you rarely need explicit waits — screens are given time to settle. Prefer `assertVisible`/`waitFor`
over a fixed `wait`; reach for `wait: <ms>` only when a step must pause for a *fixed* duration with nothing
to poll on (a timed splash, an animation, a debounce). Note the units: `wait` is **milliseconds**, while
`timeout`/`waitFor` are seconds. A flow stops at its first failing step (fail-fast within a flow).

**Adding a step (maintainers).** Every step name lives in `lib/e2e/step-catalog.js` (group, detail, snippet, map keys, example). The parser rejects a step that is not listed there, and `test/e2e-step-catalog.test.js` fails when the parser or runner handles a step the catalog lacks, or when a catalog step is missing from this page or the flow-reference skill.

## Selectors

A selector matches nodes in the live tree. Combine keys to narrow (all must hold):

```yaml
{ id: settingsTile }                 # built-in id — the stable, preferred hook (matched as name=)
{ subtype: Poster }                  # node type
{ text: "Play" }                     # exact visible text
{ textContains: "Continue" }         # substring of visible text
{ uri: "pkg:/images/hero.png" }      # image/poster uri
{ subtype: RowList, index: 0 }       # the Nth match (0-based)
```

Extra filters: `visible: true|false`, `focusable: true`, `focused: true`.

`focused: true` selects the **deepest** focused node. The device flags every node on the focus chain (scene, containers, the focused leaf) as focused, so the selector keeps only the focused node that has no focused descendant; other keys in the same selector then apply to that node.

::: warning Selectors use `id`, not `testId`
A dedicated `testId` field is **invisible** to `sgnodes` — Roku only dumps a fixed set of built-in
fields, and a node's `id` surfaces there as the `name=` attribute. So the selectable hook is the
built-in **`id`**. If your app has none, use `text`/`subtype`, or auto-inject ids at build time — see
[Authoring flows](/e2e/authoring).
:::

::: tip `Group` shows up as `RenderableNode`
A node created as `Group` is dumped by `sgnodes` with the subtype `RenderableNode` (seen on firmware
16.0.4), so `{ subtype: Group }` will not match. Select by `id` or `text` instead. Custom fields stay
invisible there too (re-confirmed on 16.0.4).

Run `brighttest e2e lint <flow…>` to get a warning (exit 0) for every `subtype: Group` selector.
:::

Stability preference: `id` → `text`/`subtype`. Prefer ids for anything you assert on repeatedly.

## Asserting arbitrary node fields

`assertText` handles the common case; `assertField` generalizes it to **any** field a node exposes —
exactly the fields [`e2e inspect --id <x>`](/e2e/authoring) prints. Give it a selector, a `field:` name,
and `equals:` or `contains:`.

```yaml
- assertField: { id: hero, field: uri, equals: "pkg:/images/hero.png" }
- assertField: { id: title, field: opacity, equals: 1 }
- assertField: { id: progressBar, field: width, contains: "480" }
```

Discover field names by running `e2e inspect` on the node — every line under *fields* is assertable
(`uri`, `opacity`, `bounds`, `width`, `translation`, `visible`, `color`, …; the built-in id surfaces as
`name`). Values compare as **strings** (sgnodes reports fields as text): `equals` is an exact match and
`contains` is a substring — useful for tuples like `bounds="{820, 400, 280, 64}"`. Like the other
assertions, it polls until it matches or the step timeout elapses.

## Focus navigation

Roku has no tap: "click X" means moving focus to X with the D-pad. `focus: <selector>` runs a bounded,
deterministic loop — read the settled node tree, plan a route over the nodes that can hold focus, press one key,
wait for the UI to settle, re-read, and re-plan when focus lands somewhere else; give up with a clear error (and a
screenshot) after `maxPresses`. A focused keyboard (or other composite whose inner cursor is invisible in the node tree) gets up to 8 consecutive presses per key before the navigator reports an edge, so `focus:` on a target after a keyboard may need up to that many presses. Lists and grids (`LabelList`, `MarkupList`, `CheckList`, `RadioButtonList`, `MarkupGrid`, `RowList`, `PosterGrid`, `ZoomRowList`) get the same treatment, because they report one focused node while their item cursor moves; the single-column lists (`LabelList`, `MarkupList`, `CheckList`, `RadioButtonList`) only on Up/Down. The allowance is 8 consecutive presses per key (a mini keyboard needs 7 Downs from its top row to release focus), so a list with more than 8 items still counts as blocked before the cursor leaves it (limit: use `press` with a `count` for long lists).

**Geometry.** SceneGraph reports a node's `bounds` in its parent's coordinate space, so the navigator adds the `translation` of every ancestor to get scene-space positions before comparing two nodes. A target in a different row `LayoutGroup` than the focused node is therefore steered to correctly. The raw `bounds` that selectors and `e2e inspect` show are unchanged. Nodes that share an id are told apart by their path from the nearest ancestor with a unique id (`#rowB/Button[1]`), not by position. Scale and rotation are not applied: a node inside a scaled or rotated parent is placed as if it were not.

**Planning.** The navigator builds a focus graph from the settled node tree: the nodes that can hold focus, and for each node and arrow key the node that key is predicted to reach (the nearest candidate in that direction, in the Android `FocusFinder` order). A prediction whose target overlaps the focused node on the other axis is in-beam; one that does not is a long shot. It plans the route with the fewest long shots, then the fewest presses, presses one key, waits for the UI to settle, and re-reads. If focus landed where the plan said, it presses the next key of the plan; if not, it remembers where that key really led (so the same guess is not made twice) and plans again from the real position. A list, grid or keyboard counts as one edge that takes several presses (see above). Every press is followed by a settled read before the next decision.

**Dead ends and backtracking.** Apps that route focus themselves (a panel's `onKeyEvent` picks the next node) can have a node with no exit toward the target. When every planned route has been disproved, the navigator takes one explore step at a time: the untried key on the current node that points most at the target (the reverse of the key it arrived by is tried first among the rest), and when the node has no untried key it walks back along the moves it recorded to the nearest node that still has one. A key is not explored twice on the same node (retreats replay moves it already recorded), the whole walk is deterministic, and every press counts against `maxPresses`, so a target behind several dead ends can need a higher `maxPresses`. Exploring presses keys that point away from the target, which can have side effects in an app (a side navigation opening, a tab switching); if a key must not be pressed, reach the node with explicit `press` steps instead. There is no separate cap on exploration beyond `maxPresses`, and the `not converging` guard no longer exists: with `maxPresses` up to 1000, a device that never settles on the target can use the whole budget before the step fails.

**Leaving the screen.** If a press leaves the screen and the target is gone from the tree, the navigator presses the opposite key once. If the screen comes back it plans around that move; if not, the step fails with `pressing <key> on #<id> left the screen and <opposite> did not bring it back`. When the press that left the screen is the last one allowed, the error ends with `left screen <name>; not returned`.

**Budget.** Every press counts against `maxPresses`, and the walk stops with `gave up after <n> presses` when it runs out. When the route with the fewest long shots needs more presses than are left, the navigator takes the cheapest route by presses instead (a list or keyboard of unknown depth counts as one press). An up-front refusal, `focus: {id: x} needs <n> press(es) from #<id> but only <m> of maxPresses <k> are left`, exists only for routes made entirely of known moves, which applies once screen descriptions are fed to the navigator; today a tight budget ends with `gave up after <n> presses`. Predicted moves are guesses, so a budget they might meet is never refused.

Errors: `reached an edge` means every key was tried on every node the navigator could get back to, and it lists the keys pressed (`keys pressed: Down, Right, Left, ...`). `is aligned with focus but never received it` is reported only after that same search finds nothing. `gave up after <n> presses` lists `keys pressed` and the last dead end. If the target leaves the node tree (a list scrolled it away), the navigator keeps steering at the last position it saw. If the route needs keys the geometry can't suggest, write it with explicit `press` steps.

**When a focus step fails.** The error names the target (`focus: {id: x}`) and, for `reached an edge` and `is aligned with focus but never received it`, the node that has focus at the end (`focused: Button#home`) together with the keys pressed; `gave up` names the target and the keys pressed but not the focused node, so check the screenshot attached to the step for where focus stopped. Then: (1) confirm the target can hold focus (`focusable`) and is visible on that screen; (2) if the keys pressed show the walk going the wrong way, lead with `focus:` to a nearer anchor or move part of the route into explicit `press` steps; (3) if the walk ran out of budget on a long but valid route, raise `maxPresses`; (4) if exploring would press a key with side effects, reach the node with explicit `press` steps.

The step detail names the route: `{id: clear4} (10 presses on screen "panel": geometry 10)`. On the simulated test panel (a fake device, not hardware) the same step took 20 presses with the previous navigator and takes 10 now (flat layout; the nested layout takes 13). On a real device both layouts measured 13 presses. The counts are by kind of move: `observed` (a move seen earlier in the same step), `reverse` (the opposite-key press after leaving the screen), `geometry` (a planned move) and `explore` (an untried key).

```yaml
- focus: { id: settingsTile }              # navigate, then stop (does not Select)
- press: Select
# tune the guard when a grid is large:
- focus: { id: farTile, maxPresses: 40 }
# the target is on another screen map (see Screen maps):
- focus: { id: b4, screen: tabs-b }
```

Because it drives from wherever focus currently is, lead your flow with a `focus:` to a known anchor
rather than assuming the initial focus position (relaunching a running channel does not reset it).

## Learned routes in a run

Within one `brighttest e2e run`, every `focus:` press teaches the navigator something, and later flows use it.
For each press the run keeps the node focus was on, the key, and where focus landed: another node, nowhere (the
press moved nothing) or off the screen. For a list or keyboard it also keeps how many presses the inner cursor
took. A later flow that reaches the same screen uses these facts when it plans, so it does not repeat a press that
was already seen to do nothing, or a guess that was already seen to be wrong.

- **A hint is checked, never trusted.** A fact only predicts a press. The navigator still presses one key and reads
  the settled tree before the next decision, and writes what it saw back. A wrong prediction costs one press and is
  re-planned from the real position.
- **When a fact is confirmed.** A fact seen once, by one other flow, is a hint. It is confirmed once it has been
  seen at least twice with the same result and never with a different one (two sightings inside one flow count).
  The navigator prefers confirmed facts to hints, and hints to geometry. If a press later lands somewhere else,
  the fact is marked unstable for the rest of the run: it is planned like geometry, never confirmed again, and
  the navigator does not repeat the mispredicted press inside the flow that saw the contradiction.
- **Facts never leave the run.** They live in memory for the length of one `e2e run` command. Nothing is written to
  disk, to a screen map or to a report, and the next run starts empty. Run a flow alone and it gets no hints from
  other flows, only from its own earlier `focus:` steps.
- **Per device and per app.** Flows share facts only when they run on the same device and the same app
  (`--app`, else the flow's `appId`, else `dev`). Another device or another app starts with nothing, even for an
  identical screen.
- **Per screen.** A screen is recognised by the ids of its visible nodes, so focus position does not matter, but
  adding or removing an id container makes another screen. Facts of other screens are kept but never used.
  The nested and flat panels of the focus fixture have the same buttons inside different containers, so they are
  different screens and do not share facts.
- **What the step detail prints.** The route counts include two kinds of move that come from facts: `hint` for a
  press taken from a fact seen once by another flow, and `observed` for one taken from a confirmed fact (or one
  this flow saw itself), for example `{id: clear4} (11 presses on screen "panel": hint 11)`. A first flow that
  learns everything itself prints `geometry`, `explore` and `reverse` as before.

## Screen maps

The [screen maps guide](/e2e/screen-maps) walks through learning, writing and keeping maps. A screen map is a JSON file (`*.screen.json`, schema `brighttest-screen/v1`) that tells `focus:` which key moves focus
where on one screen, so it does not have to guess from geometry. Maps are optional: a flow with none behaves as
described above. Write one by hand or draft it from a device with
[`e2e screens learn`](/guide/cli-reference#e2e-screens-learn-and-e2e-screens-check-host), then check it offline with
`e2e screens check`.

A map has a `name` (a lowercase slug that must equal the file name without `.screen.json`), a `match` rule that says
when the map applies (`present`: refs that must be visible, at least one; optional `absent`: refs that must not be;
optional `focusWithin`: a ref that must hold focus or contain it), optional `nodes` (aliases for selectors, used when an id is
not unique), optional `composites` (a list or keyboard: `inner` presses per key before focus leaves it, `wrap` keys that
never leave it) and `edges`. An edge is `{ from, key, to }`, where `key` is an arrow key (or `Select`, only on an exit to a named screen) and `to` is a node ref, a list of refs
(any one of them), `null` (the key moves nothing) or `{ "screen": "<name>" }` / `{ "screen": null }` (focus leaves for
another screen). An edge may carry a `when` condition (`present` / `absent` refs), a `note`, a `ref` and an `observed`
count. The file is validated before any device call.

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

### Choosing the maps a flow uses

- **Project library.** The `e2e.screens` setting in `brighttest.json` is a folder or a `.screen.json` file, or a list of
  them, relative to the project root. A folder contributes its `*.screen.json` files (not subfolders), in file name
  order. There is no default: with `e2e.screens` unset, no maps are loaded, and `e2e screens check` without a path
  looks only at `flows/screens/`.
- **Per flow.** `config.screens` in a flow lists the maps it uses, by library name or by a path ending in
  `.screen.json` (relative to the flow file, and inside the project root). `config.screens: []` turns maps off for that
  flow. Unset, the flow uses every map in the library. A flow run with `runFlow:` can carry its own `config.screens`, which narrows the maps for
  that subflow only.
- **Resolved before the device.** `e2e run` resolves the library and each flow's maps before it touches a device. A
  problem stops only the flows involved (reported as failed); the other flows still run. When no
  flow is left, no device is contacted and the run exits `2`. A problem in `e2e.screens` itself stops the whole run with exit `2`.

Errors you can see (each names the file and, for map files, the JSON pointer of the fault):

| Message | Cause |
|---|---|
| `e2e.screens must be a path or a list of paths (got ...)` | wrong type in `brighttest.json` |
| `e2e.screens[1] must be a non-empty path string (got ...)` | an empty or non-string entry |
| `cannot read: missing` | a path in `e2e.screens` does not exist |
| `no screen map named "x" in the library` | `config.screens` names a map the library does not have |
| `screen map "x" exists but is invalid (see its findings)` | the named file failed validation; its own findings are listed too |
| `... is outside the project root`, `resolves outside the project root (symlink)` | a path leaves the project |
| `name "x" is also used by <file>` | two library files share a name |
| `name "x" is chosen twice (...)` | `config.screens` selects the same map twice |

### Recognition while focusing

At every settled tree read, `focus:` tries the flow's maps in list order. A map is recognised when every `present` ref
is a visible node, no `absent` ref is, and `focusWithin` (if set) holds. The first match wins; a flow whose `present`
ref names several visible nodes fails with a message asking for a `nodes` alias. Later matches are listed in failure messages
(`[screen map "x"; also matched: y]`). The step detail then names the map instead of the guessed screen label, and counts its
moves as `map`: `{id: clear4} (7 presses on screen "demo-menu": map 7)`.

### Map edges in the plan

A recognised map's edges rank above geometry and below what this run has already observed (including learned routes
across flows). An edge whose `when` holds beats an unconditional one for the same node and key. A `to` list accepts
any of its nodes, and landing on another than the planned one re-plans from there. A `null` edge records a key known to
do nothing, so the planner will not try it. An edge to `{ screen }` is a way out of the screen, and a route: `focus:` can walk it to reach a target on another screen (see below). `composites` tell the planner how many
presses a list or keyboard takes before focus leaves it. Every press is still followed by a settled read; the map predicts, it
never replaces the read.

### Partial maps fall back to geometry

A (node, key) pair the map does not list gets a geometry edge, as without a map. The planner compares routes by
out-of-beam guesses first, then presses, then unknown edges, so a short geometry bet can beat a longer route made only of
map edges, and a wrong bet costs presses. On the flat panel fixture a partial map gave 13 presses (`map 11, geometry 1,
reverse 1`): `fieldC` + `Down` was guessed and swallowed, and the navigator had to undo and re-plan. The complete map
gave 10. Three remedies:

- list the blocked key as a `null` edge: `{ "from": "fieldC", "key": "Down", "to": null }`;
- list every blocked key on the screen;
- set `"complete": true` once every exit is listed. A complete map drops geometry edges for its screen, so only map and
  observed moves are planned; if no listed route reaches the target the step fails with `no route to <target> ... its
  map is complete and lists none`.

Move kinds in the step detail are `map`, `hint`, `observed`, `reverse`, `geometry` and `explore`. `reverse` is the
opposite-key press after leaving the screen, and also a move taken as the reverse of a move seen earlier (this run, or a
map edge).

### When the device disagrees: ROUTE_DRIFT

If a press contradicts the recognised map, the step fails at once with code `ROUTE_DRIFT` and no retry:

```text
ROUTE_DRIFT: focus: screen map drift in flows/screens/demo-menu.screen.json /edges/1 (screen "demo-menu"):
settingsTile + Down should not move focus, but focus moved to #aboutTile (press 3 of the route to #aboutTile).
Update the entry, re-learn the screen (e2e screens learn --update), or remove it.
```

What counts as drift: focus did not land on the edge's `to` node(s); a `null` edge moved focus; an exit edge left focus on
the same screen (or went to a different named screen than the map says); a composite that should wrap on a key let focus
leave; a list or keyboard held focus longer than its `inner` count allows. Before reporting, the navigator reads the tree once more, so a slow settle is not
called drift. An overlay that leaves the old map's nodes visible is not drift when the screen changed.

What to do: the message gives the file, the JSON pointer of the entry and the press that disagreed. Either the app
changed or the map was wrong. Fix the entry by hand, re-learn with `e2e screens learn --name <name> --update <file>`
(it prints a diff and writes only with `--force`), or delete the entry; delete the map, or set `config.screens: []`,
to run without it. Maps never change by themselves during a run.

### Routes across screens

With screen maps, a `focus:` step whose target is not on the current screen can walk the named exits of the maps to
reach it. The full walkthrough, with the safety rules for `Select`, is in
[Routes across screens](/e2e/screen-maps#routes-across-screens). In short:

- **`screen:` key.** `focus: { id: b4, screen: tabs-b }` names the map the target is on. It must be one of the flow's
  maps, or the flow fails before any device call: `focus step at line N names screen "x", which is not among this
  flow's screen maps`. The name is a lowercase slug.
- **Inference.** Without `screen:`, an `{ id: X }` target is looked up in the flow's maps: exactly one other map that
  names it is the target screen; several fail with `screen maps "p" and "q" both name it: add screen: <name> to the
  step` and 0 presses; none (or any other selector) does not cross, and the "not found on screen" error adds
  `add screen: <name> to reach it through the screen maps`.
- **Crossing.** Only when the target is not on the current tree, the current screen is recognised, and a route of exits
  leads to the target screen. An exit is an edge to `{ "screen": "<name>" }`; its key is an arrow key, or `Select`.
  Each exit is pressed once after a check that focus is on its `from` node; the next screen must match the named map
  or the step fails with `ROUTE_DRIFT` (never retried, no undo press).
- **Step detail.** `{id: "b4"} (6 presses across screens "tabs-a" -> "tabs-b": map 6)`. A step that stayed on one
  screen prints as before.

## Text entry

`text: "…"` types into the **focused** field by sending one `Lit_<char>` keypress per character —
directly, without navigating the on-screen keyboard grid. This works on the standard Roku `Keyboard`
(spaces and punctuation included). Focus the field first:

```yaml
- focus: { id: searchKeyboard }
- press: { key: Backspace, count: 40 }   # clear — a Keyboard persists text across relaunches
- text: "the wire"
- assertText: { id: searchQuery, equals: "the wire" }
```

## A complete example

```yaml
# flows/search.e2e.yaml
appId: dev
config: { timeout: 8 }
steps:
  - launch
  - focus: { id: searchTab }
  - press: Select
  - focus: { id: searchKeyboard }
  - text: "news"
  - assertVisible: { id: searchResults }
  - assertText: { id: firstResultTitle, contains: "News" }
  - screenshot: search-results.png
```
