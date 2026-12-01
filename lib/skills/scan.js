'use strict'
const fs = require('fs')
const path = require('path')
const { parseFrontmatter, listField } = require('./common')
const { ALL_AGENTS } = require('./registry')

// Reads skills/ (skill folders and agent definitions) into the in-memory shape the manifest, the facts gate
// and the installer share.

// Same shape scripts/gen-skills-manifest.js writes; built in memory only.
function walkMd(dir, base) {
  let out = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${e.name}` : e.name
    if (e.isDirectory()) out = out.concat(walkMd(path.join(dir, e.name), rel))
    else if (e.name.endsWith('.md')) out.push(rel)
  }
  return out
}

const AGENT_HOSTS = ALL_AGENTS // an agent file's `hosts` must name install targets

// Agents (skills/_agents/<name>.md): frontmatter name, hosts, skills. Validated here so the generator fails loudly.
function readAgents(root, skillNames) {
  const dir = path.join(root, '_agents')
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const f of fs
    .readdirSync(dir)
    .filter((x) => x.endsWith('.md'))
    .sort()) {
    const { fm } = parseFrontmatter(fs.readFileSync(path.join(dir, f), 'utf8'))
    const name = f.replace(/\.md$/, '')
    const skills = listField(fm.skills)
    const hosts = fm.hosts ? listField(fm.hosts) : ['claude']
    for (const sk of skills)
      if (!skillNames.includes(sk)) throw new Error(`agent '${name}' names unknown skill '${sk}'`)
    for (const h of hosts)
      if (!AGENT_HOSTS.includes(h))
        throw new Error(`agent '${name}' has unknown host '${h}' (expected: ${AGENT_HOSTS.join(', ')})`)
    out.push({ name, file: `_agents/${f}`, hosts, skills })
  }
  return out
}

// brighttest-skills/v2. Throws on an agent that names an unknown skill or host.
function scanSkills(root) {
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, 'SKILL.md')))
    .map((d) => ({ name: d.name, files: walkMd(path.join(root, d.name), '').sort() }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

// ---- shared hard-rules block -----------------------------------
// The device hard rules repeat in several SKILL.md files. ONE source, skills/_shared/device-rules.md, is rendered into every

module.exports = { readAgents, scanSkills }
