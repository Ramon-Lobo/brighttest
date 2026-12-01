'use strict'
const path = require('path')
const { VERSION, parseFrontmatter, userError, escapeRe, listField } = require('./common')

// Agent registry: where each supported agent keeps its skills, always-on safety rules and (optionally)
// subagent definitions, plus the renderers those targets need. Pure data and string builders; no fs.

// ---- agent registry --------------------------------------------------------

function fileMarker(name) {
  return `<!-- brighttest skills:${name} v${VERSION} — managed by \`brighttest skills\`; edits are overwritten on update -->`
}
// Marker of the always-on safety block / file (one per target, not per skill).
function safetyMarker(version) {
  return `<!-- brighttest skills v${version} — managed by \`brighttest skills\`; edits are overwritten on update -->`
}
function plainRender(bundle, fm, name) {
  return fileMarker(name) + '\n\n' + bundle
}
function cursorSafetyRender(text, version) {
  return [
    '---',
    'description: brighttest rules that always apply (device lease, secrets, claims)',
    'alwaysApply: true',
    '---',
    safetyMarker(version),
    '',
    text.trim(),
    '',
  ].join('\n')
}
function plainSafetyRender(text, version) {
  return safetyMarker(version) + '\n\n' + text.trim() + '\n'
}

const AGENTS_DIR_SKILLS = (cwd) => path.join(cwd, '.agents', 'skills')
// skills: where the skills go. 'folder' = verbatim skill dir; 'flat' = one body-only doc per skill (refs copied to .agents/skills).
// safety: where the always-on rules go. 'block' = managed block `brighttest` (safety + skill index) in a shared file;
//         'file' = a brighttest-owned rule file (safety only).
const AGENTS = {
  claude: {
    label: 'Claude Code',
    skills: { kind: 'folder', dir: (cwd) => path.join(cwd, '.claude', 'skills') },
    safety: { kind: 'block', file: (cwd) => path.join(cwd, 'CLAUDE.md') },
    agents: {
      dir: (cwd) => path.join(cwd, '.claude', 'agents'),
      ext: '.md',
      render: (a, v) => renderClaudeAgent(a, v),
    },
  },
  agentskills: {
    label: 'Agent Skills',
    skills: { kind: 'folder', dir: (cwd, o) => path.resolve(cwd, (o && o.skillsDir) || '.agents/skills') },
    safety: { kind: 'block', file: (cwd) => path.join(cwd, 'AGENTS.md') },
  },
  cursor: {
    label: 'Cursor',
    skills: { kind: 'folder', dir: AGENTS_DIR_SKILLS },
    safety: {
      kind: 'file',
      file: (cwd) => path.join(cwd, '.cursor', 'rules', 'brighttest-safety.mdc'),
      render: cursorSafetyRender,
    },
    legacyFile: (cwd, n) => path.join(cwd, '.cursor', 'rules', `${n}.mdc`),
  },
  windsurf: {
    label: 'Windsurf',
    skills: {
      kind: 'flat',
      file: (cwd, n) => path.join(cwd, '.windsurf', 'rules', `${n}.md`),
      render: plainRender,
      refs: AGENTS_DIR_SKILLS,
    },
    safety: {
      kind: 'file',
      file: (cwd) => path.join(cwd, '.windsurf', 'rules', 'brighttest-safety.md'),
      render: plainSafetyRender,
    },
  },
  cline: {
    label: 'Cline',
    skills: {
      kind: 'flat',
      file: (cwd, n) => path.join(cwd, '.clinerules', `${n}.md`),
      render: plainRender,
      refs: AGENTS_DIR_SKILLS,
    },
    safety: {
      kind: 'file',
      file: (cwd) => path.join(cwd, '.clinerules', 'brighttest-safety.md'),
      render: plainSafetyRender,
    },
  },
  zed: {
    label: 'Zed',
    skills: { kind: 'folder', dir: AGENTS_DIR_SKILLS },
    safety: { kind: 'block', file: (cwd) => path.join(cwd, '.rules') },
  },
  agents: {
    label: 'AGENTS.md',
    skills: { kind: 'folder', dir: AGENTS_DIR_SKILLS },
    safety: { kind: 'block', file: (cwd) => path.join(cwd, 'AGENTS.md') },
  },
  copilot: {
    label: 'GitHub Copilot',
    skills: { kind: 'folder', dir: (cwd) => path.join(cwd, '.github', 'skills') },
    safety: { kind: 'block', file: (cwd) => path.join(cwd, '.github', 'copilot-instructions.md') },
    agents: {
      dir: (cwd) => path.join(cwd, '.github', 'agents'),
      ext: '.agent.md',
      render: (a, v) => renderCopilotAgent(a, v),
    },
  },
}
const ALIASES = { opencode: 'agents', codex: 'agents', hermes: 'agentskills' }
const ALL_AGENTS = Object.keys(AGENTS)
const SAFETY_MAX_BYTES = 6 * 1024 // bytes brighttest may add to any always-on file (design 3.3 rule c)

// ---- agent definitions (Claude subagents, `.claude/agents/<name>.md`) ----------------------------------------

// Ownership marker: the installer wrote this file. Placed right after the frontmatter (a subagent file must start
// with `---`). Uninstall and update act only on files that carry it for the same name.
function agentMarker(name, version) {
  return `<!-- brighttest agent:${name} v${version} — managed by \`brighttest skills\`; edits are overwritten on update -->`
}
function agentOwned(text, name) {
  return new RegExp('^<!-- brighttest agent:' + escapeRe(name) + ' v', 'm').test(text)
}

// Neutral source -> Claude subagent file: the same frontmatter minus `hosts` (not a Claude key), then the marker, then the body.
function renderClaudeAgent(a, version) {
  const m = a.text.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)
  if (!m) throw userError(`agent '${a.name}': missing frontmatter`)
  const fm = parseFrontmatter(a.text).fm
  if (!fm.description) throw userError(`agent '${a.name}': frontmatter needs a description`)
  const lines = m[1].split('\n').filter((l) => !/^hosts\s*:/.test(l))
  return ['---', ...lines, '---', agentMarker(a.name, version), '', m[2].trim(), ''].join('\n')
}

// Claude tool name -> GitHub Copilot tool alias. Copilot tool names are harness-specific and unknown names are ignored;
// the aliases below are NOT yet verified on a real Copilot install. Unmapped names pass through.
const COPILOT_TOOLS = {
  Read: 'read',
  Write: 'edit',
  Edit: 'edit',
  MultiEdit: 'edit',
  NotebookEdit: 'edit',
  Grep: 'search',
  Glob: 'search',
  Bash: 'execute',
  WebFetch: 'web',
  WebSearch: 'web',
}

// Neutral source -> Copilot custom agent (`.github/agents/<name>.agent.md`): name, description, mapped tools; `skills` and
// `hosts` are not Copilot keys and are dropped. Copilot cannot preload skills, so a listed `skills` value becomes a
// "load these skills first" line ahead of the unchanged body.
function renderCopilotAgent(a, version) {
  const m = a.text.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)
  if (!m) throw userError(`agent '${a.name}': missing frontmatter`)
  const fm = parseFrontmatter(a.text).fm
  if (!fm.description) throw userError(`agent '${a.name}': frontmatter needs a description`)
  // Only single-line name/description values are copied; a block scalar (`>` or `|`) would be cut to its first line.
  if (/^(name|description)\s*:\s*[>|][+-]?\s*$/m.test(m[1]))
    throw userError(`agent '${a.name}': name and description must be single-line values`)
  const lines = m[1].split('\n').filter((l) => /^(name|description)\s*:/.test(l))
  if (fm.tools) {
    const tools = [...new Set(listField(fm.tools).map((t) => COPILOT_TOOLS[t] || t))]
    lines.push(`tools: [${tools.join(', ')}]`)
  }
  const skills = fm.skills ? [...new Set(listField(fm.skills))] : []
  const pre = skills.length
    ? `Before anything else, load these skills (Copilot does not preload them): ${skills.join(', ')}. Where this agent says a "preloaded" skill, it means one of these.\n\n`
    : ''
  return ['---', ...lines, '---', agentMarker(a.name, version), '', pre + m[2].trim(), ''].join('\n')
}

module.exports = {
  AGENTS,
  ALIASES,
  ALL_AGENTS,
  SAFETY_MAX_BYTES,
  fileMarker,
  safetyMarker,
  agentMarker,
  agentOwned,
  renderClaudeAgent,
  renderCopilotAgent,
}
