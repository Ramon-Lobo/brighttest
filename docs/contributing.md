# Contributing

Thanks for your interest in improving brighttest! This is a community tool for testing BrightScript / Roku
apps, and contributions of all kinds are welcome — bug reports, documentation fixes, and pull requests.

- **Repository:** <https://github.com/Ramon-Lobo/brighttest>
- **Issues:** <https://github.com/Ramon-Lobo/brighttest/issues>
- **Discussions:** <https://github.com/Ramon-Lobo/brighttest/discussions>

The canonical, always-current version of this guide lives in
[`CONTRIBUTING.md`](https://github.com/Ramon-Lobo/brighttest/blob/main/CONTRIBUTING.md) at the repo root
(that's the copy GitHub surfaces when you open an issue or PR).

## Ways to contribute

- **Report a bug** — open an [issue](https://github.com/Ramon-Lobo/brighttest/issues/new/choose) with a
  minimal repro (the smallest `.spec.bs` and `brighttest.json` that shows the problem), the command you
  ran, the full output, your OS, and `node --version`.
  For a structured finding from real use, use the field report form; see
  [Reporting issues](https://ramon-lobo.github.io/brighttest/guide/reporting-issues).
- **Suggest a feature** — start a [discussion](https://github.com/Ramon-Lobo/brighttest/discussions) or
  open an issue describing the use case before writing code.
- **Improve the docs** — everything under `docs/` is fair game. Every page also has an
  **Edit this page on GitHub** link at the bottom.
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

After `npm link`, running `brighttest` anywhere uses your local checkout, so you can test changes against a
real Roku project. Run `npm unlink -g brighttest` when you're done.

### Project layout

| Path | What lives here |
|---|---|
| `bin/cli.js` | CLI entry point — argument parsing and command dispatch |
| `lib/` | The runner: `headless.js`, `device.js`, `cross-check.js`, coverage, `reporter.js`, `config.js` |
| `skills/` | Bundled agent skills (see [Agent skills](/guide/agent-skills)) |
| `scripts/` | Repo tooling, e.g. `gen-skills-manifest.js` |
| `docs/` | This VitePress documentation site |
| `patches/` | Patches to upstream deps for faithful headless SceneGraph testing (see [Maintainers](/maintainers)) |

## Making changes

1. **Branch off `main`:** `git checkout -b fix/short-description`
2. **Match the surrounding style** — plain Node.js (CommonJS), no build step; keep it simple. Run `npm run format` and `npm run lint` before you commit.
3. **Run the tests** ([Vitest](https://vitest.dev), two tiers):
   ```bash
   npm run test:unit         # fast unit tests
   npm run test:integration  # end-to-end: real CLI + bsc + simulator against a fixture project
   npm test                  # both
   npm run test:watch        # unit tests while developing
   ```
   Unit tests are in `test/`; integration tests and their fixture live in `test/integration/` and
   `test/fixtures/`. CI runs unit on Node 22 and 24 and integration on Node 22. Add or update tests for
   behaviour you change. `npm run bench` records a small, no-device benchmark table (see `scripts/BENCH.md`);
   the `Bench` workflow uploads it as an artifact on release tags. It is a record, not a gate.
4. **For device-lane changes, also verify on hardware** — the integration suite covers everything that
   runs without a device; `--device` / `--cross-check` can only be confirmed on a real Roku. Note what
   you ran in your PR:
   ```bash
   brighttest --device --host <ip> --password <pw>
   ```
5. **If you touched `skills/`,** run `npm run skills:manifest`.
6. **If you touched docs,** run `npm run docs:dev` to preview and `npm run docs:build` to confirm the build.
   The latest release is at the site root, older minors are under `/vX.Y/`, and the unreleased docs from `main` are
   under [`/next/`](https://ramon-lobo.github.io/brighttest/next/). A merged docs change appears there first and
   reaches the root with the next release.
   The docs have two tiers: the short version in `docs/lite/<path>.md` (what readers see by default) and the full
   page in `docs/<path>.md` (served at `/full/<path>`). **Edit the full page first, then its lite page, in the same
   change.** Every flag, command, config key, env var, error code, exit code and section heading of a full page must
   also appear in its lite page, and `npm run test:unit` fails when one is missing. Check it on its own with
   `node scripts/docs-lite-check.js` (add `--strict` to also list long paragraphs). A deliberate omission goes in
   `docs/.vitepress/lite-coverage-ignore.json` with a reason.

## Commit & PR conventions

- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/):
  `type(scope): summary`, e.g. `feat(cli): add --watch flag`, `fix(headless): …`, `docs: …`.
- Keep PRs focused — one logical change each — and open them against `main`.
- Update the docs in the same PR when you change behaviour, flags, or config.

See the full [PR checklist](https://github.com/Ramon-Lobo/brighttest/blob/main/CONTRIBUTING.md#pr-checklist)
in the root guide.

## License

By contributing, you agree that your contributions will be licensed under the project's
[MIT License](https://github.com/Ramon-Lobo/brighttest/blob/main/LICENSE).
