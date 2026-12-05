# Flow reference

::: info At a glance
**What it is for:** the reference for `*.e2e.yaml` flow files.

**You will:**
- Look up any step and its options
- Check key names, `requires:` and `holdKey` rules
- Set up state flows, launch readiness and device logs
- Write selectors, focus moves and text entry

**First file to open:** `flows/<name>.e2e.yaml`
:::

## File shape

A flow is a small YAML file parsed into a step model the runner executes on the device.

```yaml
appId: dev              # channel to launch (default: dev). --app overrides it.
config: { timeout: 8 }  # optional overrides (timeout in seconds, noSystemDialog, redactState, ready*)
requires: { firmware: ">=12.5" }  # optional: skip the flow on a device that does not match
steps:
  - launch
  - assertVisible: { id: homeScreen }
```

A step is a **bare word** (`launch`, `back`, `home`) or a **single-key map** (`press: Select`). Values are scalars
or inline maps (`{ id: foo, count: 2 }`) that may nest. It is a deliberately small YAML subset. These raise a
line-referenced error: tabs, a mis-indented or orphaned line, a duplicate key in a block map, a line that is not
`key: value`, an unterminated string or inline map, an unknown step or step key, and a missing or empty `steps:`.
Not caught: an unknown top-level key (ignored) and a duplicate key inside an inline `{ … }` map (last value wins).

## Steps

All steps. Each family has its own section below.

| Step | Meaning |
|---|---|
| `launch` / `launch: { contentId, mediaType }` | Start the app, optionally deep-linking |
| `press: <Key>` / `press: { key, count }` | One or N keypresses |
| `holdKey: { key, ms }` | Hold a key `ms` milliseconds (map form only) |
| `requires: { … }` | Skip the rest of the flow unless the device matches |
| `pressUntil: { key, visible: <selector>, max }` | Repeat a key until a selector appears (scroll a row) |
| `focus: <selector>` | Arrow-key **path-find** focus onto a node |
| `text: "hello"` | Type into the focused field via `Lit_` keypresses |
| `assertVisible` / `assertGone: <selector>` | Poll until present / absent |
| `assertText: { …selector, equals \| contains }` | A node's text |
| `assertField: { …selector, field, equals \| contains }` | **Any** field `inspect` shows |
| `assertFocused: <selector>` | Node has focus |
| `assertState: { path, equals \| contains }` | Published app state ([App state](/e2e/app-state)); `layer: node\|m` with `node: { id }` reads that node through the hub |
| `assertPlaying` / `assertMedia: { state }` | ECP media-player state (reliable during video) |
| `wait: <ms>` / `wait: { ms }` | Fixed pause in **milliseconds** |
| `waitFor: { …selector, timeout }` | Explicit wait for a selector |
| `runFlow: { file, env? }` | Subflow inline (path relative to this flow); `env` replaces `${name}` |
| `assertLog: <text>` / `assertLog: { pattern, timeout }` | Poll the device log for `text` (or `"/regex/"`) |
| `expectNoLog: <text>` | Fail if any log line so far matches |
| `screenshot: <name>` | Save a PNG/JPG |
| `back` / `home` | `press: Back` / `press: Home` |
| `waitForAgent`, `setState`, `snapshot`, `restore`, `callFunc` | [State steps](#state-steps) |

### Polling and timeouts

Assertions **poll** until satisfied or the step timeout (`config.timeout`, `--timeout`, default 10s) elapses.

- `timeout` / `waitFor` are **seconds**; `wait` is **milliseconds**.
- Prefer `assertVisible` / `waitFor`. Use `wait` only for a fixed pause with nothing to poll (splash, animation,
  debounce).
- A flow stops at its first failing step.

## Key names

`press`, `pressUntil` and `holdKey` accept only these case-sensitive ECP names:

`Home`, `Rev`, `Fwd`, `Play`, `Select`, `Left`, `Right`, `Down`, `Up`, `Back`, `InstantReplay`, `Info`, `Backspace`,
`Search`, `Enter`, `FindRemote`, `VolumeDown`, `VolumeMute`, `VolumeUp`, `PowerOff`, `ChannelUp`, `ChannelDown`,
`InputTuner`, `InputHDMI1`..`InputHDMI4`, `InputAV1`, and `Lit_<char>` (one literal character).

::: warning Typos fail at parse time
`press: Rigth` fails in parsing, `e2e lint` and `e2e run` with `unknown key "Rigth"; valid keys: …`. If every flow in a
run fails this (or has a bad `requires:` / `holdKey`), the run stops before the first device request.
:::

## Step value checks

A bad value fails parsing, `e2e lint` and `e2e run` with a line-referenced error, before any device request.

- **Map keys:** `press`, `holdKey`, `wait`, `assertPlaying`, `assertLog`, `expectNoLog` and the selector steps accept
  only the keys their step-catalog entry lists. Others fail with `unknown key "<name>" (valid keys: …)`.
- **Counts** (`press` `count`, `pressUntil` `max`, `focus` `maxPresses`): whole numbers 1 to 1000. `0`, negatives,
  fractions and larger values are errors; omit the key for the default.
- **Timeouts** (`waitFor`, `assertPlaying`, `assertMedia`, `assertState`, `assertLog`, `expectNoLog`): whole seconds 1
  to 3600. `timeout: 1.5` is rejected (use `2`), as are `0` and negatives.
- **`wait`** is 0 to 3600000 ms; `holdKey` `ms` is 1 to 30000.
- **Text stays text:** `text`, selector fields, `equals`, `contains`, `field` and `pattern` are strings; a number or
  boolean becomes its text, a map, list or `null` is an error, and `007` is read as text, not a number.

## holdKey

`holdKey: { key, ms }` sends `keydown`, waits `ms` (1 to 30000), then `keyup`.

- Map form only: `holdKey: Right`, or no `key`, is a parse error (as is a non-boolean `config.noSystemDialog`).
- `keyup` is always attempted, even if `keydown` or the wait fails, and is retried like any queued request.
- Hold failed: that error, plus `(keyup also failed: …)` if needed. Only keyup failed:
  `keyup <Key> failed (HTTP <status>)`.

::: warning Interrupted holds
Ctrl-C or SIGTERM mid-hold can leave the key down (the lease handler re-raises the signal). A Studio abort still sends
the `keyup`, up to `ms` later.
:::

## requires

`requires:` skips instead of failing. At the top, it covers the flow; as a step, it skips the rest of the flow from
there (earlier steps keep their result).

| Key (at least one) | Meaning |
|---|---|
| `firmware: ">=12.5"` | Version compared per dotted number; `>=` (default when bare), `>`, `<=`, `<`, `=` |
| `videoMode: 1080p` | Device video mode (or `ui-resolution` when no `video-mode`), case-insensitive |
| `deviceClass: box` | `tv`, `box` or `stick` (from `is-tv`, `is-stick`) |

::: warning Always quote `firmware`
Unquoted `12.10` is a number and is rejected: YAML reads it as 12.1.
:::

- Values come from the `device-info` record read at start (no extra request). Unreported values count as unmet.
- A skip prints `○ <flow> skipped: <reason>`, counts as `N skipped` (apart from step counts) and keeps the exit code.
- Studio shows a `skipped` event and does not fail the run. `--junit <file>` writes `<skipped message="…">`
  ([Scaling & CI](/e2e/scaling#junit-output)).
- A `requires` inside a `runFlow` sub-flow skips the whole parent flow from that `runFlow` step on.

| Situation | Exit |
|---|---|
| Some flow ran and passed | 0 |
| Every flow skipped | exit 1: `no flow ran: N skipped by requires:` |
| `--fail-on-skip` and any skip | exit 1: `--fail-on-skip: N skipped by requires: <flow: reason; …>` |

## noSystemDialog

`config: { noSystemDialog: true }` refuses to act while a system dialog is in front.

- Before `press`, `holdKey`, `text`, `back`, `home`, `focus` and `pressUntil`, the step fails with
  `noSystemDialog: a system dialog is in front; refusing to <action>` (no key sent).
- A `launch` ending with a dialog in front fails with the same prefix.
- Detection: root subtype `SystemDialog` or `StdDlgSystem`, shared with launch readiness.

::: warning Not confirmed on hardware
These dialog shapes are not yet confirmed on a device.
:::

## Launching

### Launch parameters

Params are the flat keys of the `launch` map and apply on a **fresh launch only**:
`launch: { netdiag: "http://127.0.0.1:8787/status/503" }`.

- Never nest under `params:` (sent as `params=[object Object]`).
- Values must be string, number or boolean; others are rejected before any device call.
- Write values as they are, URLs with `://` included: brighttest percent-encodes keys and values when it launches, so never encode by hand (it would be encoded twice).
- Roku ignores params for a running channel, so the runner presses Home and waits 800 ms first.
- The legacy example reads `scene=`, `netdiag=`, `noinput=`, `stress=`, `stresskb=`, `stressfields=`, `stresstree=`
  (`examples/legacy-app/source/main.brs`).

::: warning Not proof of the param path
`examples/legacy-app/flows/network-legacy.e2e.yaml` passes the same `netdiag` URL that
`examples/legacy-app/source/Config.brs` uses by default, so its pass proves nothing about params.
:::

### Starting without a Home step
<!-- covers: A flow may start without a Home step -->

No `home` is required before `launch`.

- On lease acquire, before the first flow, the runner presses Home twice (best effort). Not between flows.
- Plain `launch` waits for readiness; a running channel keeps its screen and is not restarted.
- `launch` with params presses Home first (800 ms wait). For a known first screen, use `home` then `launch`.

### Launch readiness

On the dev channel, `launch` returns only when all hold:

1. Dev channel in front (`active-app`).
2. sgnodes answers within a short client timeout (slow or `FAILED` = not ready).
3. Two consecutive reads share a focus signature.
4. No osd facade or root system dialog on top.

- A Home reading is tolerated for a grace window, then fails the launch.
- A 404/5xx on launch right after a sideload is "maybe launched"; the checks decide.
- After 3 failed sgnodes reads, `/query/app-ui` is accepted ([Tree source fallback](/e2e/scaling#tree-source-fallback)).
- Override `READY_DEFAULTS` (`lib/e2e/ready.js`) under `config:`: `readyTimeout`, `readyInterval`,
  `readySgnodesTimeout`, `readyHomeGrace` (ms), `readyStableReads`, and `readyNode: <id>` (wait for that node).

::: warning Starting values
Defaults await device data; osd/dialog shapes are not confirmed on hardware.
:::

## Net-mock flows

Any flow with `config.net` or a `mockHttp`, `waitForRequest`, `assertRequest`, `recordHttp` or `clearHttp` step.

- Needs `instrument build --net` and the instrument hub (`e2e run` starts it).
- `BRIGHTTEST_HUB_TOKEN` must match at build and run time.
- Examples: `examples/greenfield-app/flows/network.e2e.yaml`, `examples/legacy-app/flows/network-legacy.e2e.yaml`.

## State steps

Any flow with `config.state` or a `waitForAgent`, `setState`, `snapshot`, `restore` or `callFunc` step.

- Needs `instrument build` (the state agent) and the hub, started inside the device lease. Same
  `BRIGHTTEST_HUB_TOKEN` at build and run.
- Needs an agent hello **since the flow started**: `launch` first. Earlier flows' hellos do not count.
- No hello at all fails right after `launch` with `STATE_NOT_INSTRUMENTED`.
- A relaunched agent only gets commands queued after its hello.

| Step | Meaning |
|---|---|
| `waitForAgent: { timeout: 10 }` | Wait (seconds) for this flow's hello; only `timeout` (bare form uses step timeout) |
| `setState: { layer: global, path: user.tier, value: premium }` | One write. `layer`: `global` (default), `scene`, `node` (+ `node: { id: heroTitle }`), `registry` (`path` = `<section>.<key>`) |
| `setState: { layer: global, ops: [ { path: a, value: 1 }, { path: b, value: 2 } ] }` | Batch: one command, one ack. Not for `registry` |
| `snapshot: fresh_home` | Store state layers under a name, scoped to this flow |
| `snapshot: { name: fresh_home, nodes: [ heroTitle, homePanel ] }` | Also store those nodes' fields (non-empty id list, repeats dropped) |
| `restore: fresh_home` | Write back (best effort). Rejects `nodes`. Unknown name: `STATE_SNAPSHOT_NOT_FOUND` before sending |
| `callFunc: { node: { id: homePanel }, fn: resetHome, args: [] }` | Call a node function with at most one argument (`args[0]`; use an object for several) |

::: warning `ops:` batches
All ops are checked first (path, type, no node reference crossing); one failure applies nothing and is named `ops[N]`
(0-based). A failure that appears only after an earlier op applied (writing `a.b` after setting `a` to a number)
leaves earlier ops applied, no rollback, and says how many.
:::

::: warning `callFunc` allow-list
`fn` must be in `instrument.state.callable` (case-insensitive, see [Callable names](/e2e/app-state#callable-names)),
or the flow fails before its first step. No name-prefix exemption.
:::

### Snapshots

Kept in hub memory only: at most 20 per run, 64 KB each, scoped to one flow (file path plus run label, so same-named
flows or parameter units never share), dropped at flow end, lost at run end. Nothing is written to disk (the earlier
plan used `.brighttest/state/`). A full store fails `snapshot` with a message.

### Acks, timeouts and error codes

Every state step takes `ack: applied | reflected` and `timeout:` (seconds, above 0; default `config.timeout`).

- Default ack: `config: { state: { ack: reflected } }`, else `applied`.
- The step waits its full timeout past the hub's shorter ack limits: a late ack still counts.
- Failures report the phase reached (`received`, `applied`, `reflected`, `none`) and a code: `STATE_ACK_TIMEOUT`,
  `STATE_CMD_FAILED`, `STATE_NOT_INSTRUMENTED`, `STATE_NO_HUB`, `STATE_SNAPSHOT_NOT_FOUND`, `STATE_TOO_LARGE`,
  `STATE_BAD_COMMAND`.

::: tip Checked before any device call
Unknown keys, wrong types and bad layers are parse errors. `dispatch` is not a flow step yet (the agent answers "not
supported" until a later release).
:::

## Device logs

Inside the lease the lane opens the BrightScript console on port 8085 (`ROKU_LOG_PORT` changes it), once per run.

- ANSI is stripped; partial lines flush after 250 ms; replayed history is discarded.
- `assertLog` polls. `expectNoLog` checks what is captured so far, without waiting.
- Lines are saved as `<flow>.log` (`seq<TAB>line`) beside the screenshots.
- A `Brightscript Debugger>` prompt is a crash: the step fails with the parsed backtrace and Home is pressed.
- Any failed step writes `<flow>-failure/`: `error.json`, `log-tail.txt` (last 50 lines), `tree.xml`, and the
  screenshot or `screenshot-error.json`.

::: warning One console client
The device allows one client. A telnet session or other tool holding it makes `assertLog` / `expectNoLog` fail with
that reason.
:::

## Selectors

Combine keys to narrow; all must hold.

```yaml
{ id: settingsTile }                 # built-in id, preferred (matched as name=)
{ subtype: Poster }                  # node type
{ text: "Play" }                     # exact visible text
{ textContains: "Continue" }         # substring
{ uri: "pkg:/images/hero.png" }      # image/poster uri
{ subtype: RowList, index: 0 }       # Nth match (0-based)
```

- Filters: `visible: true|false`, `focusable: true`, `focused: true`.
- `focused: true` picks the **deepest** focused node (the whole focus chain is flagged); other keys apply to it.
- Prefer `id`, then `text` / `subtype`.

::: warning `id`, not `testId`
`testId` is **invisible** to `sgnodes`, which dumps only built-in fields (`id` as `name=`). Without ids, use `text` /
`subtype` or inject ids at build time ([Authoring flows](/e2e/authoring)).
:::

::: tip `Group` shows up as `RenderableNode`
Seen on firmware 16.0.4, so `{ subtype: Group }` never matches; custom fields stay invisible (re-confirmed on 16.0.4).
`brighttest e2e lint <flow…>` warns (exit 0) on each `subtype: Group`.
:::

## Asserting arbitrary node fields

`assertField` checks **any** field [`e2e inspect --id <x>`](/e2e/authoring) lists under *fields* (`uri`, `opacity`,
`bounds`, `width`, `translation`, `visible`, `color`, …; id as `name`).

```yaml
- assertField: { id: hero, field: uri, equals: "pkg:/images/hero.png" }
- assertField: { id: progressBar, field: width, contains: "480" }
```

Values compare as **strings**: `equals` exact, `contains` substring (handy for `bounds="{820, 400, 280, 64}"`). It
polls like other assertions.

## Focus navigation

Roku has no tap. `focus: <selector>` loops: read the settled tree, plan a route over the nodes that can hold focus,
press one key, settle, re-read, re-plan when focus lands elsewhere, and fail with an error and screenshot after `maxPresses`.

- Nodes sharing an id are told apart by their path from the nearest uniquely named ancestor (`#rowB/Button[1]`), not by position.
- Positions are scene-space: each node's `bounds` (parent space) plus its ancestors' `translation`. Scale and rotation are not applied.
- Planning: from the settled tree it predicts which node each arrow key reaches, plans the route with the fewest long shots (predictions not in the key's beam), then the fewest presses, presses one key, re-reads, and re-plans from the real position when focus lands elsewhere. Every press is followed by a settled read.
- Dead ends: when every planned route is disproved it explores (an untried key pointing at the target, the way it came first among the rest), then walks back to the nearest earlier node with an untried key. A key is not explored twice on a node (retreats replay recorded moves); deterministic. Exploring presses keys pointing away from the target, which can trigger side effects (side nav, tab switch).
- Leaving the screen: if a press leaves the screen and the target is gone, it presses the opposite key once; if the screen does not return it fails with `pressing <key> on #<id> left the screen and <opposite> did not bring it back` (ending `left screen <name>; not returned` when that press was the last allowed).
- Budget: every press counts against `maxPresses`, explore and retreat included. When the route with the fewest long shots does not fit, it takes the cheapest route by presses (a list or keyboard of unknown depth counts as one press), and an up-front `needs <n> press(es) from #<id> but only <m> of maxPresses <k> are left` refusal exists only for routes made entirely of known moves, which applies once screen descriptions are fed to the navigator; today a tight budget ends with `gave up after <n> presses`. The `not converging` guard no longer exists: with `maxPresses` up to 1000 a device that never settles on the target can use the whole budget.
- Keyboards and lists/grids (single-column lists along Up/Down only) get up to 8 repeated presses per key before counting as an edge; a list longer than 8 items still blocks.
- `reached an edge` means no untried key is left on any reachable node, and lists `keys pressed`; `gave up` lists them too.
- When a focus step fails: the error names the target; `reached an edge` and `never received it` also give the focused node (`focused: Button#home`) and keys pressed, `gave up` gives keys pressed only (see the step screenshot for where focus stopped). Check the target is focusable and visible, lead with a nearer anchor or explicit `press` steps, or raise `maxPresses` for a long valid route.
- Step detail names the route: `{id: clear4} (10 presses on screen "panel": geometry 10)`; kinds of move are `observed`, `reverse`, `geometry`, `explore`.
- If the route needs keys geometry can't suggest, use explicit `press` steps.

```yaml
- focus: { id: settingsTile }              # navigate only (no Select)
- press: Select
- focus: { id: farTile, maxPresses: 40 }   # large grid
- focus: { id: b4, screen: tabs-b }        # target on another screen (needs screen maps)
```

::: tip Keyboards and start position
A focused keyboard (inner cursor invisible) gets up to 8 presses per axis before an edge is reported. Lead with
`focus:` on a known anchor: relaunching a running channel does not reset focus.
:::

## Learned routes in a run

Within one `e2e run`, each `focus:` press records the node focus was on, the key, and where focus landed (another
node, nowhere, or off the screen; lists and keyboards also record the inner-cursor presses). Later flows on the same
screen use that to skip presses already seen to do nothing or to go the wrong way.

- A fact only predicts a press: the navigator still presses one key and reads the settled tree before the next decision, then writes what it saw back. A wrong prediction costs one press and is re-planned.
- Confirmed: seen at least twice with the same result and never with a different one (two sightings in one flow count). A fact seen once by one other flow is a hint. Preference: confirmed, then hint, then geometry. A fact whose result changes becomes unstable for the rest of the run and is planned like geometry.
- Facts never leave the run: in memory only, nothing written to disk, the next run starts empty. A flow run alone gets hints only from its own earlier `focus:` steps.
- Shared only on the same device and the same app (`--app`, else the flow's `appId`, else `dev`).
- Per screen: a screen is the set of ids of its visible nodes, so adding or removing a container id makes another screen. The nested and flat panels of the focus fixture are different screens and share nothing.
- Step detail: `hint` for a press taken from a fact seen once by another flow, `observed` for a confirmed fact or one this flow saw, for example `{id: clear4} (11 presses on screen "panel": hint 11)`.

## Screen maps

A screen map (`*.screen.json`, schema `brighttest-screen/v1`) tells `focus:` which key moves focus where on one
screen. Optional: a flow with none behaves as above. Draft one with `e2e screens learn`, check it offline with
`e2e screens check`. Walkthrough: [screen maps guide](/e2e/screen-maps).

- Shape: `name` (slug equal to the file name without `.screen.json`), `match` (`present` refs that must be visible, at
  least one; optional `absent`; optional `focusWithin`), optional `nodes` (aliases for selectors), optional
  `composites` (`inner` presses per key before focus leaves a list or keyboard, `wrap` keys that never leave it) and
  `edges`: `{ from, key, to }` (`key` is an arrow key, or `Select` on an exit to a named screen only) where `to` is a node ref, a list of refs (any one), `null` (nothing moves) or
  `{ "screen": name|null }` (focus leaves the screen). An edge may add `when` (`present` / `absent`), `note`, `ref`, `observed`.

```json
{ "schema": "brighttest-screen/v1", "name": "demo-menu", "match": { "present": ["menuList"] },
  "edges": [ { "from": "homeTile", "key": "Down", "to": "settingsTile" },
             { "from": "settingsTile", "key": "Down", "to": null } ] }
```

### Choosing the maps a flow uses

- `e2e.screens` in `brighttest.json`: a folder or `.screen.json` file, or a list, relative to the project root. A folder gives its `*.screen.json` files (no subfolders), by file name. Unset: no maps, and `e2e screens check` with no path reads `flows/screens/`.
- `config.screens` in a flow: library names or paths ending `.screen.json` (relative to the flow file, inside the project root). `[]` turns maps off. Unset: every library map. A `runFlow:` subflow may carry its own list.
- Resolved before any device call. A bad reference stops only the flows involved (failed); when none is left no device is contacted and the run exits `2`. A bad `e2e.screens` stops the run with exit `2`.
- Errors: `e2e.screens must be a path or a list of paths (got ...)`, `e2e.screens[1] must be a non-empty path string (got ...)`, `cannot read: missing`, `no screen map named "x" in the library`, `screen map "x" exists but is invalid (see its findings)`, `... is outside the project root` / `resolves outside the project root (symlink)`, `name "x" is also used by <file>`, `name "x" is chosen twice (...)`. Map file errors carry the JSON pointer.

### Recognition while focusing

Each settled read tries the flow's maps in order: every `present` ref visible, no `absent` ref visible, `focusWithin` (if set) holds. First match wins (others show as `also matched: y` in failures). A `present` ref that names several visible nodes fails and asks for a `nodes` alias. Step detail names the map and counts its moves as `map`: `{id: clear4} (7 presses on screen "demo-menu": map 7)`.

### Map edges in the plan

Map edges rank above geometry and below what the run has observed. A `when` edge that holds beats an unconditional one. A `to` list accepts any node (landing on another re-plans). `null` means a key known to do nothing; `{ screen }` is a way out, and `focus:` can walk it to reach a target on another screen (see below). `composites` give the presses a list or keyboard takes. Every press is still verified by a settled read.

### Partial maps fall back to geometry

A (node, key) pair the map does not list gets a geometry edge. Routes are compared by out-of-beam guesses, then presses, then unknown edges, so a short geometry bet can beat a longer all-map route. On the flat panel fixture a partial map took 13 presses (`map 11, geometry 1, reverse 1`: `fieldC` + `Down` was guessed and swallowed); the complete map took 10. Remedies: list the blocked key as a `null` edge (`{ "from": "fieldC", "key": "Down", "to": null }`), list every blocked key, or set `"complete": true` when every exit is listed (geometry edges are dropped; with no listed route the step fails with `no route to <target> ... its map is complete and lists none`). Move kinds: `map`, `hint`, `observed`, `reverse` (the opposite press after leaving the screen, or the reverse of a move seen earlier), `geometry`, `explore`.

### When the device disagrees: ROUTE_DRIFT

A press that contradicts the recognised map fails the step at once (no retry):

```text
ROUTE_DRIFT: focus: screen map drift in flows/screens/demo-menu.screen.json /edges/1 (screen "demo-menu"):
settingsTile + Down should not move focus, but focus moved to #aboutTile (press 3 of the route to #aboutTile).
Update the entry, re-learn the screen (e2e screens learn --update), or remove it.
```

Drift is: focus not on the edge's `to`; a `null` edge that moved focus; an exit that left focus on the same screen (or reached another named screen); a wrapping composite that let focus leave; a list or keyboard that held focus past its `inner` count. The tree is read once more before drift is reported, and an overlay that keeps the old nodes visible is not drift when the screen changed. Fix: edit the entry, re-learn with `e2e screens learn --name <n> --update <file>` (diff; writes only with `--force`), delete it, or set `config.screens: []`. Maps never change during a run.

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

`text:` sends one `Lit_<char>` per character to the **focused** field, skipping the keyboard grid. Works on the
standard `Keyboard`, spaces and punctuation included.

```yaml
- focus: { id: searchKeyboard }
- press: { key: Backspace, count: 40 }   # clear: a Keyboard keeps text across relaunches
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

## Adding a step (maintainers)
<!-- covers: Adding a step -->

Steps are listed in `lib/e2e/step-catalog.js` (group, detail, snippet, map keys, example); the parser rejects others.
`test/e2e-step-catalog.test.js` fails if the parser or runner handles an unlisted step, or a catalog step is missing
here or in the flow-reference skill.

## Related

- [End-to-end overview](/e2e/): requirements, quick start, Studio
- [App state](/e2e/app-state): `assertState`, layers, `setState` paths
- [Scaling & CI](/e2e/scaling): JUnit, tree fallback, many devices

**Full guide:** [Flow reference](full:/e2e/flows) — the original wording.
