# Capturing a draft and reviewing it

Evidence: `e2e screens --help`, `docs/e2e/screen-maps.md` and `lib/e2e/screen-learn.js` at this version. Not
device-verified by this skill; run only what the human's lease name allows.

## When to capture

Capture when the source is not readable (generated or minified UI, a library), or to confirm a map written from source.
A capture needs a device. Without a `BRIGHTTEST_AGENT` name and a purpose, hand the commands below to the human and
write only the review steps you can do from the draft they send back.

Another way to a draft is `npx brighttest e2e run <flow…> --save-learned`: it turns the `focus:` moves of a run into
draft maps with no extra presses (drafts only, never overwritten). `learn` below captures one screen with arrow keys.

## Capture (needs a lease name)

The human puts the device on the screen first: `learn` never presses Select, Back or Home, and sends no Home presses.
`learn` takes the lease itself, so run it directly with the lease name (`BRIGHTTEST_AGENT`, `--as`, `--purpose`) and do not
wrap it in `device with` (with `--via` the wrapper would add Home presses on top of the lane's own hygiene).

```sh
npx brighttest e2e screens learn --as "$BRIGHTTEST_AGENT" --purpose "<why>" --name demo-menu --host <device-ip> --dry-run
```

Run long commands in the background with a deadline (`timeout` on Linux, `perl -e 'alarm 600; exec @ARGV'` on macOS). Read the plan from the dry run: screen label,
focused node, candidates, the proposed match rule, keys and the press budget. Stop and ask when the focused node or the
screen is not the one intended. Then, with the human's consent to arrow-key presses on that screen:

```sh
npx brighttest e2e screens learn --as "$BRIGHTTEST_AGENT" --purpose "<why>" --name demo-menu --host <device-ip> --yes
```

A screen behind Select cannot be reached by arrow keys. Reach it with a flow: `--via <flow>` runs that flow first
(any keys it lists, no net, state or log steps, the flow must be inside the project), under one lease taken with Home
hygiene and held through the capture. It asks one question before the lease (`--yes` is required without a terminal),
and the capture after it still presses arrow keys only. `--dry-run --via` runs the flow, prints the plan and presses no
exploration key; look at it first:

```sh
npx brighttest e2e screens learn --as "$BRIGHTTEST_AGENT" --purpose "<why>" --via flows/open-settings.e2e.yaml --dry-run
npx brighttest e2e screens learn --as "$BRIGHTTEST_AGENT" --purpose "<why>" --via flows/open-settings.e2e.yaml --yes
```

The draft records `provenance.createdFrom: "via <flow>"`.

Naming: `check --host` recognises a map only when its name equals the id of the screen's outermost visible node. If
`check --host` will be used, omit `--name` (the default is that id) or pass that id as the name; a different name
still works in flows but is not found by `check --host`.

`learn` takes the device lease itself (`--as`, `--purpose`, `--wait`); exit 75 means busy: stop and report, never retry
in a loop and never pass `--no-lease`. Other exits: `0` draft written (also `--dry-run`, and `--update` without `--force`, which write nothing), `1` abnormal stop (the partial draft is still
written; read the stop reason; with `--via`, also a flow step that failed: no draft), `2` usage error or refusal (app not
in front, dialog, nothing focused, no terminal without `--yes`, output exists without `--force`, not confirmed; with
`--via`: the flow is missing, invalid or outside the project, has net, state or log steps, or its `requires:` is not
met), `3` the draft failed validation, `130` Ctrl-C (during a `--via` flow: no draft).

The draft goes to `<first e2e.screens folder>/<name>.screen.json`, and `flows/screens/<name>.screen.json` is the fallback and is never overwritten
without `--force`. Capture side effects are possible: arrow keys can trigger focus previews, a side menu or a tab
switch. Say so in the hand-back.

## Review the draft (an unreviewed draft is not trustworthy)

Do these in order. The draft has `provenance.author: "capture"` and `complete: false` (it says `true` only for a run
that exhausted every key with no error and no unreached focusable node; still verify below).

1. **Rename aliases.** Give nodes without a unique id a stable alias under `nodes`; use the alias as the ref in
   `match`, `from`, `to`, `when` and `composites`.
2. **Prune the match rule.** Keep 2 to 5 ids that are always present on this screen and absent from others. Drop ids that
   are data driven or transient. Add `absent` or `focusWithin` if another map's rule overlaps (`check` warns on subsets).
3. **Add `ref` from source** to each edge you can confirm in the app code (`reading-focus-code.md`). An edge you cannot
   confirm stays as captured (it carries `observed`); do not add a `ref` you did not read. A capture map with no `ref`
   at all gives the warning "captured, not reviewed".
4. **Check each exit** (`"to": { "screen": ... }`). Replace `null` with the real map name when that screen has a map;
   a name with no map in the library is a warning.
5. **Check the blocked keys** (`"to": null`) against source. A key blocked in capture because of a transient state may
   not be blocked in general; use `when` or remove the edge.
6. **Set `complete: true`** only when every exit is listed (all four arrows covered or explained, no node left
   unreached, composites and `wrap` right). Otherwise leave `false`.
7. **Set `provenance`** if you rewrote it from source (`author: "agent"`), keep `capture` if the edges are still the
   captured ones.
8. **Validate:** `npx brighttest e2e screens check flows/screens` (exit 0 valid, 3 invalid). Fix every error at its JSON
   pointer.

## Keep it fresh

- `npx brighttest e2e screens learn --update flows/screens/<name>.screen.json` (add `--via <flow>` for a screen behind Select) explores again and prints a diff. It
  writes only with `--force`; the merge keeps `complete`, `match`, `nodes` and provenance, and the `ref`/`note` of
  unchanged edges. An edge whose target changed takes the new result and loses its `ref` and `note`; a composite seen
  in this run replaces the file's entry. Review the diff the same way before `--force`, and after `--force` re-add
  `ref` on every changed edge from source.
- `npx brighttest e2e screens check --host <device-ip>` takes the lease for one read-only tree read (no presses) and
  reports which map recognises the screen and which refs do not resolve. Recognition there is by name only: a map is
  recognised when its name is the id of the outermost visible node above the focused one.
- After `ROUTE_DRIFT`, read the message (file, JSON pointer, the press that disagreed), decide whether the app or the map
  is wrong, and update that entry or re-learn. Do not delete the edge to make the step pass.
