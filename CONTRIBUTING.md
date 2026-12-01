# Contributing to brighttest

Thanks for your interest in improving brighttest! This project is a community tool for testing
BrightScript / Roku apps, and contributions of all kinds are welcome — bug reports, documentation
fixes, and pull requests.

- **Repository:** <https://github.com/Ramon-Lobo/brighttest>
- **Issues:** <https://github.com/Ramon-Lobo/brighttest/issues>
- **Discussions:** <https://github.com/Ramon-Lobo/brighttest/discussions>
- **Docs:** <https://ramon-lobo.github.io/brighttest/>

By participating, you agree to abide by our [Code of Conduct](CODE_OF_CONDUCT.md).

## Ways to contribute

- **Report a bug** — open an [issue](https://github.com/Ramon-Lobo/brighttest/issues/new/choose) with a
  minimal repro (the smallest `.spec.bs` and `brighttest.json` that shows the problem), the command you
  ran, the full output, your OS, and `node --version`.
  For a structured finding from real use, use the field report form; see
  [Reporting issues](https://ramon-lobo.github.io/brighttest/guide/reporting-issues).
- **Suggest a feature** — start a [discussion](https://github.com/Ramon-Lobo/brighttest/discussions) or
  open an issue describing the use case before writing code, so we can agree on the approach.
- **Improve the docs** — everything under `docs/` is fair game; small fixes can go straight to a PR.
- **Fix a bug or build a feature** — see the workflow below.

## Development setup

You need **Node.js 22+** and **git**. (The brs-node simulator behind the headless lanes requires Node 22+.)

```bash
# 1. Fork the repo on GitHub, then clone your fork
git clone https://github.com/<your-username>/brighttest.git
cd brighttest

# 2. Install dependencies
npm install

# 3. Link the CLI globally so `brighttest` runs your working copy
npm link
```

After `npm link`, running `brighttest` (or `npx brighttest`) anywhere on your machine uses your local
checkout, so you can test changes against a real Roku project. Run `npm unlink -g brighttest` when done.

### Project layout

| Path | What lives here |
|---|---|
| `bin/cli.js` | CLI entry point — argument parsing and command dispatch |
| `lib/` | The runner: `headless.js`, `device.js`, `cross-check.js`, coverage, `reporter.js`, `config.js` |
| `skills/` | Bundled agent skills (see `docs/guide/agent-skills.md`) |
| `scripts/` | Repo tooling, e.g. `gen-skills-manifest.js` |
| `docs/` | VitePress documentation site |
| `patches/` | Patches to upstream deps that make headless SceneGraph testing faithful (see `docs/maintainers.md`) |

## Making changes

1. **Create a branch** off `main`:
   ```bash
   git checkout -b fix/short-description
   ```
2. **Make your change.** Match the style of the surrounding code — this repo is plain Node.js (CommonJS),
   no build step; keep it simple and readable. Run `npm run format` and `npm run lint` before you commit.
3. **Run the tests.** brighttest uses [Vitest](https://vitest.dev) in two tiers:
   ```bash
   npm run test:unit         # fast unit tests (config, LCOV parsing, reporter, CLI args)
   npm run test:integration  # end-to-end: spawns the real CLI, compiles fixtures, runs the simulator
   npm test                  # both
   npm run test:watch        # unit tests, re-run on change while developing
   ```
   Unit tests live in `test/`; integration tests and their fixture project live in `test/integration/`
   and `test/fixtures/`. Add or update tests for any behaviour you change. CI runs the unit suite on
   Node 22 and 24 and the integration suite on Node 22.
   If you touch a file that starts with `// @ts-check`, also run `npm run typecheck` (a dev-only `tsc --noEmit`
   check driven by JSDoc; there is still no build step). See `docs/maintainers.md`.
4. **For device-lane changes, also verify on hardware** — the integration suite covers everything that
   runs without a device, but `--device` / `--cross-check` can only be confirmed on a real Roku:
   ```bash
   brighttest --device --host <ip> --password <pw>
   brighttest --cross-check --host <ip> --password <pw>
   ```
   Describe in your PR exactly what you ran and what you observed.
5. **If you touched `skills/`,** regenerate the manifest:
   ```bash
   npm run skills:manifest
   ```
6. **If you touched docs,** preview them locally:
   ```bash
   npm run docs:dev      # local preview at http://localhost:5173
   npm run docs:build    # confirm the static build succeeds
   ```
   The published site is versioned. The latest release is at
   <https://ramon-lobo.github.io/brighttest/>, older minors are under `/vX.Y/`, and the unreleased docs from
   `main` are at <https://ramon-lobo.github.io/brighttest/next/>. Once your PR is merged, your change shows up
   in that `/next/` preview and reaches the root when the next release is tagged.

## Commit & PR conventions

- **Commit messages** follow [Conventional Commits](https://www.conventionalcommits.org/):
  `type(scope): summary`, e.g. `feat(cli): add --watch flag`, `fix(headless): …`, `docs: …`,
  `coverage: …`. Keep the subject in the imperative mood and under ~72 characters.
- **Keep PRs focused** — one logical change per PR. Unrelated cleanups belong in their own PR.
- **Open against `main`** and fill in the PR template (`.github/PULL_REQUEST_TEMPLATE.md`). Every PR uses it:
  `Summary` (what changed, the before-state and what it caused), `Behavior` (a table of the cases that
  change), `Changes`, `Known differences`, and `Test plan` (a checklist with the exact commands and counts you ran).
  Use a conventional, lowercase title, `type(scope): short description`.
- **Update the docs** in the same PR when you change behaviour, flags, or config.

### PR checklist

The checklist lives in the template's `Test plan`. In short:

- [ ] Change is scoped to one thing and the branch is up to date with `main`.
- [ ] `npm test` passes, and new/changed behaviour has test coverage under `test/`.
- [ ] `npm run format:check` and `npm run lint` both pass (lint fails on any warning; existing hits are listed in `eslint-suppressions.json`).
- [ ] Ran the CLI against a real/sample project and confirmed the expected behaviour.
- [ ] Ran `npm run skills:manifest` if `skills/` changed, or the version, a dependency range, a CLI flag/subcommand/help text, or a lease/instrument default changed (regenerates `skills/facts.json`; `skills --check` fails on drift).
- [ ] `npm run docs:build` succeeds if docs changed.
- [ ] Commit messages follow Conventional Commits.
- [ ] Updated relevant docs (`README.md`, `docs/…`).

## Releasing (maintainers)

Releases are cut by maintainers: bump the version in `package.json` (semver), run `npm run skills:manifest` and commit `skills/facts.json` (it carries `cliVersion`), tag the commit, and publish
to npm. See [`docs/maintainers.md`](docs/maintainers.md) for the internals and the dependency patches.

## Questions

Not sure where to start? Open a [discussion](https://github.com/Ramon-Lobo/brighttest/discussions) — happy
to help you find a good first issue.

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE) that
covers this project.
