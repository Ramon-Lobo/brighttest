'use strict'
const fs = require('fs')
const path = require('path')
const { SKILLS_DIR, parseFrontmatter } = require('./skills/common')
const { palette } = require('./reporter')
const { SAFETY_MAX_BYTES, ALL_AGENTS } = require('./skills/registry')
const installer = require('./skills/installer')
const manifest = require('./skills/manifest')
const facts = require('./skills/facts')
const { install, update, exportSkill, list, uninstall } = installer
const { check } = manifest

// `brighttest skills` — install / export / update / list / uninstall AI-agent teaching material ("skills")
// into a project. Skills follow the open Agent Skills format (agentskills.io): a folder with a SKILL.md
// (name + description frontmatter) plus references/. ONE canonical source is adapted to each agent's
// convention. Core fs/path + global fetch only (Node 22+); no dependencies.
//
// This file is the public facade. The work lives in lib/skills/: installer.js (install, update, list,
// uninstall), manifest.js (manifest generator and drift check), facts.js (snippet validation and the facts
// gate), registry.js (per-agent targets) and common.js (shared helpers).

async function run(cfg, opts) {
  const c = palette(!!process.stdout.isTTY)
  if (opts.check) return check(SKILLS_DIR)
  if (!fs.existsSync(path.join(SKILLS_DIR, 'manifest.json'))) {
    process.stderr.write('  ' + c.red('brighttest skills: bundled skill assets are missing (packaging bug).') + '\n')
    return 1
  }
  try {
    switch (opts.skillsAction) {
      case 'export':
        return exportSkill(opts, c)
      case 'update':
        return await update(opts, c)
      case 'list':
        return list(opts, c)
      case 'uninstall':
        return uninstall(opts, c)
      default:
        return install(opts, c)
    }
  } catch (e) {
    process.stderr.write('  ' + c.red('brighttest skills: ' + e.message) + '\n')
    return 1
  }
}

module.exports = {
  SAFETY_MAX_BYTES,
  ALL_AGENTS,
  parseFrontmatter,
  run,
  SHARED_BEGIN: manifest.SHARED_BEGIN,
  SHARED_END: manifest.SHARED_END,
  syncSharedRules: manifest.syncSharedRules,
  sharedRulesProblems: manifest.sharedRulesProblems,
  renderSharedRules: manifest.renderSharedRules,
  check,
  checkManifest: manifest.checkManifest,
  generateManifest: manifest.generateManifest,
  writeFilesTo: installer.writeFilesTo,
  validRelFile: installer.validRelFile,
  detectAgents: installer.detectAgents,
  resolveTargets: installer.resolveTargets,
  loadLocalSkills: installer.loadLocalSkills,
  buildBundle: installer.buildBundle,
  upsertBlock: installer.upsertBlock,
  collisionCheck: facts.collisionCheck,
  extractSnippets: facts.extractSnippets,
  validateSnippet: facts.validateSnippet,
  validateSkillSnippets: facts.validateSkillSnippets,
  knownCliFlags: facts.knownCliFlags,
  checkShell: facts.checkShell,
  scrapeSubcommands: facts.scrapeSubcommands,
  collectFacts: facts.collectFacts,
  renderFacts: facts.renderFacts,
  claimProblems: facts.claimProblems,
  factsProblems: facts.factsProblems,
  FACTS_SCHEMA: facts.FACTS_SCHEMA,
}
