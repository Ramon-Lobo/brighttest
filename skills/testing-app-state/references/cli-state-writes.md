# Changing state from the command line

Source: `docs/e2e/app-state.md`, `node bin/cli.js state --help`.

`state set` and `state snapshot` change or copy the RUNNING app's state, so treat `state set` as a write.

- Needs an `instrument build --net` build and `BRIGHTTEST_HUB_TOKEN` (the value the app was built with); exit 2 without it.
- Preview first: `npx brighttest state set --path user.tier --value '"premium"' --dry-run` takes no lease and sends nothing. Repeat with `--yes` (required when there is no terminal; exit 2 otherwise) only after reading the plan.
- Inputs: `--value <json>`, `--string <text>`, `--value-file <file|->` (use it for a secret: nothing sits in argv), `--ops-file <file|->` (atomic batch), `--layer registry --path <section>.<key>`.
- A `<redacted:...>` placeholder is refused; a value is never printed, except in the plan for an inline value no mask covers (use `--value-file` for secrets; agent error text is scrubbed of it except strings under 4 characters); the lease purpose holds the path only.
- Exit 3 means not instrumented; 1 means failed or the agent never connected (the first command can wait up to `--connect-timeout`, default 35s, as the app dials in every 0 to 31 s); 75 means busy.
- `state snapshot --out <file>` saves a masked copy in Studio's fixture shape. It is not a backup and there is no restore. Never use `--force` over a file you did not make.
- Neither command goes through Studio or touches the app's network, and neither belongs inside `device with`.
