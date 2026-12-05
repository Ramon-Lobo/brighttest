# Screen map format (brighttest-screen/v1)

Evidence: keys, caps, rules and exit codes are the ones in `lib/e2e/screen-maps.js` (its `facts()` and the committed
`lib/e2e/screen-v1.schema.json`) and `e2e screens --help`. The validator is the authority: the JSON Schema cannot
express S8 to S16. Not device-verified.

## Shape

```json
{
  "schema": "brighttest-screen/v1",
  "name": "demo-menu",
  "description": "Main menu: two tiles and a keyboard row",
  "provenance": { "author": "agent", "createdFrom": "components/MenuScreen.brs", "date": "2026-12-04" },
  "match": { "present": ["menuList"], "focusWithin": "menuList" },
  "nodes": { "applyBtn": { "subtype": "Button", "text": "Apply" } },
  "composites": { "keys": { "inner": { "Down": 2, "Up": 2 }, "wrap": [] } },
  "complete": false,
  "edges": [
    { "from": "homeTile", "key": "Down", "to": "settingsTile", "ref": "components/MenuScreen.brs:21" },
    { "from": "settingsTile", "key": "Down", "to": null, "ref": "components/MenuScreen.brs:24" },
    { "from": "settingsTile", "key": "Right", "to": { "screen": "demo-settings" }, "ref": "components/MenuScreen.brs:30" },
    { "from": "tabs", "key": "Right", "to": ["tabHome", "tabSearch"], "note": "returns to the last tab", "ref": "components/MenuScreen.brs:38" },
    { "from": "banner", "key": "Down", "to": "rowA", "when": { "absent": ["promo"] }, "ref": "components/MenuScreen.brs:44" }
  ]
}
```

The example is valid. `check` prints warning W1 (the exit screen `demo-settings` is not in the library) and still exits
`0`; add a `demo-settings` map or ignore it.

## Top level (unknown keys are an error)

| key | type | required | notes |
| --- | --- | --- | --- |
| `$schema` | string | no | ignored |
| `schema` | `"brighttest-screen/v1"` | yes | |
| `name` | slug `^[a-z0-9][a-z0-9-]{0,47}$` (48 characters at most) | yes | equals the file name without `.screen.json` |
| `description` | string, at most 300 | no | |
| `provenance` | `{ author?, createdFrom?, date?, tool? }` | no | `author` (optional) is `app`, `agent` or `capture`; `createdFrom` at most 300; `date` is `YYYY-MM-DD`; `tool` at most 40. Hand-written from source: `agent` |
| `match` | `{ present, absent?, focusWithin? }` | yes | `present` 1 to 50 refs; `absent` 0 to 50 refs; `focusWithin` one ref that holds focus or contains it |
| `nodes` | alias to selector | no | selector keys: `id`, `subtype`, `text`, `textContains`, `uri`, `index`; at least one key |
| `composites` | ref to `{ inner?, wrap? }` | no | `inner`: `{ Key: 1..200 }`; `wrap`: array of keys |
| `complete` | boolean | no | `true`: keys not listed are never pressed on this screen. Unset: geometry may still be used for unlisted keys, so routes can be longer |
| `edges` | array, 0 to 2000 | yes | |

A ref is a `nodes` alias if one exists, else a node `id`; 1 to 100 characters. An id that matches several visible nodes
fails the step: give it an alias with `subtype`, `text` or `index`.

## Edge

| key | type | required | notes |
| --- | --- | --- | --- |
| `from` | ref | yes | |
| `key` | `Up`, `Down`, `Left`, `Right` or `Select` | yes | arrow keys; `Select` only on an exit to a named screen (`to: { "screen": name }`, S16) |
| `to` | ref, list of 2 to 8 refs, `null`, or `{ "screen": name }` / `{ "screen": null }` | yes | list: any one of them (focus memory); `null`: the key moves nothing; `screen`: focus leaves for another map (`null`: an unknown screen) |
| `when` | `{ present?, absent? }` | no | ref lists; the edge applies only then |
| `ref` | string, at most 300 | no | source reference, `file:line`. Required by this skill on every edge from source |
| `note` | string, at most 300 | no | |
| `observed` | integer, at least 1 | no | written by capture: times seen |

Capture (`e2e screens learn`) never writes a `Select` edge; write Select exits by hand. Do not declare a Select exit
on an item that toggles a setting, starts playback or confirms a dialog, and give the exit's target screen a specific
`match` rule.

Free text (`description`, `createdFrom`, `note`, `ref`, selector values) must not hold an absolute path, a URL with
credentials or a token-like string (S12). Use project-relative `file:line`.

## Validation rules (each finding names the file and a JSON pointer)

| rule | finding |
| --- | --- |
| S1 | unreadable, not a regular file, over 1 MB, or not valid JSON |
| S2 | `schema` missing or unknown |
| S3 | unknown key |
| S4 | wrong type, out of range, over a cap, or a missing required key |
| S5 | a key other than an arrow or `Select` in an edge `key`; a non-arrow key in `inner` or `wrap` (`Select` included) |
| S6 | alias or composite ref named `__proto__`, `constructor` or `prototype`; an empty or unknown-key selector |
| S7 | `name` not a slug, or not equal to the file name |
| S8 | two edges with the same `from`, `key` and `when` but a different `to` |
| S9 | an edge leaves a composite on a key in its `wrap` |
| S10 | a `to` list with duplicates or fewer than 2 entries |
| S11 | `match.present` empty |
| S12 | unsafe text in a free-text field (selector `id` and `subtype` values are not scanned) |
| S13 | two library files with the same `name`; a flow names a map that is not in the library |
| S14 | `e2e.screens` or `config.screens` path outside the project root, or through a symlink out of it |
| S15 | `e2e.screens` or `config.screens` of the wrong type |
| S16 | `Select` on an edge whose `to` is not an exit to a named screen |

Warnings never fail the check: W1 an exit names a screen not in the library; W2 two maps whose `match.present` sets are
subsets of each other (both could match); W3 a capture-authored map in which no edge carries a `ref` ("captured, not
reviewed").

## Commands and exit codes

```sh
npx brighttest e2e screens check [<file|dir|flow>…] [--json]
```

Offline, no device, no lease. Default path `flows/screens/` (the `e2e.screens` setting is not read offline).
Exit `0` valid, `2` usage error or a path that does not exist, `3` a map is invalid or unreadable, or a directory
holds no maps. `check --host <ip>` takes the lease for one read-only tree read (no presses); see
`capturing-and-reviewing.md`.

## Runtime behaviour to design for

- Recognition: a map matches when every `present` ref is visible, no `absent` ref is, and `focusWithin` (if set) is on
  the focus chain. The first match wins, in the flow's `config.screens` order, else library file-name order.
- Precedence for one (screen, node, key): what this run observed, then the map, then the reverse of an observed move,
  then a hint from another flow, then geometry. `complete: true` removes geometry on that screen.
- `ROUTE_DRIFT` (not retried) when a press contradicts the recognised map: a different node, no move where the map
  has a node, a move where it has `null`, a different screen for an exit, or a list or keyboard held focus longer than
  `inner` allows.
