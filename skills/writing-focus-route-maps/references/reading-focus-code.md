# Reading focus code to author a map

Evidence: the map fields come from `screen-map-format.md`. The Roku behaviour below is general SceneGraph behaviour as
the app source shows it; confirm anything you are unsure of in the app's own code or on a device. Not device-verified.

Goal: for one screen, a list of `(from, key) -> to` facts each backed by a source line. Work read-only.

## Steps

1. **Find the screen's component** (`components/<Screen>.xml` and its `.brs`/`.bs`). Note its node ids from the XML
   (`id="..."`); those ids are the refs. A node you need but that has no unique id gets a `nodes` alias.
2. **Find the key handler.** Search the component for `onKeyEvent`. Read the `key` strings it compares against
   (`"up"`, `"down"`, `"left"`, `"right"`; `"OK"` and `"back"` are not edges). Only branches with `press = true` count.
   A handler that returns `true` consumed the key. One that returns `false` lets the key bubble to the parent
   component and then to the built-in behaviour of the focused node.
3. **Find the focus moves.** Search for `setFocus(true)`, `.setFocus(`, `m.top.focusedChild`, `focusable` and
   `observeField("focusedChild"`. Each `setFocus` inside a key branch is an edge: `from` the node that had focus,
   `key` the branch, `to` the node that receives it. Record the `file:line` of the `setFocus` call as `ref`.
4. **Resolve key-name maps.** If the handler looks keys up in an associative array or a constant table, read the
   table and expand it: one edge per arrow entry. If you cannot resolve a lookup statically, stop on that pair and
   leave it out.
5. **Find who has focus at the start** (`setFocus(true)` in `init` or on `visible`/`focusedChild` changes). It is not
   an edge, but it tells you which `from` nodes exist on entry; it can also seed `match.focusWithin`.
6. **Find the blocked keys.** A branch that handles a key and does nothing with focus (returns `true` without
   `setFocus`) is `"to": null` with its `ref`. A key with no branch at all is not blocked by code you can see: it
   bubbles to the parent or the built-in node. Read the parent before writing `null`; otherwise leave it out.
7. **Find exits.** A branch that opens another screen, a side panel or a dialog (`m.top.getScene().callFunc`, a
   field write the parent observes, or `m.top.appendChild`) is an exit: `"to": { "screen": "<other-map-name>" }`, or
   `{ "screen": null }` when no map for it exists yet. A Select that opens another screen may be recorded as a named
   exit (to that screen's map); Back never; every other edge is an arrow key. Do not record a Select on an item that
   toggles a setting or starts playback.
8. **Write `match`.** Choose 2 to 5 ids that are present only on this screen (from the XML, not data-driven). Add
   `absent` for an overlay that changes the routing, and `focusWithin` for the outer container that holds focus.
   Check the other maps in `flows/screens/` for the same ids (a subset overlap is a `check` warning).

## Built-in components

- **`ButtonGroup`:** focus moves between the buttons with the layout axis (`layoutDirection`: vertical by default,
  `horiz` for horizontal). At the end, the key is not consumed and bubbles to your handler. Write one edge per
  neighbour pair with `ref` at the XML line that lists the children, and an end edge only if a handler routes it.
  Confirm with a capture whether focus moves to the child `Button` or stays on the group (`buttonFocused` is the
  cursor); if it stays on the group, the cursor is invisible in the tree, so write a `composites` entry for the group
  instead of per-button edges. Never write an edge you could not confirm.
- **`LayoutGroup`:** it only lays its children out and handles no keys. It routes nothing by itself: read the handler
  of the component that owns it, and write only the edges that handler shows.
- **Lists and grids** (`LabelList`, `MarkupList`, `CheckList`, `RadioButtonList`, `MarkupGrid`, `RowList`,
  `PosterGrid`, `ZoomRowList`): the list is one focused node while its item cursor moves. Do not write an edge per
  item. Write a `composites` entry for the list instead:
  - `inner.<Key>` is the number of presses that keep focus in the list before the next press leaves it, counted from
    the item focus enters on. For a single-column list entered on its first item, `Down` is the item count minus 1
    (read the count from the content: the `ContentNode` children set in code or the fixture, `rowItemSize`/`numColumns`
    for grids). If the count is data driven and unknown, do not guess: omit `inner`.
  - `wrap` lists the keys on which the cursor wraps and never leaves (a focus style such as `fixedFocusWrap` or a
    handler that sets the index modulo the count). An edge that leaves the list on a `wrap` key is rule S9.
  - Edges to and from the list use its id as `from`/`to`.
    Example: the list's Up/Down hand-off to a panel is an ordinary edge from the list id, e.g.
    `{ "from": "toggle", "key": "Down", "to": "saveC", "ref": "SettingsMenu.brs:42" }`.
- **Keyboards** (`Keyboard`, `MiniKeyboard`, `DynamicKeyboard`): same treatment as lists; the inner count depends on
  the key layout, so take it from the component's documented layout or a capture, not from memory.
- **`focusedChild` observers:** an observer that calls `setFocus` on another node is an edge from whichever child
  triggered it; follow the observer's callback and `ref` the `setFocus` line.
- **Focus memory:** a container that returns focus to the last child it had gives a list target:
  `"to": ["tabHome", "tabSearch"]` (2 to 8 distinct refs, any one of them), with a `note`.

## Conditions

If a branch depends on state (`if m.promoBanner.visible`), write the edge with `when`:
`{ "present": ["promo"] }` or `{ "absent": ["promo"] }` using node ids the tree shows. If the condition is not a node
visibility, leave the pair out or write one edge and say so in `note`; never merge two different outcomes into one edge.

## Before you finish

- Every edge has `ref` pointing at a line you read. Count them: edges without `ref` must be zero.
- No `(from, key)` appears twice with the same `when` and a different `to` (S8).
- `complete: true` only if you read every key handler on the screen, its parent handlers and every built-in node, and
  listed every exit, including the ones you marked `null`. Otherwise leave it unset and say which keys are unlisted.
  If the parent is out of reach, say so in the hand-back, and set `complete: true` only when the screen's own handler
  returns `false` for the unlisted keys; state that in the hand-back.
- Set `provenance`: `{ "author": "agent", "createdFrom": "<main source file>", "date": "<today>" }`.
- Run `npx brighttest e2e screens check flows/screens`.
