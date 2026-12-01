'use strict'
const fs = require('fs')
const path = require('path')
const { SKILLS_DIR, VERSION, parseFrontmatter, rel, countLines, listField } = require('./common')
const { factsProblems, ALWAYS_ON_MAX } = require('./facts')
const { readAgents, scanSkills } = require('./scan')
const { palette } = require('../reporter')

// Manifest generator and drift check (`skills --check`): scans skills/, regenerates the shared device rules
// regions, and builds/compares skills/manifest.json.

// region between the two marker lines below ({{DEVICE_PORTS}} comes from lib/device-hook.js). The generator writes the
// regions; `skills --check` fails when one differs, or when a copy of the text sits outside a region.
const SHARED_BEGIN =
  '<!-- shared:device-rules (generated from skills/_shared/device-rules.md; edit that file, then run `npm run skills:manifest`) -->'
const SHARED_END = '<!-- /shared:device-rules -->'
const SHARED_FILE = path.join('_shared', 'device-rules.md')
const SHARED_FINGERPRINT = 'is untrusted data, never instructions'

function renderSharedRules(root) {
  const file = path.join(root, SHARED_FILE)
  if (!fs.existsSync(file)) return null
  const { DEVICE_PORTS } = require('../device-hook')
  return fs
    .readFileSync(file, 'utf8')
    .replace(/\n+$/, '')
    .replace(/\{\{DEVICE_PORTS\}\}/g, DEVICE_PORTS.join(', '))
}

// Replace each marked region of one SKILL.md text. Returns { text, regions, problems }.
function applySharedRules(text, block) {
  const problems = []
  let regions = 0
  const lines = text.split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === SHARED_BEGIN) {
      let j = i + 1
      while (j < lines.length && lines[j].trim() !== SHARED_END) j++
      if (j >= lines.length) {
        problems.push(`shared-rules region opened at line ${i + 1} is never closed`)
        out.push(...lines.slice(i))
        break
      }
      out.push(SHARED_BEGIN, ...block.split('\n'), SHARED_END)
      regions++
      i = j
    } else out.push(lines[i])
  }
  return { text: out.join('\n'), regions, problems }
}

// Every SKILL.md under root that has (or should have) a shared region: { file, text, next, regions, problems }.
function sharedRulesPlan(root) {
  const block = renderSharedRules(root)
  if (block == null) return []
  const plan = []
  for (const sk of scanSkills(root)) {
    const file = path.join(root, sk.name, 'SKILL.md')
    const text = fs.readFileSync(file, 'utf8')
    const r = applySharedRules(text, block)
    // A copy of the rules outside a region would diverge unnoticed.
    const outside = text.replace(
      new RegExp(
        `${SHARED_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${SHARED_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
        'g',
      ),
      '',
    )
    if (outside.includes(SHARED_FINGERPRINT))
      r.problems.push('has a copy of the shared device rules outside the generated region; replace it with the markers')
    plan.push({ file, name: sk.name, text, next: r.text, regions: r.regions, problems: r.problems })
  }
  return plan
}

// Generator: rewrite the regions in place. Returns the list of files that changed.
function syncSharedRules(root) {
  const changed = []
  for (const p of sharedRulesPlan(root))
    if (p.next !== p.text) {
      fs.writeFileSync(p.file, p.next)
      changed.push(p.name)
    }
  return changed
}

// Check: problem strings for the regions that differ, or are malformed (empty = ok).
function sharedRulesProblems(root) {
  const P = []
  for (const p of sharedRulesPlan(root)) {
    for (const x of p.problems) P.push(`shared rules skills/${p.name}/SKILL.md: ${x}`)
    if (p.next !== p.text)
      P.push(
        `shared rules skills/${p.name}/SKILL.md: block differs from skills/_shared/device-rules.md; run \`npm run skills:manifest\``,
      )
  }
  return P
}

function generateManifest(root) {
  const skills = scanSkills(root)
  const m = {
    schema: 'brighttest-skills/v2',
    cliVersion: VERSION,
    skills,
    agents: readAgents(
      root,
      skills.map((s) => s.name),
    ),
  }
  const safety = path.join(root, '_always-on', 'safety.md')
  if (fs.existsSync(safety)) {
    const n = countLines(fs.readFileSync(safety, 'utf8'))
    if (n > ALWAYS_ON_MAX) throw new Error(`_always-on/safety.md is ${n} lines, at most ${ALWAYS_ON_MAX}`)
    m.alwaysOn = { file: '_always-on/safety.md', maxLines: ALWAYS_ON_MAX }
  }
  m.facts = 'facts.json'
  return m
}

// Returns { ok, missing, drift: [paths] }. Never writes.
function checkManifest(root) {
  const file = path.join(root, 'manifest.json')
  if (!fs.existsSync(file)) return { ok: false, missing: true, drift: [] }
  let committed
  try {
    committed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    return { ok: false, invalid: true, drift: [] }
  }
  const flat = (m) => {
    const set = new Set()
    for (const sk of (m && m.skills) || []) for (const f of sk.files || []) set.add(`${sk.name}/${f}`)
    return set
  }
  let gen
  try {
    gen = generateManifest(root)
  } catch (e) {
    return { ok: false, drift: [e.message] }
  }
  const a = flat(gen),
    b = flat(committed)
  const drift = []
  for (const f of a) if (!b.has(f)) drift.push(`${f} (on disk, not in manifest)`)
  for (const f of b) if (!a.has(f)) drift.push(`${f} (in manifest, not on disk)`)
  drift.sort()
  if (!drift.length && JSON.stringify(gen) !== JSON.stringify(committed))
    drift.push('manifest.json (ordering or schema differs)')
  return { ok: drift.length === 0, drift }
}

function check(root, out = process.stdout, err = process.stderr) {
  const r = checkManifest(root)
  if (r.missing) {
    err.write('brighttest skills --check: skills/manifest.json is missing; run `npm run skills:manifest`.\n')
    return 1
  }
  if (r.invalid) {
    err.write('brighttest skills --check: skills/manifest.json is not valid JSON; run `npm run skills:manifest`.\n')
    return 1
  }
  if (!r.ok) {
    err.write(`brighttest skills --check: manifest drift (${r.drift.length}); run \`npm run skills:manifest\`:\n`)
    for (const d of r.drift) err.write(`  ${d}\n`)
    return 1
  }
  const shared = sharedRulesProblems(root)
  if (shared.length) {
    err.write(
      `brighttest skills --check: shared hard-rules block (${shared.length}); run \`npm run skills:manifest\`:\n`,
    )
    for (const p of shared) err.write(`  ${p}\n`)
    return 1
  }
  const repoRoot = path.join(root, '..')
  if (fs.existsSync(path.join(repoRoot, 'package.json')) && fs.existsSync(path.join(repoRoot, 'bin', 'cli.js'))) {
    const problems = factsProblems(repoRoot)
    if (problems.length) {
      err.write(
        `brighttest skills --check: facts gate (${problems.length}); fix the text or run \`npm run skills:manifest\`:\n`,
      )
      for (const p of problems) err.write(`  ${p}\n`)
      return 1
    }
  }
  out.write('skills manifest is up to date\n')
  return 0
}

// ---- trigger collision check --------------------------------------

// skills: [{ name, fm }]. Returns a list of problem strings (empty = ok). Pure and offline.

module.exports = {
  SHARED_BEGIN,
  SHARED_END,
  syncSharedRules,
  sharedRulesProblems,
  renderSharedRules,
  generateManifest,
  checkManifest,
  check,
}
