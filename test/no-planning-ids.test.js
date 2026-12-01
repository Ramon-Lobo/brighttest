// Guard: tracked source and tests must not carry planning ids the repo cannot resolve. State the rule in words.
// Two tiers:
//  - CLEAN: ids that are absent today and must stay absent (zero tolerance).
//  - LEGACY: older id families still present in some files; each file's count may only go down (BASELINE).
// Not flagged on purpose: BRS-nn (engine capability ids, shipped in engine metadata and `doctor --engines` output),
// ADR numbers (docs/decisions-summary.md does not list them yet; a later pass decides which to keep), UTF-8, SHA-1.
import { describe, test, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '..')
const SELF = 'test/no-planning-ids.test.js'
const DIRS = ['lib', 'bin', 'brs', 'skills', 'scripts', 'test']
const SKIP = /(^|\/)(package-lock\.json|node_modules\/)|\.(png|jpe?g|gif|ico|zip|woff2?|bin|pb|gz)$/

// Edit this list to change what counts as a planning id.
const CLEAN = [
  /\bASM-[A-Z0-9]+(?:-[A-Z0-9]+)*\b/, // backlog rows
  /\b(?:TP-)?(?:ADOPT|RL|PF|RD|CQ|ENG|PLN)-[0-9]+[a-z]?\b/, // backlog rows and test packs
  /\bE-[0-9]{2,}\b/, // history ids
  /\bW[1-9][0-9]\b/, // wave tags such as W44
]
const LEGACY_PREFIXES = 'ROO|ROB|PRF|STA|NET|MCP|INS|COV|LSE|DQ|FIX|AGT|OD|BUG|UDN|SP|SN|SER|REL|OQ|CLN'
const LEGACY = new RegExp(`\\b(?:TP-[A-Z]+|${LEGACY_PREFIXES})-[0-9]{1,3}[a-z]?\\b`, 'g')

// file -> number of legacy ids allowed. Lower a count when you remove one; never raise it.
const BASELINE = {
  "lib/config.js": 8,
  "lib/e2e/ecp.js": 2,
  "lib/e2e/ecpq.js": 1,
  "lib/e2e/flow.js": 2,
  "lib/e2e/ready.js": 2,
  "lib/e2e/reset.js": 2,
  "lib/e2e/sgnodes.js": 3,
  "lib/headless.js": 1,
  "lib/instrument/census.js": 1,
  "lib/instrument/hub.js": 1,
  "lib/instrument/net-proxy.js": 1,
  "lib/instrument/plugin.js": 2,
  "lib/mcp/net-window.js": 1,
  "lib/spec-api/BTMedia.brs": 1,
  "lib/studio/perf.js": 1,
  "lib/studio/perfetto-summary-run.js": 1,
  "lib/studio/perfetto-summary-worker.js": 1,
  "lib/studio/perfetto.js": 1,
  "lib/studio/server.js": 2,
  "lib/studio/sgdebug.js": 1,
  "lib/task-detect.js": 1,
  "scripts/check-denylist.js": 1,
  "skills/adopting-brighttest-brownfield/references/first-green-run.md": 2,
  "skills/debugging-failing-tests/SKILL.md": 3,
  "skills/writing-rooibos-tests/references/limitations.md": 1,
  "test/changelog.test.js": 2,
  "test/config-media-specs.test.js": 1,
  "test/config.test.js": 16,
  "test/device-hook.test.js": 2,
  "test/device-host-source.test.js": 1,
  "test/device-info-config.test.js": 1,
  "test/device-lane-lease.test.js": 1,
  "test/device-lease.test.js": 2,
  "test/devices.test.js": 1,
  "test/doctor.test.js": 2,
  "test/e2e-app-ui-fallback.test.js": 2,
  "test/e2e-flow-dsl.test.js": 1,
  "test/e2e-large-tree-run.test.js": 2,
  "test/e2e-large-tree.test.js": 1,
  "test/e2e-reset.test.js": 1,
  "test/fake-roku.test.js": 2,
  "test/fixtures/fake-roku/bodies.js": 1,
  "test/fixtures/fake-roku/scenarios.js": 1,
  "test/fixtures/fake-roku/server.js": 3,
  "test/fixtures/instrument-plugin/break-rewrite.js": 1,
  "test/fixtures/perfetto/busy-worker.js": 1,
  "test/fixtures/perfetto/oom-worker.js": 1,
  "test/hub-net-mount.test.js": 1,
  "test/instrument-bt-op.test.js": 2,
  "test/instrument-hub.test.js": 1,
  "test/instrument-net-proxy.test.js": 6,
  "test/instrument-net-rewrite.test.js": 9,
  "test/instrument-plugin.test.js": 4,
  "test/instrument-size-strip.test.js": 3,
  "test/instrument-state-ops.test.js": 2,
  "test/instrument-write.test.js": 13,
  "test/integration/coverage.test.js": 1,
  "test/integration/device-pool.test.js": 2,
  "test/integration/headless.test.js": 11,
  "test/integration/media-driver.test.js": 1,
  "test/integration/state-fixtures.test.js": 1,
  "test/mcp-hello-retry.test.js": 1,
  "test/mcp-schema.test.js": 2,
  "test/mcp-state.test.js": 1,
  "test/mcp.test.js": 12,
  "test/perfetto-summary.test.js": 9,
  "test/prf-06-summary-route.test.js": 3,
  "test/ready-fallback.test.js": 2,
  "test/redact.test.js": 1,
  "test/sgnodes-fallback.test.js": 4,
  "test/sgnodes-hang.test.js": 3,
  "test/skills-check.test.js": 1,
  "test/skills-mcp.test.js": 1,
  "test/skills-snippets.test.js": 1,
  "test/skills-triggers.test.js": 1,
  "test/sta-s-t10-runtime.test.js": 1,
  "test/sta-s-t10-wrap.test.js": 2,
  "test/state-steps.test.js": 1,
  "test/studio-net.test.js": 1,
  "test/studio-perfetto-open-fail.test.js": 1,
  "test/studio-perfetto-server.test.js": 2,
  "test/studio-perfetto-state.test.js": 1,
  "test/studio-queue.test.js": 3,
  "test/studio-server.test.js": 3,
  "test/studio-sgdebug.test.js": 1,
  "test/tools-engines.test.js": 2,
}

function tracked() {
  const out = execFileSync('git', ['ls-files', '-z', ...DIRS], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return out.split('\0').filter((f) => f && f !== SELF && !SKIP.test(f) && fs.existsSync(path.join(ROOT, f)))
}

describe('no planning ids in tracked source', () => {
  const files = tracked()

  test('clean ids stay absent', () => {
    const hits = []
    for (const f of files) {
      const lines = fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n')
      lines.forEach((line, i) => {
        if (CLEAN.some((re) => re.test(line))) hits.push(`${f}:${i + 1}: ${line.trim().slice(0, 100)}`)
      })
    }
    expect(hits, `planning ids found; state the rule in words instead:\n${hits.join('\n')}`).toEqual([])
  })

  test('legacy ids only shrink', () => {
    const over = []
    for (const f of files) {
      const lines = fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n')
      const found = []
      lines.forEach((line, i) => { if ((line.match(LEGACY) || []).length) found.push(i + 1) })
      const count = lines.reduce((n, l) => n + (l.match(LEGACY) || []).length, 0)
      if (count > (BASELINE[f] || 0)) over.push(`${f}: ${count} ids, allowed ${BASELINE[f] || 0} (lines ${found.join(',')})`)
    }
    expect(over, `new planning ids; state the rule in words instead:\n${over.join('\n')}`).toEqual([])
  })
})
