# Studio

`brighttest studio` opens a local web app that mirrors a running Roku: a live screenshot with a node overlay, the
SceneGraph tree, a remote, a flow editor, run traces, recording, profiling and an app **State inspector**. This page is
the entry point; the lane-specific details live in [E2E](/e2e/), [App state](/e2e/app-state) and
[Sharing a device (lease)](/guide/device-lease#studio).

::: warning What the screenshots are
The screenshots on this page were captured by `scripts/docs-screenshots.js` against the in-repo **fake Roku**
(`test/fixtures/fake-roku`) and a **scripted stand-in for an instrumented app** that acks edits. No real Roku was
involved: the picture in the monitor is a generic placeholder gradient frame that the capture script substitutes for the device screenshot, and the model and firmware text in the
header comes from the fake. They show the layout and the messages, not device behaviour.
:::

![Studio Inspect page connected to a device, with a flow open in the editor and the node and remote panels](/images/studio/overview.png)
*Inspect page (monitor picture is a placeholder frame): flow editor, live monitor, the remote and the inspector panels (Node, Tree, Selector, State, Actions, Network), each in its own tile. The header
shows the model and the lease badge.*

## Start and stop

```sh
npm run studio:build          # once, when working from a source checkout (the UI bundle is not committed)
export ROKU_PASSWORD=<dev-password>
brighttest studio --host <roku-ip> --open
```

Stop it with Ctrl-C. Started through `npx brighttest studio`, Studio also stops within a few seconds if the npm process that started it is killed (for example by a timeout wrapper), so it does not keep the port or the lease. The server listens on `127.0.0.1` only. Studio prints one line about its instrument hub at startup:
`hub: on (port 8790, passthrough to 2 hosts)`, or `hub: off (<why>)` where the reason is `BRIGHTTEST_HUB_TOKEN not set`, a
malformed token (it must be 32 lowercase hex characters), no device, or a device pool. It warns when the passthrough
allow-list (`instrument.net.upstreamHosts`) is empty and `unmatched` is not `fail`. When a flow runs from Studio's Run, the hub's
net config is `instrument.net` merged with the flow's `config.net` (the flow wins per key), the same as `e2e run`. Flags (from `brighttest studio --help`):

| Flag | Meaning |
| --- | --- |
| `--host <ip>` | Roku IP (or `ROKU_HOST`). Without one, Studio uses the only cached device; with several cached devices or none it starts with no device (it never guesses) and you pick one on the Devices page. `--host` with no value (or followed by another flag) opens a numbered picker of cached devices plus Rokus found on the network (about 3 seconds), with a last entry to start without a device. Without a terminal it starts without a device and says so; Ctrl-C exits 130. Not allowed with `--simulator`. |
| `--password <pw>` | Discouraged: the password shows in the process list. Set `ROKU_PASSWORD` (or use `.env` or the device cache) instead. Studio refuses to start for a host with no known password. |
| `--port <n>` | Local port, default 8700. Without `--port`, a busy 8700 falls back to the first free port of 8701-8709 and prints it; an explicit busy port fails. |
| `--app <id>` | Channel to launch and drive (default `dev`). |
| `--flows-dir <dir>` | Where flows (`*.e2e.yaml`) are read and written (default `./flows`). |
| `-o`, `--open` | Open the browser. |

If the UI bundle is missing the command prints an error and exits with code 2.

## Security model

Studio is for the local machine only. It answers only requests whose `Host` is `localhost`, `127.0.0.1` or `[::1]`,
refuses cross-site browser requests and any `Origin` that is not loopback (HTTP 403), and accepts non-GET requests only
with `Content-Type: application/json` (HTTP 415 otherwise; `POST /api/perf/bsprof` also takes
`application/octet-stream`). Reaching it through a LAN name or a reverse proxy is refused. Scripts calling the API must
send those headers. (`lib/studio/server.js`, the request guard near `LOOPBACK_HOSTS`.)

## The device lease

Studio is a normal client of the [device lease](/guide/device-lease#studio): it takes the lease on the first request from
an open tile or on a user action, releases it after `studioIdle` without user actions (or `studioYield` when someone is
queued), and never preempts. While another session holds the device, device routes answer `423` with the lease status.
The header badge shows who holds the device.

In short: the lease is held only while Studio is used. With a waiter queued it yields after 60 seconds idle; otherwise it
releases after 5 minutes idle. A `423` means another agent holds the device, and **Take the device back** (**Take the device** if Studio never held it) is the explicit override.

**Scripted clients.** A device route that answers `423` does not queue anything. To wait for the device in one call
instead of a poll loop, send `POST /api/lease` with `{ "action": "acquire", "wait": "2m" }`. The request is held until
Studio holds the device (`200` with the lease status) or the wait ends (`423` with the holder in `lease`, and Studio
leaves the queue). `wait` takes `90s`, `10m`, `1h` or milliseconds, and may not exceed `deviceLease.wait` (default
`30m`); an invalid or longer value answers `400` with `code: "BAD_WAIT"`. If the client disconnects, the queued
take-over is dropped. Without `wait` the call behaves as before: it queues Studio and answers at once. Studio never
preempts the holder.

```sh
curl -s -X POST http://127.0.0.1:8700/api/lease -H 'Content-Type: application/json' \
  -d '{"action":"acquire","wait":"2m"}'   # 200: Studio holds it, 423: still held, retry the route after 200
```

Studio marks its lease record as interactive (with its yield and idle timings, the time of your last action and whether a run is in flight). A waiting command sees `interactive: yields to waiters 60s after its last action; last action 12s ago` in its wait line and in `device status`, so it can tell a Studio session from a stuck process. `brighttest studio --as <agent>` sets the holder label (`BRIGHTTEST_AGENT` also works).
From a source checkout, build the web bundle with `npm run studio:build`.

![Header badge and banner saying the device is in use by another session, with Take the device back](/images/studio/device-held.png)
*Another session holds the device (monitor picture is a placeholder frame). A full-width warning banner names the holder and how long it has had the device, and offers one button, **Take the device back**. The same button sits in the header and inside the State, Action log and Node state notices. Clicking it queues Studio ("Waiting, you are #2", with a spinner) and never interrupts the holder; the banner clears once Studio has the device. The State tile switches to its read-only held view with the notice "Device is held by another session". An edit sent after the
hand-over is refused with HTTP 423 and nothing is written (the inspector sets "Device is held elsewhere; edit not sent."
but the held view then replaces the panel, so that line may not stay on screen). The header badge can lag: it updates on
the next poll, so it may still read "Studio holding" or already read "Studio released" while the banner shows the other holder. The read-only held view masks `name` and `token` like the live view.*

### The lease board on the Devices page

The Devices page has a **Lease** section: one card per device with its state, who holds it and for how long, the line of
waiting sessions, whether the device answers, a table of recent runs, a bar strip of hold times (wait part in amber) and
the last 24 hours in numbers. It is the same board as [`brighttest device watch`](/guide/device-lease). It reads
`GET /api/lease/board`, which needs no lease, takes none and never waits on the device: the reachability check runs in the
background, at most one small request per device every 30 seconds. The page refreshes every 3 seconds only while the Devices page
is open. Studio's own hold shows like any other holder, with the purpose `studio :<port>` and the agent from `BRIGHTTEST_AGENT`, or `<user>@pid<N>` when that is not set.

## Read Studio's state and traffic from the CLI

While Studio holds the device, a plain `state get` or `net capture` exits `75`. Two read-only commands go through Studio instead:

```bash
npx brighttest state get --studio --host <ip> --layer scene
npx brighttest net list --studio --host <ip> --status 500
```

The CLI takes no lease and starts nothing. It finds the Studio from the device's lease record (the holder purpose is `studio :<port>`), checks `GET /api/lease` shows that Studio holding the same device, then sends GET requests to
`/api/state?fresh=1` or `/api/net/requests?lite=1` on `127.0.0.1`. It never sends `Origin`, `Sec-Fetch-Site`, a cookie or `raw=1`, so Studio treats it as a local client and
masks values; the CLI masks them again with the project's own config. `--studio-url http://127.0.0.1:<port>` names the Studio directly. Exit `69` means no Studio holds the device (it is free, or Studio yielded it); exit `75` means something other than a
Studio holds it. Reads do not keep an idle Studio awake. See the [CLI reference](/guide/cli-reference#brighttest-state-get).

## State inspector

The **State** tile on the Inspect page reads the instrumented app's `__bt_agent` node over ECP (one small request, not a
tree walk) and shows its layers: `global`, `scene` and `registry`, each marked **truncated** if the agent had to cut
it. The values shown are redacted by default: the agent masks secret-looking keys as `<redacted:key>`, and Studio adds
the built-in key names plus `instrument.state.redact.paths` from `brighttest.json`. **show raw** reveals only what
Studio masks on top of the agent's own masking, behind a banner, and makes exports unredacted.
Studio masks published app state everywhere it shows it read-only, including the State view when the hub is held or absent, the node list and run traces, using the built-in sensitive key names plus `instrument.state.redact.paths`. Only the State panel's **show raw** toggle (`?raw=1`) reveals raw values. Unmaskable text is shown as `<redacted:text>` (a run step that cannot be masked is shown without its nodes or app state). The failure message of an `assertState` step can still contain the asserted value. Without an
instrumented build the tile says no layers were published; see [Instrumented builds](/guide/instrument).

![State tile showing the global and scene layers, with a masked name and token](/images/studio/state-inspector.png)
*State tile, read from the scripted stand-in app (monitor picture is a placeholder frame). `name` and `token` are masked.*

### Editing

Editing needs the instrument hub: Studio starts it itself while it holds the lease, when started with a device host or after you connect one on the
Devices page, and the build must have connected to it (an `agent.hello`). Click a value in `global`, `scene` or `registry` to edit it.
The value keeps its type (a string stays a string). The edit is validated like a `setState` flow step and sent to the app
as a command; an ack chip then walks **received**, **applied**, **reflected**, or shows the error. **+ setState step**
adds the edit to the open flow, and **+** on a leaf adds an `assertState`. Registry values are edited as a whole
`<section>.<key>` value; a `<redacted:...>` marker is never written (HTTP 400 `REDACTED_VALUE`). The hub logs each
command as `cmd.sent` and the app's replies as `cmd.ack`.

![State tile after editing theme to light, with a reflected chip and a setState step button](/images/studio/state-edit.png)
*An edit of `theme` acked through to **reflected** (monitor picture is a placeholder frame); a snapshot was saved with **save**.*

Snapshots (save, restore, delete, diff, export, import) are capped at 64 KB each, 20 kept. The history list shows each
edit and restore with its ack phase. The action log, time travel and "save as spec fixture" routes are described in
[Instrumented builds](/guide/instrument) and [State fixtures](/writing-tests/state-fixtures).

Over HTTP, on a device, `GET /api/state` may answer from a tree Studio read up to one second earlier, so the State panel and
the Tree mirror can share one full tree read instead of paying for two. A tree read is dropped, and the next call reads
again, when a Studio write (key press, launch, State command, restore, fixture), an instrument hub event (including an app
acknowledgement), the start or end of a run or build install, or a lease acquire happened after that read began. While a
run or install is in flight no tree is reused. Large trees (over 3000 nodes) are never stored from the Tree mirror, so
only the State lane's own reads can be reused for them. A plain call can still join a State read that was already in
flight when a write landed; add `?fresh=1` to exclude that, because it always starts a read after the request arrives.
For 1.5 seconds after any Studio write (the same ones, plus connect and a lease acquire) every call reads the tree and
nothing is stored for reuse, because the app may not have redrawn yet; each new write restarts that window. The answer carries `treeAgeMs`, the age in milliseconds of the tree behind `layers` (`null` on the simulator or when the
read failed). Changes the app makes by itself can show up to one second late.

### Node State view

The **Node** tile has a **Fields** / **State** switch (Fields, the ECP strings, is the default; the choice is kept for the
session). **State** reads the selected node through the app's agent over the hub (`GET /api/state/node`, no ECP request):
the node's own fields (**fields**) or its component's `m` (**m**), as the same value tree the State tile shows, with a
**refresh** button and the age of the last read. It refreshes every 2 s while it is visible, Live is on and nothing is
being edited. Open it by clicking a node on the monitor and choosing **State**, by the **state** button on a Tree row,
or by **Inspect state** in the right-click menu (the last two switch to the Node tile in State view).

- **Edit** a leaf like in the State tile: the value keeps its type, the edit is sent with `layer: node` or `m` and the
  node id, and an ack chip walks received, applied or shows the refusal (`FIELD_NOT_FOUND`, `TYPE_MISMATCH`,
  `PATH_UNDER_NODE`, `M_NOT_AVAILABLE`, `M_PATH_FORBIDDEN`, `NODE_NOT_FOUND`, `REDACTED_VALUE`, `STATE_TOO_LARGE`) with a
  short hint. The edited path is read again afterwards. **+ setState step** adds the edit to the open flow. `PATH_UNDER_NODE`
  offers **go to node**.
- A value that is a node reference (`{ "$node": id }`) is a link that selects that node in the tree; it is not editable.
  Truncation and type markers are read only, and a `$truncated:depth` row has **load** to read that sub-path.
- Masked values (`<redacted:key>`) are read only; **show raw** reveals only Studio's extra masking.
- When the whole read is over 64 KB the view says so: node fields list the field names from the tree and read each when
  you pick it, and `m` offers a path box (`node-state-path`).
- A selected node with no id cannot be read (the agent finds nodes by id): the view says to give it one or pick an
  ancestor. If several tree nodes share the id, a warning says the agent reads the first one it finds.
- Without a hub (no `BRIGHTTEST_HUB_TOKEN`, pool mode), with the device held by another session, or before the app has
  said hello, the view shows that reason and edits are off; the Fields view keeps working.
- On the simulator target there is no tree, so type the node id into the box (`node-state-id`); reads and edits go
  through the hub as usual.
- **+** next to a node field adds `assertField` using the tree's string value, only for fields in the node's ECP
  attributes. `m` has no assertion button yet.

### Actions tile

The **Actions** tile lists the app's `state.action` log (seq, type, hash before and after) and refreshes every 2 s. **Travel** on a
row restores the state recorded at that entry. The 202 reply carries a note that is shown as-is: it restores the recorded state
only, and the effects of later actions (network, registry, tasks) are not undone. An entry with no recorded snapshot answers
409 `NO_SNAPSHOT`. Recording a snapshot is route-only: Studio has no record control. The tile shows a message, and no rows, when
there is no hub, the device is held elsewhere, or the routes are unreachable.

### Refusals you may see

| Message or code | Meaning |
| --- | --- |
| `Device is held elsewhere; edit not sent.` (HTTP 423) | Another session holds the device; nothing was written. |
| 503 `NO_HUB` | No instrument hub (no device connected yet, a device pool, or no valid `BRIGHTTEST_HUB_TOKEN`); the panel falls back to read only. |
| 409 `STATE_NOT_INSTRUMENTED` | No `agent.hello` yet: the build is not instrumented or has not reached the hub. |
| 400 `REDACTED_VALUE` | The value is a mask marker, not a real value. |
| 413 `STATE_TOO_LARGE`, 409 `STORE_FULL` | Request body over 256 KB or state payload over 64 KB, or 20 snapshots already stored. |
| 502/`ACK_TIMEOUT` | The app did not ack in time (12 s wait on the synchronous routes). |

## Profile page

The **Profile** page has a live session (CPU, memory, texture memory and page-fault charts with markers, JSON and CSV
export), a texture inventory, the SceneGraph console buttons (`sgperf`, textures, FPS display), a Perfetto system trace
and `.bsprof` import or pull. See [Troubleshooting](/guide/troubleshooting#console-command-answers-command-not-recognized-or-returns-nothing)
for console replies and [the lease page](/guide/device-lease#perfetto-tracing-cannot-be-switched-off) for why Perfetto
tracing cannot be switched off from Studio.

Agents can read the same data without Studio's UI through the [`perf_summary` and `perf_trace_summary` MCP tools](/guide/mcp#profiling-read-only) (read-only).

![Profile page with the live profiling, console, Perfetto and bsprof panels](/images/studio/profile.png)
*Profile page against the fake Roku: the panels are shown empty because the fake serves no profiling data.*

## Inspect layout (tiles)

The Inspect page is a grid of **tiles**: Program monitor, Flow, Remote and one tile for each inspector panel (Node, Tree,
Selector, State, Actions, Network). There are no tabs; every panel is on screen at once if you want it.

- **Move:** drag a tile by its title. A ghost follows the pointer and a dashed placeholder shows the target cell; the tiles
  below make room. Tiles snap to a 12-column grid with 32 px rows.
- **Resize:** drag the grip at the bottom right. A tile never goes below its minimum size (the monitor is 3 columns by 5
  rows, the remote 2 by 7, the others 3 by 6).
- **Minimize** (the `–` button) keeps the tile's place and shows only its header. The panel inside is unmounted, so its polling
  or stream stops. The Flow tile is the exception: the editor stays mounted while minimized or hidden, so undo history and
  the cursor survive.
- **Hide** (tile menu `⋯`, or uncheck it in **Tiles** in the header) removes the tile from the grid. The **Tiles** menu lists
  every tile with a checkbox, a **Restore** link for minimized ones, the presets **Default** and **Monitor and info**
  (monitor large, Node and State beside it, everything else hidden), and **Reset layout**. Presets and Reset ask for a
  confirmation because there is no undo. The tile menu also moves a tile one cell and makes it wider, narrower, taller or
  shorter, for use without dragging.
- **Pop out and dock** the six inspector panels: the **Tiles** menu has a **Panels** list with **Dock** (the tile leaves the
  grid) and **Pop out** (the tile comes back) for each panel. Pop out puts the panel back in its previous slot when that slot
  is free, otherwise in the next free slot. Right-click a node and choose **Pop out Node panel** to bring the Node tile up.
  Node next to State is two popped-out tiles side by side. Docked panels list most recently docked first.
- **Remembered per browser** in `localStorage` key `bt.studio.layout.inspect` (`{"v":2,"reg":2,"tiles":[...],"panels":{"order":[...]}}`; a stored v1 layout loads unchanged and is saved as v2), saved after
  each completed change, never during a drag. Nothing is stored on the server or in config. Clearing the key, or an
  unreadable value, gives the default layout.
- **Feed:** the monitor keeps 16:9 at any tile size (the largest 16:9 box that fits, letterboxed), and the node outlines
  are drawn on that same box, so they stay aligned after a resize.
- **Polling follows what is open:** while the monitor tile is minimized or hidden, Studio stops requesting screenshots
  (`/api/screenshot`) and stops the overlay's tree reads; Node, Tree and Selector tiles still read the tree once a second
  while they are open. Restoring the monitor takes a screenshot at once.
- **Narrow windows:** under 960 px of grid width the tiles stack in one column in reading order; drag and resize are off,
  minimize, hide and the Tiles menu still work, and the saved layout is not changed.
- **Keyboard:** Tab to a tile's title (its drag handle). The arrow keys move the tile one cell, Shift with an arrow key makes
  it wider, narrower, taller or shorter, and the tile never leaves the grid or goes below its minimum size. Each step is
  announced, for example "Program monitor tile, column 6, row 1, 6 by 11", and a step that cannot go further says so. The tile
  keeps focus after a move, **Escape** returns focus to the grid, and Tab follows the visual order. The tile menu has the same
  moves as **Move left**, **Move right**, **Move up** and **Move down**. In the single-column narrow view keyboard moves are off,
  and a line at the top of the grid says why. Nothing animates on keyboard moves.
- While a run is active and the Flow tile is not open, a **Running · Stop** chip (`header-run-stop`) shows in the header.
  `Cmd+.` or `Ctrl+.` still stops a run from anywhere.

### Record page layout

The Record page uses the same tile grid with three tiles: Program monitor, Remote and Recording. Moving, resizing, the
keyboard rules, the live-region announcements and the single column on a narrow window work as on Inspect. The arrangement
is saved apart from Inspect, in `localStorage` key `bt.studio.layout.record` (same document format, registry version 1), so
changing one page never moves tiles on the other. The strip above the grid has a checkbox per tile (to bring a hidden tile
back) and **Reset layout**. The Record tile test ids are `tile-rec-monitor`, `tile-rec-remote` and `tile-rec-steps`.

## Overlay switch

The **overlay** checkbox in the header (Inspect and Record pages) turns the node outlines on the picture on or off. It
is on by default and Studio remembers the choice in the browser (`localStorage`, per origin); nothing is stored on the
server or in config.

- **Off:** nothing is drawn over the picture (no outlines, hover or run highlight), clicking the picture selects
  nothing, and **all nodes** and **offscreen** are disabled. The selected node stays selected, so the Node tile and the
  context-menu steps still work from the Tree tile. The monitor header shows "overlay off".
- **Tree reads:** with the overlay off, Studio reads the SceneGraph tree only while the Node, Tree or Selector tile is open
  on the Inspect page, or the State tile shows the read-only app state; then once a second instead of every 300 ms.
  Otherwise it reads nothing, which frees the device for screenshots and key presses.
- Turning the overlay on reads the tree at once.

## Capture-card feed (live video)

A screenshot refreshes about twice a second at best. If the Roku's HDMI output goes into a USB capture card on the
machine running the browser, Studio can show that video instead: pick the card in **Screen source** (Inspect and
Record pages, header, device targets only). Everything happens in the browser (`getUserMedia`); Studio's server, config
and CLI are unchanged, and nothing is stored in the project.

- **First use:** click **Allow camera access** so the browser shows the device names, then pick the card. Browsers only
  allow this on `http://localhost` or `https`. A denied permission, a missing card or a card another app holds shows a
  message and Studio stays on device screenshots.
- **The card is busy while the feed is live.** On macOS the browser holds the capture card; ffmpeg (and similar tools)
  on the same machine fail with `Could not lock device for configuration`. Pick **Device screenshots** to free it.
- **Screenshots are off while a feed is live.** The tree is still read (every 300 ms) so the overlay and the remote
  work, and the device is not held up by screenshots. Switching back to **Device screenshots**, or unplugging the card,
  restores the on-demand screenshots (refresh button and shot age) at once.
- **Overlay age and settling:** the picture is live but the boxes come from the tree reads, so the monitor shows
  "boxes 0.3 s old". After a remote press the boxes are dimmed and a "settling" label shows until two tree reads agree
  on the focused node (at most 3 s).
- **Calibration:** the first 2 s show "waiting for signal" (cards often show a splash first). Then Studio fits a 16:9
  picture area into the frame (the whole frame for 16:9, a centered 16:9 area for 4:3 or ultrawide). **Calibrate**
  opens nudge arrows (10 scene pixels), zoom (1 %), **Reset to auto**, and an alignment aid: a dashed frame of the whole
  scene and the focused node's outline. The result is saved per capture device in the browser (`localStorage`, key
  `bt.studio.feed.<deviceId>`, per origin) and used again next time.
- **Reopening:** on load Studio reopens the last feed only when the camera permission is already granted and the
  device is present; it never prompts by itself.
- **Limits:** protected (HDCP) video playback may show black or an error screen on a capture card; Studio does not work
  around it. The picture is not recorded or sent anywhere. Agents (MCP) do not see the feed.

### Capture device listing and `studio.feed`

Studio can list the capture devices on its own machine, as the first step toward a server-side capture feed.

- **Route:** `GET /api/feed/devices` returns `{ "devices": [{ "label": "<name>" }] }`, plus a `note` when the list is
  empty for a reason (for example `ffmpeg not found on PATH`). It is behind the same loopback guard as every Studio
  route, takes no device lease and never contacts the Roku. The answer is cached for 10 s.
- **How devices are found:** macOS asks ffmpeg for its AVFoundation devices, Windows for its DirectShow devices, and
  Linux reads `/sys/class/video4linux` (no ffmpeg needed). ffmpeg is optional: when it is not on `PATH` the list is
  empty with a note.
- **Config:** `brighttest.json` may carry `studio.feed` with `device` (a device name, or `index:<n>`), `fps` (1-30,
  default 15), `width` (320-1920, default 1280) and `quality` (2-15, ffmpeg `-q:v`, default 5). A device name is 1-128
  characters with no quotes, colon, control characters or URL. An invalid block is reported as a warning and ignored; it
  never stops a run. Nothing changes when the key is absent. The device name is the one the listing shows (any letter
  case; the machine tags ffmpeg appends, such as `[uid:...]` and `[serial:...]`, are not part of the name, and an old
  config value that still carries them keeps working). There is no fallback to another device, with one exception: a device chosen by name that has vanished (a replug can change
  its uid) is found again by its name when exactly one listed device has it, so if that card is unplugged and a different
  card with the identical name is plugged in, Studio opens the new one; two devices with the same name are refused
  (`FEED_DEVICE_AMBIGUOUS`). Use `index:<n>` to tell identical names apart.

- **Flags:** `brighttest studio --feed-list` prints the device names and exits; `brighttest studio --feed <device>`
  sets `studio.feed.device` for that run (see the [CLI reference](/guide/cli-reference#brighttest-studio)).

### Server capture (ffmpeg)

Studio can run one ffmpeg process on its own machine that reads a capture device and serves the frames over its
loopback server. Use it when the browser is on another machine than the card (for example over `ssh -L`), or when a tool
wants a current frame of the real screen. It needs ffmpeg on `PATH` and a device (`studio.feed.device`, `--feed`, or
one picked by `POST /api/feed/select`). It takes no device lease and never contacts the Roku.

| Route | Answer |
| --- | --- |
| `GET /api/feed/status` | `{ state, code?, device, viewers, since, enabled }`; `state` is `off`, `starting`, `live`, `stalled`, `no-signal` or `failed`; `device` is always the clean name, never a uid or serial. |
| `GET /api/feed.mjpg` | An MJPEG stream (`multipart/x-mixed-replace`, usable as an `<img src>`). Up to 4 viewers, then `429` with `FEED_BUSY`. |
| `GET /api/feed/latest.jpg` | The latest frame as a JPEG (`X-Frame-Age-Ms` header); starts the capture and waits up to 5 s for it. |
| `POST /api/feed/select` | `{ "device": "<label from /api/feed/devices>" }` for this session only; `400` or `404` with a code if invalid or absent. |
| `POST /api/feed/restart` | Clears a `failed` state and starts again if someone is waiting. |

- **In Studio:** when ffmpeg is found and a device is listed, the Screen source selector gains a "Server:" entry
  (session only, never written to the config). Picking it shows the stream in the monitor, turns screenshots off while it
  is live (the overlay keeps reading the tree) and saves the calibration per server device in the browser. A chip next to
  the selector says off, starting, live, no-signal or failed, and a failure is explained in words (for example "the capture
  card is in use by another app" or "server capture needs ffmpeg") with a Retry button. On failure or no signal the
  monitor goes back to device screenshots. Without ffmpeg the entry is hidden and the panel says so.
- **The device you pick is the device that opens.** macOS can list the same card at index 0 while it is idle and at
  index 1 while Studio holds it, so Studio never opens by a bare index. A selection is pinned to the device's uid (or its
  exact name when there is no uid) and looked up again in a fresh listing immediately before every start. If it is no
  longer listed the capture stays off with a message instead of opening another camera. An explicit `index:<n>` records
  what was at `<n>` and follows that device if it moves; it is refused when that device is gone. The log lines
  `feed opening` and `feed live` name the device and the index.
- **Stalled:** when frames stop for 3 s while live (for example another app opened the card), `state` is `stalled` with `FEED_STALLED` and a message that another app may be using it; the chip shows starting. Frames coming back make it `live` again; after 10 s without frames Studio restarts the capture. `POST /api/feed/select` lists the devices (about a second), and every start lists again on its own after the previous capture has ended.
- **Lifecycle:** nothing runs until a viewer or a `latest.jpg` request arrives. The first frames take a few seconds
  (about 2 to 4 s measured on a laptop camera). The process stops 15 s after the last
  one leaves (a `latest.jpg` request counts for 15 s) and whenever Studio closes. The first 1.5 s of frames (the card's
  splash) are dropped.
- **Errors:** every failure answers with a code and no host, path or process detail: `FEED_NO_FFMPEG`,
  `FEED_NOT_CONFIGURED`, `FEED_SPEC_INVALID`, `FEED_DEVICE_NOT_FOUND`, `FEED_DEVICE_AMBIGUOUS` (two devices have the same name; pick one by index), `FEED_DEVICE_BUSY`, `FEED_PERMISSION` (on macOS
  allow camera access for the app that started Studio), `FEED_MODE_UNSUPPORTED`, `FEED_NO_SIGNAL` (no frame in 15 s; the
  next request retries), `FEED_STALLED`, `FEED_EXITED`. Retryable failures restart up to 3 times in 60 s, then the
  state stays `failed` until `POST /api/feed/restart`.
- **A device that will not release:** a new capture is never started until the previous one has exited, and then only
  after a short settle delay (0.75 s). A viewer that arrives while the previous capture is stopping waits for it and gets
  one new capture. A generic failed open (the capture exits without a recognised reason) retries after 0.5 s, then 1 s. After 3 of
  them within 60 s the state is `failed` with `FEED_DEVICE_STUCK` and the message "replug the capture card" (`status`
  carries a `message` for it); `POST /api/feed/restart` (the Retry button) clears it. `FEED_NO_SIGNAL` (no frame in 15 s) is never counted
  as that: it is not a device that refuses to release, the next request tries again, and a client that keeps polling
  `latest.jpg` while the Roku sleeps gets `FEED_NO_SIGNAL` each time and is never locked out. The failure count also
  starts over after an idle stop. `FEED_DEVICE_BUSY`, `FEED_DEVICE_NOT_FOUND` and `FEED_PERMISSION` keep their own code and message
  and never become `FEED_DEVICE_STUCK`.
- **No orphans:** ffmpeg runs under a small guard process that stops it when Studio exits for any reason, including a
  kill. A leftover from a Studio and guard that were both killed is stopped at the next Studio start on macOS and Linux (only a process
  named exactly `ffmpeg` that started before its record was written is touched).
- **Safety:** the process gets only `PATH`, `HOME`, `TMPDIR`, `SystemRoot`, `PATHEXT` and `LANG` (no passwords or
  tokens), only a local device (no network inputs), and every buffer and restart count has a cap. The stream can show
  account details when the device shows a Settings screen. Protected (HDCP) playback may show black.

## Builds page

The Builds page lists the [build store](/guide/builds): drop zips to add them, edit label, tags and notes, pin, download, delete, or install a build on the connected device (after a confirmation, under the device lease; Studio compares the build's hub token with its own and warns on a mismatch). It is not available for installs in simulator mode. A direct link opens it: `http://localhost:<port>/#/builds`. Every page id works the same way (`#/inspect`, `#/runs`, `#/record`, `#/devices`, `#/profile`, `#/settings`), and the address bar follows the nav.

## Builds API

Studio serves the build history store (`brighttest builds`) over `/api/builds`; the Builds page uses it. Every route goes through the same loopback and origin guard as the rest of Studio; `POST /api/builds` is the only route that takes a raw body (`application/zip` or `application/octet-stream`).

| Route | Answers |
| --- | --- |
| `GET /api/builds`, `GET /api/builds/:id` | the store summary and records; 404 `BUILD_NOT_FOUND` |
| `POST /api/builds` (raw zip, `X-Build-Filename`, optional `?label=`) | 201 created, 200 deduplicated; 413 `BUILD_TOO_LARGE`, 422 `BUILD_INVALID_ZIP` / `BUILD_UNSAFE_ZIP` / `BUILD_NO_MANIFEST`, 503 `STORE_LOCKED`, 507 `STORE_WRITE_FAILED` |
| `PATCH /api/builds/:id` (`label`, `notes`, `tags`, `pinned`) | the record; 400 `BAD_FIELD` |
| `DELETE /api/builds/:id` (`{ "force": true }` for a pinned build) | 200; 409 `BUILD_PINNED` / `BUILD_BUSY` |
| `GET /api/builds/:id/download` | the zip; an instrumented zip holds its hub token; 410 `BUILD_BLOB_MISSING`, 409 `BUILD_BLOB_CORRUPT` |
| `POST /api/builds/:id/install` (`{ "allowTokenMismatch": false }`) | 202 `{ jobId, tokenCheck }`; 409 `RUN_IN_PROGRESS` / `INSTALL_IN_PROGRESS` / `TOKEN_MISMATCH` / `SIMULATOR_TARGET`; 400 `NO_DEVICE`; 423 `LOCKED` |
| `GET /api/builds/jobs/:jobId` | SSE: `step`, `log`, `done`; past events are replayed on re-attach; jobs are kept 10 minutes; at most 8 open streams (429 `BUSY`) |
| `POST /api/builds/jobs/:jobId/cancel` | 200; 409 `NOT_RUNNING`. After the upload started the device may still finish installing |
| `GET /api/builds/current` | the dev channel on the device (`devApp`), the matching build and `match`: `confirmed`, `probable`, `unknown` or `none` |

An install runs under the device lease (the same 423 and Take the device back flow as the other device routes), one at a time, and refuses while a run is active (a run refuses while an install is active). `tokenCheck` is an enum only (`match`, `mismatch`, `no-studio-token`, `not-instrumented`, `unreadable`); the dev password and the hub tokens never appear in a response, event or log line.

## Other pages

**Runs** (run flows and step through a time-travel trace; each run frame carries the app state snapshot), **Record**
(capture remote presses into a flow), **Devices** (discover and switch Rokus) and **Settings** (a read-mostly page of the effective settings, below). **Run** executes state and network steps too (`setState`, `snapshot`, `restore`, `callFunc`, `waitForAgent`, `mockHttp`, `assertRequest` and the rest) through Studio's own hub, the same way `brighttest e2e run` does; with no hub (no `BRIGHTTEST_HUB_TOKEN`, pool mode) such a flow fails before step 1 with the hub's message. `assertLog` and `expectNoLog` still need `e2e run`. **Stop** (`POST /api/run/stop` with the `runId` from the stream's `start` event; 200, or 409 `NOT_RUNNING`) ends a run between steps or mid-step: a polling step stops within about 250 ms, at most one device request is still in flight, and the stream sends `stopped` then `done` with `stopped: true`. The run is saved as **stopped**, the end-of-run cleanup (network rules, flow snapshots, unmatched mode) runs as for any end, and Studio keeps the device lease. A `setState`, `snapshot`, `restore` or `callFunc` already queued on the hub is not recalled and may still apply. Closing the page also stops the run, and only one run is active at a time (a second `/api/run` answers 409 `RUN_IN_PROGRESS`). Connecting to a device from the Devices page (`POST /api/connect`) while a run is in flight answers 409 `RUN_IN_PROGRESS` (409 `INSTALL_IN_PROGRESS` during a build install) and changes nothing; the page shows the message. A successful connect creates the instrument hub for the new device, or replaces the one bound to the previous device. The **Network** tile shows the hub's HTTP traffic; see [E2E: Network panel](/e2e/#network-panel).
### Settings page

Settings shows what Studio is using and where each value came from; it changes only two things, both on request: **Save as project default** and **Reset Studio preferences in this
browser** (below). It reads `GET /api/settings` once when opened (and again after Save): no polling, no device call, no lease.

- **Device**: the target host and its source (`--host`, `ROKU_HOST` in the environment, the project `.env`, the cached device, the Devices page for this session only, the simulator or a pool), the `.env` project default when it differs, and **Test connection**, which reads the device's info (model, firmware, developer mode, ECP mode, the fix text of a failing check) without taking the lease. It answers 409 for the simulator and when no device is set.
- **Save as project default** writes `ROKU_HOST=<host>` to the project `.env` through the same writer as `brighttest setup` (one line only; other lines, including `ROKU_PASSWORD`, are kept; `.env` is git-ignored). `POST /api/settings/host` with `{ "host": "<host>" }` accepts only the current target or a cached device (403 otherwise), a bare IPv4 address or host name (400 otherwise), and is refused cross-origin (403). It does not change the running target. Setup never asks for or stores the device password.
- **This browser**: lists the `bt.studio.*` keys in this browser's local storage. **Reset Studio preferences in this browser** asks to confirm, then removes only those keys; nothing else in storage is touched and nothing on the server changes.
- **Dev password**: known or not, and from which source. The value is never shown.
- **Device lease**: `enabled`, `wait`, `maxHold`, `studioIdle`, `studioYield` and `pool`, each marked default, `brighttest.json` or environment, and whether Studio holds the device now.
- **Instrument hub**: running or not and why not (no `BRIGHTTEST_HUB_TOKEN`, a malformed one, pool mode, no device, no lease), its address, and whether `instrument.net` is configured. **Hub token**: set, not set or malformed; never the value or its length.
- **Project**, **Redaction** (the `instrument.state.redact.paths` names, never values) and **About** (brighttest, Node and engine versions, with a Copy button for bug reports).

The response never carries a password, the hub token, a device serial or a lease id.

### Network details

Without Studio, `brighttest net capture` prints the same traffic from the command line; see [`net capture`](/guide/cli-reference#brighttest-net-capture). Studio and a capture cannot hold the device at once.

Click a row in the Network tile (or press Enter on it) to open a details pane beside the list, or below it when the tile is narrower than 720 px (the **Stack** / **Side** button flips it). Drag the splitter, or focus it and use the arrow keys (5 % a step; Home and End go to the limits); double-click resets it to 50 %. The list keeps at least 30 % and 160 px, the details at least 280 px wide (160 px high when stacked). Esc or the close button closes the pane and returns focus to the row; Up and Down in the list move the selection and the details follow it. The size and orientation are remembered in this browser (`bt.studio.net`).

Every call has **Headers** (General block with source, rule, timings, sizes, redaction state, and "Not in HAR export" for answers brighttest gave itself; the refused-host hint and "Allow this host" live here), **Payload** (query parameters, form fields, request body) and **Response**. JSON opens as a collapsible **Tree** (the same tree as the State panel; arrow keys and `*` work), with **Pretty** and **Raw** text views next to it. Pretty and Raw have search (Enter and Shift+Enter jump, `Aa` matches case) and Copy. At most 256 KB renders at once ("Show all" goes to the 1 MB the server sends); a cut body says so and offers **Download body**. A body cut at 1 MB has no Pretty or Raw toggle, because the cut JSON cannot be parsed; the raw text is still shown, and the Tree is not offered either. Download the body to read all of it. Image responses (PNG, JPEG, GIF, WebP, BMP, AVIF up to 512 KB) show a preview; other binary bodies show size, type and a hex dump of the first 512 bytes. **Copy as cURL** (top of the pane) copies a shell command for the selected call: Authorization, Cookie and similar headers become `<redacted>` and the URL and body keep the server's redaction; it carries real values only while **show secrets** is on. Single quotes in bodies are escaped, and a binary or cut request body is left out with a comment. **show secrets** applies to the details too (they are fetched raw and the banner shows); redacted is the default. Downloads keep the server's file name.

## Driving Studio from a browser agent

Studio's controls carry a stable `data-testid` (selector `[data-testid="flow-run"]`) and, for icon-only controls, an
`aria-label`, so a browser agent or a test can find them without relying on layout or wording. The ids are part of the
Studio contract: they do not change between releases without a changelog note, and a unit test
(`test/studio-agent-labels.test.js`) fails if one goes missing. They name controls only; Studio has no WebMCP tools.

| Area | Ids |
|---|---|
| Shell and device | `studio-app`, `studio-header`, `device-summary` (model and firmware, or "no device"), `page-nav`, `nav-inspect`, `nav-runs`, `nav-record`, `nav-devices`, `nav-builds`, `nav-profile`, `nav-settings` |
| Settings page | `settings-page`, `settings-device-source`, `settings-test-connection`, `settings-password-status`, `settings-hub-status`, `settings-token-status`, `settings-save-host`, `settings-save-result`, `settings-reset-prefs`, `settings-about-copy` |
| Lease and device status | `lease-badge`, `lease-badge-summary`, `lease-queue`, `lease-bar` (banner while another holder has the device), `lease-queued`, `lease-text`, `lease-take-over` (banner), `lease-take-header`, `lease-take-inline`, `state-held`, `actionlog-held`, `sim-badge`, `sim-tail` |
| Live monitor | `live-monitor`, `monitor-stage`, `monitor-screenshot` (the live screenshot), `monitor-refresh` (take a screenshot now), `monitor-shot-age` (how old the picture is), `monitor-overlay` (the node outlines), `monitor-needs-device`, `toggle-live`, `toggle-overlay`, `toggle-all-nodes`, `toggle-offscreen`, `live-status` |
| Inspect page | `page-inspect` |
| Inspect tiles | `layout-grid`, `layout-placeholder` (target cell while dragging), `layout-live` (announcements), `layout-empty`, `layout-empty-show`; the Record page grid uses `record-layout-grid` and `record-layout-live` instead; one tile per panel: `tile-monitor`, `tile-flow`, `tile-remote`, `tile-node`, `tile-tree`, `tile-selector`, `tile-state`, `tile-actions`, `tile-network`; on each tile a drag handle (`tile-<id>-handle`), a minimize toggle (`tile-<id>-minimize`), a tile menu (`tile-<id>-menu`, with `tile-<id>-hide`) and a resize grip (`tile-<id>-resize`): `tile-monitor-handle`, `tile-flow-handle`, `tile-remote-handle`, `tile-node-handle`, `tile-tree-handle`, `tile-selector-handle`, `tile-state-handle`, `tile-actions-handle`, `tile-network-handle`, `tile-monitor-minimize`, `tile-flow-minimize`, `tile-remote-minimize`, `tile-node-minimize`, `tile-tree-minimize`, `tile-selector-minimize`, `tile-state-minimize`, `tile-actions-minimize`, `tile-network-minimize`, `tile-monitor-menu`, `tile-flow-menu`, `tile-remote-menu`, `tile-node-menu`, `tile-tree-menu`, `tile-selector-menu`, `tile-state-menu`, `tile-actions-menu`, `tile-network-menu`, `tile-monitor-hide`, `tile-flow-hide`, `tile-remote-hide`, `tile-node-hide`, `tile-tree-hide`, `tile-selector-hide`, `tile-state-hide`, `tile-actions-hide`, `tile-network-hide`, `tile-monitor-resize`, `tile-flow-resize`, `tile-remote-resize`, `tile-node-resize`, `tile-tree-resize`, `tile-selector-resize`, `tile-state-resize`, `tile-actions-resize`, `tile-network-resize` |
| Tiles menu | `tiles-menu`, `tiles-menu-list`, `tiles-preset-default`, `tiles-preset-monitor-info`, `tiles-reset`, `tiles-confirm`, `tiles-cancel`, `header-run-stop` (Stop chip in the header while a run is active and the Flow tile is not open); per tile `tiles-menu-item-monitor`, `tiles-menu-item-flow`, `tiles-menu-item-remote`, `tiles-menu-item-node`, `tiles-menu-item-tree`, `tiles-menu-item-selector`, `tiles-menu-item-state`, `tiles-menu-item-actions`, `tiles-menu-item-network` (checkbox) and `tiles-restore-monitor`, `tiles-restore-flow`, `tiles-restore-remote`, `tiles-restore-node`, `tiles-restore-tree`, `tiles-restore-selector`, `tiles-restore-state`, `tiles-restore-actions`, `tiles-restore-network` (minimized tiles) |
| Network panel and details | `net-panel`, `net-filter`, `net-clear`, `net-export-har`, `net-show-secrets`, `net-list`, `net-detail-splitter`, `net-detail`, `net-detail-close`, `net-detail-orient`, `net-detail-general`, `net-detail-req-headers`, `net-detail-res-headers`, `net-redaction-badge`, `net-not-in-har`, `net-refused-hint`, `net-copy-url`, `net-copy-req-headers`, `net-copy-res-headers`, `net-query`, `net-mock-this`, `net-copy-rule`, `net-block`, `net-clear-rules`, `net-body`, `net-body-pretty`, `net-body-raw`, `net-body-tree`, `net-body-tree-view`, `net-body-image`, `net-copy-curl`, `net-body-show-all`, `net-body-download`, `net-body-truncated`, `net-body-binary`, `net-body-search`, `net-body-search-next`, `net-body-search-prev`, `net-body-search-count`, `net-body-search-case`, `net-body-copy`, `net-row`, `net-detail-tab-headers`, `net-detail-tab-payload`, `net-detail-tab-response` (`net-row` has `data-id`; `net-body` has `data-side`; the details open on a row click or Enter and close with `net-detail-close` or Esc) |
| Node State view | `node-view-fields`, `node-view-state`, `tree-node-state` (Tree row), `menu-inspect-state` (right-click menu), `node-state`, `node-state-id`, `node-state-layer-node`, `node-state-layer-m`, `node-state-refresh`, `node-state-raw`, `node-state-age`, `node-state-dup`, `node-state-noid`, `node-state-reason`, `node-state-large`, `node-state-field`, `node-state-path`, `node-state-notfound`, `node-state-rows`, `node-state-edit`, `node-state-input`, `node-state-chip`, `node-state-step`, `node-state-goto`, `node-state-goto-under`, `node-state-load` |
| Remote | `remote-panel`, `remote`, `remote-key-up`, `remote-key-down`, `remote-key-left`, `remote-key-right`, `remote-key-select`, `remote-key-back`, `remote-key-home`, `remote-needs-device` |
| Flow editor | `flow-tree`, `flow-tree-show`, `flow-editor`, `flow-name`, `flow-editor-text`, `flow-save`, `flow-run`, `flow-stop`, `flow-message`, `flow-run-steps` |
| Record page | `page-record`, `record-start`, `record-stop`, `record-clear`, `record-save`, `record-message`, `record-doc` |
| Devices page | `page-devices`, `devices-discover`, `device-current`, `devices-message`, `device-list`, `device-row`, `device-connect` (one per row), `lease-board`, `lease-device` |
| Runs page and trace viewer | `page-runs`, `run-history`, `run-history-item`, `run-stopped-badge`, `trace-viewer`, `trace-frame`, `trace-scrubber`, `trace-prev`, `trace-slider`, `trace-next`, `trace-position`, `trace-steps`, `trace-step` |
| Profile page | `page-profile`, `profile-controls`, `profile-start`, `profile-stop`, `profile-interval`, `profile-marker`, `profile-export-json`, `profile-export-csv`, `profile-tiles`, `profile-snapshot-textures`, `profile-perfetto-enable`, `profile-perfetto-start`, `profile-perfetto-stop`, `profile-perfetto-heap`, `profile-bsprof-import`, `profile-bsprof-pull` |
| Profile console buttons | `profile-console-free`, `profile-console-sgperf-start`, `profile-console-sgperf-report`, `profile-console-sgperf-stop`, `profile-console-loaded-textures`, `profile-console-fps-display-on`, `profile-console-fps-display-off`, `profile-console-logrendezvous-on`, `profile-console-logrendezvous-off` |

The monitor takes a screenshot only when something may have changed, while `toggle-live` is on: about 0.4 s after a
key press (a burst of presses is one wait, and a change is never held back longer than 1.5 s), after the node tree
changed, and every 5 s when nothing happens. A screenshot costs the device about a second and holds its one call queue, so
this keeps the tree and key presses fast. `monitor-shot-age` shows how old the picture is ("just now", "3 s ago") and
`monitor-refresh` takes a new screenshot at once. The picture can be up to 5 s old when the screen changes on its own
(video, a rotating banner) and the tree does not; press refresh. `monitor-screenshot` holds the latest frame. Controls that need a device are disabled or replaced by a
`*-needs-device` note when Studio runs on the simulator target. The screenshot and node outlines show the device screen,
so treat an agent's captures of them like any other device output.

## Simulator target (no device)

```sh
brighttest studio --simulator [--port 8700] [--flows-dir flows] [--open]
```

Builds your app instrumented, runs it on the local brs-node engine and points Studio at that instead of a Roku. It is
state-only: the AppState panel works, while panels that need a device (tree, screenshot, remote, run, connect, launch,
performance) answer 409 `SIMULATOR_TARGET`, and the Network panel needs a device. The banner prints the engine as
`simulator <name>@<version> (<flavor>)`.

- **Engine**: `auto` (the patched engine when installed, else the stock `brs-node` shipped as a brighttest dependency) unless `engines.brsNode` or `BRIGHTTEST_ENGINES` picks another one.
  If the engine is missing from `node_modules` it exits 1 and prints the `npm i brs-node` hint.
  A `brs-node` installed in your own project wins over the bundled one, and the banner shows its version.
  Both engines declare the `brs-cli` bin, so `npx brs-cli` may run either one; brighttest itself reads each engine's
  path from its package, so it is not affected.
- **Install step**: nothing extra to install; `npm i brs-node` only if it is missing from `node_modules`.
- **Header badge**: instead of the device lease badge the header shows the engine and its
  state, like `simulator · brs-node@2.7.1 (stock) · running`. The Screen mirror, Remote and Run controls say they need a device. The State tile shows live layers in
  this mode: each refresh asks the app for a `snapshot` through the instrument hub (quiet: it is not logged, streamed
  or listed, so refreshing never evicts the action log). Simulator layers cover global, scene, node and registry and
  exclude `focus` (a device-only read). Before the app has said hello, or when the engine is `no-hello` or has exited,
  `GET /api/state` answers 200 with `layers: null`, `agentReadFailed: true` and `agentCode: SIM_NOT_CONNECTED`
  (`the simulator is not connected (state: <state>)`), and nothing is queued. A read that races a fresh app hello can
  answer `CMD_FAILED` (the hello abandons open commands); the next refresh succeeds. Edits made from the State
  panel (`/api/state/cmd`) apply as before. Run is disabled (`/api/run` answers 409).
- **States** (also in `GET /api/device` as `state`): `starting` (engine launched), `settling` (the app said hello, Studio
  waits about 1.5 s for it to stay quiet), `running` (ready), `no hello from the app` (`no-hello`) and `engine exited`
  (`exited`). Hover the badge to read the last engine output.
- **No hello**: after 30 s without an `agent.hello` the state becomes `no-hello`. It means the app never started its
  agent: the build is not instrumented, the app crashed before the agent started, or you picked the patched engine,
  which can hang on Tasks. Studio prints the engine output and keeps the engine running so you can read it; stop Studio
  to end it.
- **Resend an abandoned first command**: a command sent in the first seconds after the app says hello can be dropped
  when the hub resyncs (it shows `abandoned`). Send it again; reads simply re-run on refresh. Scripts that send
  commands should wait until the state is `running`.
- **Conflicts**: `--simulator` with `--host`, or with a `deviceLease.pool`, exits 2. `--simulator=<value>` exits 2
  (the flag takes no value). `--password` is ignored, with a warning.
- **Exit codes**: 2 for a usage error or a missing UI bundle, 1 for any other start failure.

## Troubleshooting

- **"UI not built" / exit 2**: run `npm run studio:build` in a source checkout.
- **403 forbidden host/origin or 415**: you reached Studio through a non-loopback name, or a script omitted
  `Content-Type: application/json`.
- **Everything answers 423**: someone else holds the device; see `brighttest device status`.
- **State tile is read only**: no hub or no hello yet; the message in the tile says which.
- **Port 8700 busy**: Studio prints the fallback port it chose.

## Verification status

- Checked against code and `--help` in this repo, and exercised headless with the fake Roku (the screenshots above, and
  the Studio unit tests in `test/studio-*.test.js`).
- **Not device-verified in these docs.** Real-device behaviour of Studio is not claimed here.
- **Not available yet**: a refusal of edits made against a stale view of the state. It does not exist in the code today;
  the 423 above is the lease refusal.
- The simulator target (`--simulator`, above) is covered by unit tests with a faked engine, and was exercised end to end
  headless with the stock engine and the greenfield example (badge, `running`, an edit reaching `reflected`, snapshot
  and restore). It was not compared with a device.

## Regenerating the screenshots

```sh
npm run studio:build
node scripts/docs-screenshots.js        # writes docs/public/images/studio/*.png
```

It needs a local Chrome (`CHROME_BIN` overrides the search), uses no dependencies and no device, and closes everything
it starts.
