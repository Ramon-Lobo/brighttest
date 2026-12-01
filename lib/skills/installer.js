'use strict'
const fs = require('fs')
const path = require('path')
const { palette } = require('../reporter')
const {
  SKILLS_DIR,
  VERSION,
  parseFrontmatter,
  rel,
  userError,
  escapeRe,
  safetyText,
  sortDeep,
  countLines,
} = require('./common')
const { ALWAYS_ON_MAX } = require('./facts')
const {
  AGENTS,
  ALIASES,
  ALL_AGENTS,
  SAFETY_MAX_BYTES,
  fileMarker,
  safetyMarker,
  agentMarker,
  agentOwned,
  renderClaudeAgent,
} = require('./registry')
const { readAgents, scanSkills } = require('./scan')
const { check } = require('./manifest')

// Installer: loads skills (local or remote), adapts them to each agent's convention and writes, updates,
// lists and removes them in a project.

const RAW = 'https://raw.githubusercontent.com/Ramon-Lobo/brighttest'

function detectAgents(cwd) {
  const has = (p) => fs.existsSync(path.join(cwd, p))
  const found = []
  if (has('.claude') || has('CLAUDE.md')) found.push('claude')
  if (has('.agents') || has('.agent')) found.push('agentskills')
  if (has('.cursor')) found.push('cursor')
  if (has('.windsurf') || has('.windsurfrules')) found.push('windsurf')
  if (has('.clinerules')) found.push('cline')
  if (has('.rules')) found.push('zed')
  if (has('AGENTS.md') || has('opencode.json') || has('opencode.jsonc')) found.push('agents')
  if (has('.github')) found.push('copilot')
  return [...new Set(found)]
}

function resolveTargets(opts, cwd) {
  if (opts.agent) {
    const raw = opts.agent.toLowerCase()
    if (raw === 'all') return ALL_AGENTS.slice()
    const key = ALIASES[raw] || raw
    if (!AGENTS[key]) {
      throw userError(
        `unknown agent '${opts.agent}' — expected: ${ALL_AGENTS.concat(Object.keys(ALIASES)).join(', ')}, all`,
      )
    }
    return [key]
  }
  return detectAgents(cwd)
}

// ---- skill source (local disk or remote GitHub) ----------------------------

function localManifest() {
  return JSON.parse(fs.readFileSync(path.join(SKILLS_DIR, 'manifest.json'), 'utf8'))
}

function loadLocalSkills(only) {
  const man = localManifest()
  validateManifestEntries(man, 'skills/manifest.json')
  let entries = man.skills
  if (only) {
    entries = entries.filter((s) => s.name === only)
    if (!entries.length) throw userError(`unknown skill '${only}'`)
  }
  return entries.map((s) => {
    const files = {}
    for (const f of s.files) files[f] = fs.readFileSync(path.join(SKILLS_DIR, s.name, f), 'utf8')
    return { name: s.name, files }
  })
}

// Always-on safety text named by a v2 manifest, or null (v1 manifest: no always-on).
function loadLocalSafety() {
  const man = localManifest()
  if (!man.alwaysOn || !man.alwaysOn.file) return null
  validateManifestEntries(man, 'skills/manifest.json')
  return validateSafetyText(
    fs.readFileSync(path.join(SKILLS_DIR, man.alwaysOn.file), 'utf8'),
    'skills/_always-on/safety.md',
  )
}

// Neutral agent definitions (skills/_agents/<name>.md): [{ name, text, hosts }]; installBundle renders each for the
// targets named in its `hosts` (default claude).
// `root` overrides the skills folder (tests); then the folder is scanned, otherwise the bundled manifest decides.
function loadLocalAgents(root) {
  const base = root || SKILLS_DIR
  const man = root
    ? {
        agents: readAgents(
          base,
          scanSkills(SKILLS_DIR).map((s) => s.name),
        ),
      }
    : localManifest()
  return (man.agents || []).map((a) => {
    if (!SKILL_NAME_RE.test(a.name) || !validRelFile(a.file))
      throw userError(`invalid agent entry ${JSON.stringify(a.name)}`)
    return { name: a.name, hosts: a.hosts || ['claude'], text: fs.readFileSync(path.join(base, a.file), 'utf8') }
  })
}

async function fetchText(url) {
  const r = await fetch(url)
  if (!r.ok) throw userError(`fetch failed (${r.status}) for ${url}`)
  return r.text()
}

async function loadRemoteSkills(ref, only) {
  const base = `${RAW}/${ref}/skills`
  let man
  try {
    man = JSON.parse(await fetchText(`${base}/manifest.json`))
  } catch (e) {
    throw userError(`could not read the skills manifest at ref '${ref}'. Is the ref correct and pushed? (${e.message})`)
  }
  validateManifestEntries(man, `manifest at ref '${ref}'`)
  let entries = man.skills || []
  if (only) {
    entries = entries.filter((s) => s.name === only)
    if (!entries.length) throw userError(`skill '${only}' not found at ref '${ref}'`)
  }
  const payloads = []
  for (const s of entries) {
    const files = {}
    for (const f of s.files) files[f] = await fetchText(`${base}/${s.name}/${f}`)
    payloads.push({ name: s.name, files })
  }
  let remoteVersion = ref
  try {
    remoteVersion = JSON.parse(await fetchText(`${RAW}/${ref}/package.json`)).version || ref
  } catch (e) {
    /* keep ref */
  }
  // v1 manifest (no `schema: .../v2`, no alwaysOn): skills only. v2: also the always-on safety text.
  const v2 = man.schema === 'brighttest-skills/v2' && man.alwaysOn && man.alwaysOn.file
  const safety = v2
    ? validateSafetyText(await fetchText(`${base}/${SAFETY_FILE}`), `safety text at ref '${ref}'`)
    : null
  const agents = []
  if (v2) {
    for (const a of man.agents || []) {
      agents.push({ name: a.name, hosts: a.hosts || ['claude'], text: await fetchText(`${base}/${a.file}`) })
    }
  }
  return { payloads, remoteVersion, safety, agents, manifestSchema: man.schema || 'brighttest-skills/v1' }
}

// ---- content transforms ----------------------------------------------------

function demoteHeadings(md) {
  return md
    .split('\n')
    .map((l) => (/^#{1,5} /.test(l) ? '#' + l : l))
    .join('\n')
}

// Flatten a skill (SKILL.md + references/*) into one self-contained markdown doc for single-file agents.
function buildBundle(payload) {
  const { fm, body } = parseFrontmatter(payload.files['SKILL.md'])
  let head = body
  const cut = head.search(/\n#+\s+Reference files\b/)
  if (cut !== -1) head = head.slice(0, cut)
  head = head.trim()
  const refPaths = Object.keys(payload.files)
    .filter((f) => f !== 'SKILL.md')
    .sort()
  const sections = refPaths.map((f) => demoteHeadings(payload.files[f]).trim())
  return { fm, bundle: [head, ...sections].join('\n\n---\n\n') + '\n' }
}

// ---- fs helpers ------------------------------------------------------------

// ---- input validation (a --ref manifest is untrusted) ----

const SKILL_NAME_RE = /^[a-z0-9-]+$/
const SAFETY_FILE = '_always-on/safety.md'

// A relative path inside a skill folder: no absolute path, drive letter, backslash, NUL or `..` segment.
function validRelFile(f) {
  if (typeof f !== 'string' || !f || f.includes('\0') || f.includes('\\')) return false
  if (f.startsWith('/') || /^[A-Za-z]:/.test(f)) return false
  // Windows drops a trailing dot or space from a name, so `a.` and `a ` would alias `a`.
  return f.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..' && !/[. ]$/.test(seg))
}

function validateManifestEntries(man, where) {
  for (const s of man.skills || []) {
    if (!s || typeof s.name !== 'string' || !SKILL_NAME_RE.test(s.name))
      throw userError(`${where}: invalid skill name ${JSON.stringify(s && s.name)} (expected [a-z0-9-]+)`)
    if (!Array.isArray(s.files) || !s.files.every(validRelFile))
      throw userError(`${where}: skill '${s.name}' lists an unsafe file path`)
  }
  for (const a of man.agents || []) {
    if (!a || typeof a.name !== 'string' || !SKILL_NAME_RE.test(a.name))
      throw userError(`${where}: invalid agent name ${JSON.stringify(a && a.name)} (expected [a-z0-9-]+)`)
    if (!validRelFile(a.file) || !/^_agents\/[^/]+\.md$/.test(a.file))
      throw userError(`${where}: agent '${a.name}' lists an unsafe file path`)
  }
  if (man.alwaysOn && man.alwaysOn.file !== SAFETY_FILE)
    throw userError(`${where}: alwaysOn.file must be ${SAFETY_FILE}`)
}

function validateSafetyText(text, where) {
  if (/<!--\s*(BEGIN|END)\s+brighttest\b/i.test(text))
    throw userError(`${where}: safety text contains brighttest block markers`)
  if (countLines(text) > ALWAYS_ON_MAX) throw userError(`${where}: safety text is over ${ALWAYS_ON_MAX} lines`)
  if (Buffer.byteLength(text) > SAFETY_MAX_BYTES)
    throw userError(`${where}: safety text is over ${SAFETY_MAX_BYTES} bytes`)
  return text
}

// ---- fs helpers ------------------------------------------------------------

// `rel` resolved under `base`; throws when it would land outside.
function safeJoin(base, relPath) {
  const dest = path.resolve(base, relPath)
  const r = path.relative(path.resolve(base), dest)
  if (!r || r.startsWith('..') || path.isAbsolute(r)) throw userError(`refusing to write outside ${base}: ${relPath}`)
  return dest
}

// Delete guard: a path is removed only when it resolves strictly inside `root` (lexically and through symlinks
// in its parent). Anything else is refused with a user error.
function removeInside(root, target, rmOpts) {
  const base = path.resolve(root)
  const dest = path.resolve(target)
  const r = path.relative(base, dest)
  if (!r || r.startsWith('..') || path.isAbsolute(r)) throw userError(`refusing to delete outside ${base}: ${dest}`)
  try {
    const real = path.join(fs.realpathSync(path.dirname(dest)), path.basename(dest))
    const rr = path.relative(fs.realpathSync(base), real)
    if (!rr || rr.startsWith('..') || path.isAbsolute(rr))
      throw userError(`refusing to delete outside ${base}: ${dest}`)
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  fs.rmSync(dest, rmOpts)
}

// Refuse a write whose path is inside the project lexically but resolves (through a symlink) outside it.
function assertNoEscape(root, target) {
  const lex = path.relative(path.resolve(root), path.resolve(target))
  if (lex.startsWith('..') || path.isAbsolute(lex)) return // explicit location outside the project (e.g. --skills-dir): the user's choice
  let probe = path.resolve(target)
  while (!fs.existsSync(probe)) {
    const up = path.dirname(probe)
    if (up === probe) return
    probe = up
  }
  const r = path.relative(fs.realpathSync(root), fs.realpathSync(probe))
  if (r.startsWith('..') || path.isAbsolute(r))
    throw userError(
      `refusing to write through a symlink that resolves outside the project: ${lex.split(path.sep).join('/')}`,
    )
}

// Rename can fail briefly on Windows (EPERM/EBUSY: antivirus, an editor or indexer holds the file). Retry a few
// times with a short backoff; when it still fails, say it is transient rather than blaming file permissions.
const RENAME_RETRIES = 5
function sleepMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch (e) {
    /* no wait available: retry at once */
  }
}
function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fs.renameSync(from, to)
    } catch (e) {
      if (process.platform !== 'win32' || (e.code !== 'EPERM' && e.code !== 'EBUSY')) throw e
      if (attempt >= RENAME_RETRIES) {
        const err = new Error(
          `${path.basename(to)} could not be replaced (${e.code}, still busy after ${RENAME_RETRIES} retries); another program may have it open: close it and re-run`,
        )
        err.code = e.code
        err.transient = true
        throw err
      }
      sleepMs(10 * 2 ** attempt)
    }
  }
}

// Temp file + rename in the same dir; keeps the mode; never replaces a read-only file or a symlink itself,
// and refuses a dangling symlink (writing would silently swap the link for a regular file).
function atomicWrite(file, content, root) {
  if (root) assertNoEscape(root, file)
  let target = file,
    mode = null,
    st = null
  try {
    st = fs.lstatSync(file)
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  if (st) {
    if (st.isSymbolicLink()) {
      try {
        target = fs.realpathSync(file)
      } catch (e) {
        throw userError(
          `${path.basename(file)} is a symlink whose target does not exist; refusing to replace it with a regular file (fix or remove the link)`,
        )
      }
    }
    mode = fs.statSync(target).mode & 0o777
    try {
      fs.accessSync(target, fs.constants.W_OK)
    } catch (e) {
      const err = new Error(`${path.basename(file)} is read-only`)
      err.code = 'EACCES'
      throw err
    }
  }
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmp = `${target}.bt-tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  try {
    fs.writeFileSync(tmp, content)
    if (mode != null) fs.chmodSync(tmp, mode)
    renameWithRetry(tmp, target)
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch (e2) {
      /* best effort */
    }
    throw e
  }
}

function writeFilesTo(destDir, files, root) {
  for (const [relPath, content] of Object.entries(files)) {
    atomicWrite(safeJoin(destDir, relPath), content, root)
  }
}

function isNonEmptyDir(p) {
  try {
    return fs.statSync(p).isDirectory() && fs.readdirSync(p).length > 0
  } catch (e) {
    return false
  }
}

function oldVersionIn(text, name) {
  const m = text.match(new RegExp('brighttest skills:' + escapeRe(name) + ' v([\\d.]+)'))
  return m ? m[1] : null
}
function versionNote(oldV) {
  return oldV && oldV !== VERSION ? `v${oldV} → v${VERSION}` : null
}

// ---- managed block `brighttest` (safety + skill index) -------------------------

const BLOCK_BEGIN = '<!-- BEGIN brighttest -->'
const BLOCK_END = '<!-- END brighttest -->'

function detectEol(text) {
  const crlf = (text.match(/\r\n/g) || []).length
  const lf = (text.match(/\n/g) || []).length - crlf
  return crlf > lf ? '\r\n' : '\n'
}
const toEol = (text, eol) => text.replace(/\r\n/g, '\n').split('\n').join(eol)
// Locate one managed block (marker lines outside code fences). Returns null when absent; throws a clear error when
// the markers are unbalanced, out of order or duplicated. { index, length, lead, trail } include adjoining line breaks.
function findBlock(text, begin, end, file) {
  const begins = [],
    ends = []
  let pos = 0,
    fence = null
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '')
    const f = line.match(/^ {0,3}(`{3,}|~{3,})/)
    if (f) {
      if (!fence) fence = { ch: f[1][0], len: f[1].length }
      else if (f[1][0] === fence.ch && f[1].length >= fence.len && line.trim() === f[1]) fence = null
    } else if (!fence) {
      if (line.trimEnd() === begin) begins.push({ start: pos, stop: pos + line.trimEnd().length })
      else if (line.trimEnd() === end) ends.push({ start: pos, stop: pos + line.trimEnd().length })
    }
    pos += raw.length + 1
  }
  const name = path.basename(file || 'file')
  const bad = (why) =>
    userError(`${name}: managed block ${begin} is malformed (${why}); fix the file by hand, nothing was changed`)
  if (!begins.length && !ends.length) return null
  if (begins.length > 1 || ends.length > 1) throw bad('duplicate BEGIN/END markers')
  if (!begins.length || !ends.length) throw bad(begins.length ? 'BEGIN without END' : 'END without BEGIN')
  if (ends[0].start < begins[0].start) throw bad('END before BEGIN')
  let start = begins[0].start,
    stop = ends[0].stop
  const lead = start > 0 ? (text.slice(Math.max(0, start - 2), start) === '\r\n' ? '\r\n' : '\n') : ''
  start -= lead.length
  const trail = text.startsWith('\r\n', stop) ? '\r\n' : text.startsWith('\n', stop) ? '\n' : ''
  return { index: start, length: stop + trail.length - start, lead, trail }
}

// Create / update the one `brighttest` block in a shared file. Merge, never overwrite: everything outside
// the block is preserved byte for byte (CRLF files stay CRLF). Returns { action, note? }.
function upsertBlock(file, inner, version, root) {
  const body = `${BLOCK_BEGIN}\n${safetyMarker(version)}\n${inner.trim()}\n${BLOCK_END}`
  if (!fs.existsSync(file)) {
    atomicWrite(file, body + '\n', root)
    return { action: 'created' }
  }
  const cur = fs.readFileSync(file, 'utf8')
  const eol = detectEol(cur)
  const block = toEol(body, eol)
  const m = findBlock(cur, BLOCK_BEGIN, BLOCK_END, file)
  let next,
    note = null
  if (m) {
    note = versionNote(oldBlockVersion(cur))
    next = cur.slice(0, m.index) + m.lead + block + m.trail + cur.slice(m.index + m.length)
  } else if (cur === '') {
    next = block + eol
  } else {
    // keep the user's bytes exactly: a file ending in a line break gets a blank line + block + break; one without gets break + block
    next = /\n$/.test(cur) ? cur + eol + block + eol : cur + eol + block
    note = 'appended block (existing content preserved)'
  }
  if (next === cur) return { action: 'unchanged' }
  atomicWrite(file, next, root)
  return { action: 'updated', note }
}

// Remove a managed block (given its markers). A block we appended at the end takes its separator with it, so the
// file returns to its original bytes. A file left empty is kept (never deleted). Returns true when removed.
function removeBlockText(file, begin, end, root) {
  if (!fs.existsSync(file)) return false
  const cur = fs.readFileSync(file, 'utf8')
  const m = findBlock(cur, begin, end, file)
  if (!m) return false
  const pre = cur.slice(0, m.index),
    post = cur.slice(m.index + m.length)
  // Keep one separator between the text before and after, never two: a blank line on either side of the block
  // already is that separator.
  const eolAt = /^(\r\n|\n)/.exec(post)
  let mid = m.lead && m.trail ? m.lead : '',
    rest = post
  if (eolAt && post !== '') {
    if (!m.lead) rest = post.slice(eolAt[0].length)
    else if (/\n$/.test(pre)) mid = ''
  }
  const next = post === '' ? pre : pre + mid + rest
  atomicWrite(file, next, root)
  return true
}

function oldBlockVersion(text) {
  const m = text.match(/brighttest skills v([\w.-]+)/)
  return m ? m[1] : null
}

// Legacy per-skill blocks `<!-- BEGIN brighttest:<skill> -->` that carry our marker. Returns their skill names.
function legacyBlockNames(text) {
  const out = []
  let fence = null
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''))
  lines.forEach((line, i) => {
    const f = line.match(/^ {0,3}(`{3,}|~{3,})/)
    if (f) {
      if (!fence) fence = { ch: f[1][0], len: f[1].length }
      else if (f[1][0] === fence.ch && f[1].length >= fence.len && line.trim() === f[1]) fence = null
      return
    }
    if (fence) return
    const m = line.trimEnd().match(/^<!-- BEGIN brighttest:([a-z0-9-]+) -->$/)
    if (m && (lines[i + 1] || '').startsWith(`<!-- brighttest skills:${m[1]} v`)) out.push(m[1])
  })
  return out
}

function skillIndex(payloads, dirRel) {
  const lines = [
    `Installed brighttest skills (full text in \`${dirRel}/<name>/SKILL.md\`; load one when its description matches):`,
  ]
  for (const p of payloads) {
    const d = (parseFrontmatter(p.files['SKILL.md']).fm.description || '').replace(/\s+/g, ' ')
    lines.push(`- ${p.name}: ${d.length > 90 ? d.slice(0, 87).replace(/\s+\S*$/, '') + '...' : d}`)
  }
  return lines.join('\n')
}

// ---- per-skill writer / remover -------------------------------------------

function refsNote(cwd, a, name) {
  const dir = path.join(a.skills.refs(cwd), name, 'references')
  return rel(cwd, dir).split(path.sep).join('/')
}

function writeSkillToAgent(cwd, agentKey, payload, opts) {
  const a = AGENTS[agentKey]
  const s = a.skills
  if (!SKILL_NAME_RE.test(payload.name)) throw userError(`invalid skill name ${JSON.stringify(payload.name)}`)
  if (s.kind === 'folder') {
    const dest = safeJoin(s.dir(cwd, opts), payload.name)
    const skillFile = path.join(dest, 'SKILL.md')
    let action = 'created'
    if (fs.existsSync(skillFile)) {
      const ours = fs.readFileSync(skillFile, 'utf8').includes(`name: ${payload.name}`)
      if (!ours && !opts.force)
        return {
          agent: agentKey,
          skill: payload.name,
          path: rel(cwd, dest),
          action: 'skipped',
          note: 'exists and not brighttest-owned — use --force',
        }
      action = 'updated'
    }
    writeFilesTo(dest, payload.files, cwd)
    return { agent: agentKey, skill: payload.name, path: rel(cwd, dest), action }
  }
  // flat: SKILL.md body only; references go to <.agents/skills>/<n>/references/ and are linked by path.
  const { fm, body } = parseFrontmatter(payload.files['SKILL.md'])
  let head = body
  const cut = head.search(/\n#+\s+Reference files\b/)
  if (cut !== -1) head = head.slice(0, cut)
  const refPaths = Object.keys(payload.files)
    .filter((f) => f !== 'SKILL.md')
    .sort()
  let text = head.trim()
  if (refPaths.length) {
    text +=
      `\n\n## References\n\nRead these when you need the detail (paths from the project root):\n\n` +
      refPaths.map((f) => `- ${refsNote(cwd, a, payload.name).replace(/references$/, '')}${f}`).join('\n')
  }
  const dest = s.file(cwd, payload.name)
  let action = 'created',
    note = null
  if (fs.existsSync(dest)) {
    const cur = fs.readFileSync(dest, 'utf8')
    const ours = cur.includes(`brighttest skills:${payload.name}`)
    if (!ours && !opts.force)
      return {
        agent: agentKey,
        skill: payload.name,
        path: rel(cwd, dest),
        action: 'skipped',
        note: 'exists and not brighttest-owned — use --force',
      }
    action = 'updated'
    note = versionNote(oldVersionIn(cur, payload.name))
  }
  atomicWrite(dest, s.render(text + '\n', fm, payload.name), cwd)
  const skipped = []
  for (const f of refPaths) {
    const rf = safeJoin(path.join(s.refs(cwd), payload.name), f)
    const content = payload.files[f]
    if (fs.existsSync(rf)) {
      const cur = fs.readFileSync(rf, 'utf8')
      if (!cur.includes(`brighttest skills:${payload.name}`)) {
        if (cur === content || cur === content.replace(/\r?\n/g, '\r\n')) continue // identical copy from a folder install: leave it
        if (!opts.force) {
          skipped.push(f)
          continue
        }
      }
    }
    atomicWrite(rf, `${fileMarker(payload.name)}\n\n${content}`, cwd)
  }
  if (skipped.length)
    note = [note, `kept ${skipped.length} reference file(s) not brighttest-owned — use --force`]
      .filter(Boolean)
      .join('; ')
  return { agent: agentKey, skill: payload.name, path: rel(cwd, dest), action, note }
}

function removeSkillFromAgent(cwd, agentKey, name, opts) {
  const a = AGENTS[agentKey]
  if (!SKILL_NAME_RE.test(name)) throw userError(`invalid skill name ${JSON.stringify(name)}`)
  const s = a.skills
  if (s.kind === 'folder') {
    const dest = path.join(s.dir(cwd, opts), name)
    if (!fs.existsSync(dest)) return { agent: agentKey, skill: name, path: rel(cwd, dest), action: 'absent' }
    const ours =
      fs.existsSync(path.join(dest, 'SKILL.md')) &&
      fs.readFileSync(path.join(dest, 'SKILL.md'), 'utf8').includes(`name: ${name}`)
    if (!ours && !opts.force)
      return {
        agent: agentKey,
        skill: name,
        path: rel(cwd, dest),
        action: 'skipped',
        note: 'not brighttest-owned — use --force',
      }
    removeInside(s.dir(cwd, opts), dest, { recursive: true, force: true })
    return { agent: agentKey, skill: name, path: rel(cwd, dest), action: 'removed' }
  }
  const dest = s.file(cwd, name)
  if (!fs.existsSync(dest)) return { agent: agentKey, skill: name, path: rel(cwd, dest), action: 'absent' }
  const ours = fs.readFileSync(dest, 'utf8').includes(`brighttest skills:${name}`)
  if (!ours && !opts.force)
    return {
      agent: agentKey,
      skill: name,
      path: rel(cwd, dest),
      action: 'skipped',
      note: 'not brighttest-owned — use --force',
    }
  removeInside(path.dirname(dest), dest, { force: true })
  removeOwnedRefs(cwd, a, name)
  return { agent: agentKey, skill: name, path: rel(cwd, dest), action: 'removed' }
}

// Reference copies written by a flat target carry our marker; only those are removed (empty dirs are pruned).
function removeOwnedRefs(cwd, a, name) {
  const root = path.join(a.skills.refs(cwd), name, 'references')
  if (!fs.existsSync(root)) return
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) {
        walk(p)
        if (!fs.readdirSync(p).length) fs.rmdirSync(p)
      } else if (fs.readFileSync(p, 'utf8').includes(`brighttest skills:${name}`))
        removeInside(root, p, { force: true })
    }
  }
  walk(root)
  for (const d of [root, path.join(a.skills.refs(cwd), name)]) {
    try {
      if (!fs.readdirSync(d).length) fs.rmdirSync(d)
    } catch (e) {
      /* not empty or gone */
    }
  }
}

function writeAgentToTarget(cwd, agentKey, agent, version) {
  const dest = path.join(AGENTS[agentKey].agents.dir(cwd), `${agent.name}${AGENTS[agentKey].agents.ext}`)
  const base = { agent: agentKey, skill: `agent:${agent.name}`, path: rel(cwd, dest) }
  const out = AGENTS[agentKey].agents.render(agent, version)
  if (fs.existsSync(dest)) {
    const cur = fs.readFileSync(dest, 'utf8')
    // never overwrite a user's file, --force included: it is theirs, not ours
    if (!agentOwned(cur, agent.name))
      return { ...base, action: 'skipped', note: 'exists and not brighttest-owned (--force does not apply to agents)' }
    if (cur === out) return { ...base, action: 'unchanged' }
    atomicWrite(dest, out, cwd)
    const old = cur.match(new RegExp('brighttest agent:' + escapeRe(agent.name) + ' v([\\w.-]+) '))
    return { ...base, action: 'updated', note: versionNote(old && old[1]) }
  }
  atomicWrite(dest, out, cwd)
  return { ...base, action: 'created' }
}

// Remove every marked file in the target's agents dir (also agents no longer shipped), then the dir if it is empty.
function removeAgentsFromTarget(cwd, agentKey) {
  const dir = AGENTS[agentKey].agents.dir(cwd)
  const ext = AGENTS[agentKey].agents.ext
  const records = []
  let entries = []
  try {
    entries = fs.readdirSync(dir).sort()
  } catch (e) {
    return records
  }
  for (const e of entries) {
    const n = e.endsWith(ext) ? e.slice(0, -ext.length) : ''
    const f = path.join(dir, e)
    if (!n || !SKILL_NAME_RE.test(n)) continue
    let st
    try {
      st = fs.lstatSync(f)
    } catch (err) {
      continue
    }
    if (!st.isFile()) continue
    if (agentOwned(fs.readFileSync(f, 'utf8'), n)) {
      removeInside(dir, f, { force: true })
      records.push({ agent: agentKey, skill: `agent:${n}`, path: rel(cwd, f), action: 'removed' })
    }
  }
  try {
    if (!fs.readdirSync(dir).length) fs.rmdirSync(dir)
  } catch (e) {
    /* not empty or gone */
  }
  return records
}

// ---- always-on safety (block or file) + migration ------------------------------------------------------------

function safetyRel(cwd, a) {
  return rel(cwd, a.safety.file(cwd))
}

/** @param {{ cwd: string, agentKey: string, payloads: *, safety: *, version: string, opts: object }} o */
function writeSafety({ cwd, agentKey, payloads, safety, version, opts }) {
  const a = AGENTS[agentKey]
  const f = a.safety.file(cwd)
  const base = { agent: agentKey, skill: 'safety', path: safetyRel(cwd, a) }
  const text = safetyText(safety, version)
  if (a.safety.kind === 'file') {
    const out = a.safety.render(text, version)
    if (Buffer.byteLength(out) > SAFETY_MAX_BYTES)
      return { ...base, action: 'failed', note: `safety file would exceed ${SAFETY_MAX_BYTES} bytes` }
    if (fs.existsSync(f)) {
      const cur = fs.readFileSync(f, 'utf8')
      if (!/brighttest skills v[\w.-]+ /.test(cur) && !opts.force)
        return { ...base, action: 'skipped', note: 'exists and not brighttest-owned — use --force' }
      if (cur === out) return { ...base, action: 'unchanged' }
      atomicWrite(f, out, cwd)
      return { ...base, action: 'updated', note: versionNote(oldBlockVersion(cur)) }
    }
    atomicWrite(f, out, cwd)
    return { ...base, action: 'created' }
  }
  const dirRel = rel(cwd, a.skills.dir(cwd, opts)).split(path.sep).join('/')
  const inner = text + '\n\n' + skillIndex(payloads, dirRel)
  if (Buffer.byteLength(inner) > SAFETY_MAX_BYTES)
    return { ...base, action: 'failed', note: `block would exceed ${SAFETY_MAX_BYTES} bytes` }
  return { ...base, ...upsertBlock(f, inner, version, cwd) }
}

// brighttest-owned flattened files (`<dir>/<skill>.mdc` carrying our marker) left by the v1 installer. `names` =
// the skills of this run; null = every file that carries our marker, including skills no longer in the manifest.
function legacyFiles(cwd, a, names) {
  if (!a.legacyFile) return []
  const out = []
  const owned = (f, n) => {
    try {
      return (
        fs.statSync(f).isFile() &&
        new RegExp('^<!-- brighttest skills:' + escapeRe(n) + ' v', 'm').test(fs.readFileSync(f, 'utf8'))
      )
    } catch (e) {
      return false
    }
  }
  if (names) {
    for (const n of names) {
      const f = a.legacyFile(cwd, n)
      if (owned(f, n)) out.push({ name: n, file: f })
    }
    return out
  }
  const ext = path.extname(a.legacyFile(cwd, 'x'))
  const dir = path.dirname(a.legacyFile(cwd, 'x'))
  let entries = []
  try {
    entries = fs.readdirSync(dir)
  } catch (e) {
    return out
  }
  for (const e of entries.sort()) {
    const n = path.basename(e, ext)
    if (e.endsWith(ext) && SKILL_NAME_RE.test(n) && owned(path.join(dir, e), n))
      out.push({ name: n, file: path.join(dir, e) })
  }
  return out
}

// Legacy per-skill blocks and brighttest-owned flattened files for targets that moved to folders.
// `names` = the skills of this run (a `--skill X` run leaves other legacy blocks alone); null = a full run, which
// also migrates blocks and files of skills that are no longer in the manifest. Each item is isolated: one failure
// (e.g. a malformed legacy block) is a `failed` record and does not hide the items that did migrate.
// Returns { records, failed }.
function migrateLegacy(cwd, agentKey, names) {
  const a = AGENTS[agentKey]
  const records = []
  let failed = false
  const fail = (n, p, e) => {
    failed = true
    records.push({ agent: agentKey, skill: n, path: p, action: 'failed', note: `legacy migration: ${e.message}` })
  }
  if (a.safety.kind === 'block') {
    const f = a.safety.file(cwd)
    if (fs.existsSync(f)) {
      let found = []
      try {
        found = legacyBlockNames(fs.readFileSync(f, 'utf8')).filter((x) => !names || names.includes(x))
      } catch (e) {
        fail('migration', rel(cwd, f), e)
      }
      for (const n of found) {
        try {
          removeBlockText(f, `<!-- BEGIN brighttest:${n} -->`, `<!-- END brighttest:${n} -->`, cwd)
          records.push({
            agent: agentKey,
            skill: n,
            path: rel(cwd, f),
            action: 'migrated',
            note: 'legacy per-skill block removed',
          })
        } catch (e) {
          fail(n, rel(cwd, f), e)
        }
      }
    }
  }
  for (const { name, file } of legacyFiles(cwd, a, names)) {
    try {
      fs.rmSync(file, { force: true })
      records.push({
        agent: agentKey,
        skill: name,
        path: rel(cwd, file),
        action: 'migrated',
        note: 'flattened file replaced by a skill folder',
      })
    } catch (e) {
      fail(name, rel(cwd, file), e)
    }
  }
  return { records, failed }
}

// ---- hook + MCP config merges (opt-in: --with-hook, --with-mcp) -------------------------------------------------
// Merge into the user's own JSON files; never overwrite. A file that is not strict JSON, or a key of the wrong type or
// holding a different brighttest value, is refused and nothing is written. Entries are identified by exact deep
// equality with what we write (JSON has no comments, so there is no marker); uninstall removes only such entries.

const HOOK_ENTRY = {
  matcher: 'Bash',
  hooks: [
    {
      type: 'command',
      command: 'node "$CLAUDE_PROJECT_DIR/node_modules/brighttest/bin/cli.js" device hook',
      timeout: 5,
    },
  ],
}
const MCP_ENTRY = { command: 'node', args: ['node_modules/brighttest/bin/cli.js', 'mcp'] }
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const same = (a, b) => JSON.stringify(sortDeep(a)) === JSON.stringify(sortDeep(b))

// -> { data, indent, eol, exists } or throws a user-facing error (invalid JSON / not an object)
function readJsonConfig(file, rootKeyHint) {
  if (!fs.existsSync(file)) return { data: {}, indent: 2, eol: '\n', exists: false }
  const text = fs.readFileSync(file, 'utf8')
  let data
  try {
    data = JSON.parse(text.replace(/^﻿/, ''))
  } catch (e) {
    throw userError(
      `${path.basename(file)} is not valid JSON (${e.message}); left unchanged. Comments and trailing commas are not supported. Add this entry by hand:\n${rootKeyHint}`,
    )
  }
  if (!isObj(data))
    throw userError(
      `${path.basename(file)} does not hold a JSON object; left unchanged. Add this entry by hand:\n${rootKeyHint}`,
    )
  const m = text.match(/^[ \t]+(?=")/m)
  return { data, indent: m ? m[0] : 2, eol: text.includes('\r\n') ? '\r\n' : '\n', exists: true }
}
function writeJsonConfig(file, cfg, root) {
  let out = JSON.stringify(cfg.data, null, cfg.indent) + '\n'
  if (cfg.eol === '\r\n') out = out.replace(/\n/g, '\r\n')
  atomicWrite(file, out, root)
}

function mergeHook(cwd) {
  const file = path.join(cwd, '.claude', 'settings.json')
  const base = { agent: 'claude', skill: 'hook', path: rel(cwd, file) }
  const snippet = JSON.stringify({ hooks: { PreToolUse: [HOOK_ENTRY] } }, null, 2)
  const cfg = readJsonConfig(file, snippet)
  const d = cfg.data
  if (d.hooks !== undefined && !isObj(d.hooks))
    throw userError(
      `.claude/settings.json: "hooks" is not an object; left unchanged. Add this entry by hand:\n${snippet}`,
    )
  if (d.hooks && d.hooks.PreToolUse !== undefined && !Array.isArray(d.hooks.PreToolUse))
    throw userError(
      `.claude/settings.json: "hooks.PreToolUse" is not an array; left unchanged. Add this entry by hand:\n${snippet}`,
    )
  const list = (d.hooks && d.hooks.PreToolUse) || []
  if (list.some((e) => same(e, HOOK_ENTRY))) return { ...base, action: 'unchanged' }
  d.hooks = d.hooks || {}
  d.hooks.PreToolUse = [...list, HOOK_ENTRY]
  writeJsonConfig(file, cfg, cwd)
  return { ...base, action: cfg.exists ? 'updated' : 'created' }
}

function mergeMcp(cwd) {
  const file = path.join(cwd, '.mcp.json')
  const base = { agent: 'claude', skill: 'mcp', path: rel(cwd, file) }
  const snippet = JSON.stringify({ mcpServers: { brighttest: MCP_ENTRY } }, null, 2)
  const cfg = readJsonConfig(file, snippet)
  const d = cfg.data
  if (d.mcpServers !== undefined && !isObj(d.mcpServers))
    throw userError(`.mcp.json: "mcpServers" is not an object; left unchanged. Add this entry by hand:\n${snippet}`)
  if (d.mcpServers && d.mcpServers.brighttest !== undefined) {
    if (same(d.mcpServers.brighttest, MCP_ENTRY)) return { ...base, action: 'unchanged' }
    throw userError(
      `.mcp.json already has a different "brighttest" server; left unchanged. Remove it or merge by hand:\n${snippet}`,
    )
  }
  d.mcpServers = { ...(d.mcpServers || {}), brighttest: MCP_ENTRY }
  writeJsonConfig(file, cfg, cwd)
  return { ...base, action: cfg.exists ? 'updated' : 'created' }
}

// Remove only entries identical to ours. Keeps the file (and any other content), even if it ends up with empty containers.
function unmergeHook(cwd) {
  const file = path.join(cwd, '.claude', 'settings.json')
  const base = { agent: 'claude', skill: 'hook', path: rel(cwd, file) }
  const cfg = readJsonConfig(file, '')
  const list = cfg.data.hooks && cfg.data.hooks.PreToolUse
  if (!Array.isArray(list) || !list.some((e) => same(e, HOOK_ENTRY))) return { ...base, action: 'absent' }
  cfg.data.hooks.PreToolUse = list.filter((e) => !same(e, HOOK_ENTRY))
  if (!cfg.data.hooks.PreToolUse.length) delete cfg.data.hooks.PreToolUse
  if (!Object.keys(cfg.data.hooks).length) delete cfg.data.hooks
  writeJsonConfig(file, cfg, cwd)
  return { ...base, action: 'removed' }
}

function unmergeMcp(cwd) {
  const file = path.join(cwd, '.mcp.json')
  const base = { agent: 'claude', skill: 'mcp', path: rel(cwd, file) }
  const cfg = readJsonConfig(file, '')
  const s = cfg.data.mcpServers
  if (!isObj(s) || s.brighttest === undefined) return { ...base, action: 'absent' }
  if (!same(s.brighttest, MCP_ENTRY))
    return { ...base, action: 'skipped', note: 'brighttest server was edited: left in place' }
  delete s.brighttest
  writeJsonConfig(file, cfg, cwd)
  return { ...base, action: 'removed' }
}

// Install: opts.withHook / opts.withMcp (claude target only); a refusal is a `failed` record and writes nothing.
// Uninstall: always tries both, removing only entries identical to ours; an unreadable file is `skipped`, not an error.
function configRecords(cwd, targets, opts, remove) {
  const records = []
  if (!remove && !opts.withHook && !opts.withMcp) return records
  if (!targets.includes('claude')) {
    if (!remove)
      records.push({
        agent: 'claude',
        skill: 'hook/mcp',
        path: '',
        action: 'skipped',
        note: '--with-hook/--with-mcp apply to the claude target only',
      })
    return records
  }
  const steps = []
  if (remove || opts.withHook) steps.push(['hook', remove ? unmergeHook : mergeHook])
  if (remove || opts.withMcp) steps.push(['mcp', remove ? unmergeMcp : mergeMcp])
  for (const [name, fn] of steps) {
    try {
      records.push(fn(cwd))
    } catch (e) {
      records.push({ agent: 'claude', skill: name, path: '', action: remove ? 'skipped' : 'failed', note: e.message })
    }
  }
  return records
}

// ---- commands --------------------------------------------------------------

// Install steps for one target, in the order they must run: migrating legacy files comes first so the new
// content is not written next to old copies; skills precede agents; the safety block goes last because it
// lists the installed skills and is skipped when migration failed.
const INSTALL_STEPS = ['migrate', 'skills', 'agents', 'safety']
const STEP_RUNNERS = {
  migrate({ cwd, t, bundle, names, records, st }) {
    if (bundle.safety == null) return
    try {
      const m = migrateLegacy(cwd, t, bundle.only ? names : null)
      records.push(...m.records)
      st.migrationFailed = m.failed
    } catch (e) {
      st.migrationFailed = true
      records.push({ agent: t, skill: 'migration', path: '', action: 'failed', note: e.message })
    }
  },
  skills({ cwd, t, opts, payloads, records }) {
    for (const p of payloads) {
      try {
        records.push(writeSkillToAgent(cwd, t, p, opts))
      } catch (e) {
        records.push({ agent: t, skill: p.name, path: '', action: 'failed', note: e.message })
      }
    }
  },
  agents({ cwd, t, bundle, opts, records }) {
    if (!AGENTS[t].agents || opts.noAgents || bundle.only) return
    for (const ag of (bundle.agents || []).filter((x) => (x.hosts || ['claude']).includes(t))) {
      try {
        records.push(writeAgentToTarget(cwd, t, ag, bundle.version))
      } catch (e) {
        records.push({ agent: t, skill: `agent:${ag.name}`, path: '', action: 'failed', note: e.message })
      }
    }
  },
  safety({ cwd, t, bundle, opts, payloads, records, st }) {
    if (bundle.safety == null || opts.noSafety || bundle.only) return
    // a legacy block that could not be removed stays; adding the new block next to it would duplicate the rules
    if (st.migrationFailed) {
      records.push({
        agent: t,
        skill: 'safety',
        path: safetyRel(cwd, AGENTS[t]),
        action: 'skipped',
        note: 'legacy migration failed for this target: fix the file and re-run',
      })
      return
    }
    try {
      records.push(writeSafety({ cwd, agentKey: t, payloads, safety: bundle.safety, version: bundle.version, opts }))
    } catch (e) {
      records.push({
        agent: t,
        skill: 'safety',
        path: safetyRel(cwd, AGENTS[t]),
        action: 'failed',
        note: e.transient
          ? e.message
          : e.code === 'EACCES' || e.code === 'EPERM'
            ? `cannot write (${e.code}): file is read-only`
            : e.message,
      })
    }
  },
}

// bundle: { payloads, safety (text or null), version, only (single-skill run), v1 (older manifest) }
function installBundle(bundle, opts, c, header) {
  const cwd = opts.cwd || process.cwd()
  const targets = resolveTargets(opts, cwd)
  if (targets.length === 0) {
    printNoAgents(c)
    return 0
  }
  const { payloads } = bundle
  const records = []
  const names = payloads.map((p) => p.name)
  for (const t of targets) {
    const st = { migrationFailed: false }
    for (const step of INSTALL_STEPS) {
      STEP_RUNNERS[step]({ cwd, t, bundle, opts, payloads, names, records, st })
    }
  }
  if (!bundle.only) records.push(...configRecords(cwd, targets, opts, false))
  printSummary(header, records, c)
  if (bundle.v1)
    process.stdout.write(
      '  ' +
        c.dim(
          `The manifest at this ref is v1: installed skills only (no always-on safety block, no migration). Update from a newer ref for the safety block.`,
        ) +
        '\n',
    )
  else if (bundle.only && !opts.noSafety)
    process.stdout.write('  ' + c.dim('Single-skill run (--skill): the always-on safety block was not touched.') + '\n')
  return records.some((r) => r.action === 'failed') ? 1 : 0
}

function install(opts, c) {
  return installBundle(
    {
      payloads: loadLocalSkills(opts.skill),
      safety: loadLocalSafety(),
      agents: loadLocalAgents(opts.agentsRoot),
      version: VERSION,
      only: !!opts.skill,
    },
    opts,
    c,
    `brighttest skills — installed (v${VERSION})`,
  )
}

async function update(opts, c) {
  const ref = opts.ref || 'main'
  process.stdout.write('  ' + c.dim(`fetching skills from ${ref}…`) + '\n')
  const r = await loadRemoteSkills(ref, opts.skill)
  return installBundle(
    {
      payloads: r.payloads,
      safety: r.safety,
      agents: r.agents,
      version: r.remoteVersion,
      only: !!opts.skill,
      v1: r.safety == null,
    },
    opts,
    c,
    `brighttest skills — updated from ${ref} (v${r.remoteVersion})`,
  )
}

function exportSkill(opts, c) {
  const cwd = opts.cwd || process.cwd()
  const outRoot = path.resolve(cwd, opts.out || 'brighttest-skills')
  const payloads = loadLocalSkills(opts.skill)
  const conflict = payloads.find((p) => isNonEmptyDir(path.join(outRoot, p.name)))
  if (conflict && !opts.force) {
    process.stderr.write(
      '  ' +
        c.red(
          `brighttest skills: ${rel(cwd, path.join(outRoot, conflict.name))} already exists — use --force to overwrite.`,
        ) +
        '\n',
    )
    return 1
  }
  for (const p of payloads) writeFilesTo(path.join(outRoot, p.name), p.files)
  process.stdout.write(
    '\n  ' +
      c.green('✓') +
      ` exported ${payloads.length} skill(s) to ` +
      c.bold(rel(cwd, outRoot)) +
      '\n' +
      payloads.map((p) => '    ' + c.dim('• ' + p.name)).join('\n') +
      '\n\n' +
      '  Each folder is an Agent Skills–format skill (SKILL.md + references/). Drop it where your agent reads\n' +
      '  skills, or let brighttest place it: ' +
      c.dim('brighttest skills install --agent <name>') +
      '\n',
  )
  return 0
}

// Version brighttest last wrote for a target, read from our markers; null when nothing of ours is there.
function installedVersion(cwd, key, opts) {
  const a = AGENTS[key]
  const re = /brighttest skills(?::[\w-]+)? v([\w.-]+) /
  const f = a.safety.file(cwd)
  if (fs.existsSync(f)) {
    const m = fs.readFileSync(f, 'utf8').match(re)
    if (m) return { version: m[1], what: 'safety' }
  }
  if (a.skills.kind === 'flat') {
    for (const p of localManifest().skills) {
      const sf = a.skills.file(cwd, p.name)
      if (fs.existsSync(sf)) {
        const m = fs.readFileSync(sf, 'utf8').match(re)
        if (m) return { version: m[1], what: 'skills' }
      }
    }
  } else if (fs.existsSync(path.join(a.skills.dir(cwd, opts), localManifest().skills[0].name, 'SKILL.md'))) {
    return { version: null, what: 'skills' }
  }
  return null
}

function list(opts, c) {
  const cwd = opts.cwd || process.cwd()
  const skills = loadLocalSkills().map((p) => ({ name: p.name, fm: parseFrontmatter(p.files['SKILL.md']).fm }))
  process.stdout.write('\n  ' + c.bold(`brighttest skills (v${VERSION})`) + '\n\n  ' + c.dim('Available skills') + '\n')
  for (const s of skills) {
    process.stdout.write('  ' + c.green('•') + ' ' + c.bold(s.name) + '\n')
    if (s.fm.description) process.stdout.write('    ' + c.dim(wrap(s.fm.description, 92, '    ')) + '\n')
  }
  const detected = detectAgents(cwd)
  process.stdout.write(
    '\n  ' +
      c.dim('Detected agents in this project: ') +
      (detected.length ? detected.map((d) => AGENTS[d].label).join(', ') : 'none') +
      '\n',
  )
  const installed = ALL_AGENTS.map((k) => ({ k, v: installedVersion(cwd, k, opts) })).filter((x) => x.v)
  if (installed.length) {
    process.stdout.write('\n  ' + c.dim('Installed (version brighttest wrote vs this CLI)') + '\n')
    for (const { k, v } of installed) {
      const state =
        v.version == null
          ? 'no version marker (skills only, no safety block)'
          : v.version === VERSION
            ? `v${v.version}, up to date`
            : `v${v.version}, CLI is v${VERSION}: run \`brighttest skills install\` to refresh`
      process.stdout.write(`  ${c.dim('•')} ${AGENTS[k].label}: ${state}\n`)
    }
  }
  process.stdout.write(
    '  ' +
      c.dim('Install: ') +
      'brighttest skills install' +
      c.dim(detected.length ? '' : ' --agent <claude|cursor|agents|copilot|windsurf|cline|zed|agentskills|all>') +
      '\n',
  )
  return 0
}

function uninstall(opts, c) {
  const cwd = opts.cwd || process.cwd()
  const targets = resolveTargets(opts, cwd)
  if (targets.length === 0) {
    process.stdout.write('  ' + c.dim('No agents detected and no --agent given; nothing to remove.') + '\n')
    return 0
  }
  const names = opts.skill ? [opts.skill] : localManifest().skills.map((s) => s.name)
  const records = []
  for (const t of targets) {
    for (const n of names) {
      try {
        records.push(removeSkillFromAgent(cwd, t, n, opts))
      } catch (e) {
        records.push({ agent: t, skill: n, path: '', action: 'failed', note: e.message })
      }
    }
    if (opts.skill) continue // a single-skill uninstall leaves the shared safety block and index alone
    if (AGENTS[t].agents && !opts.noAgents) {
      try {
        records.push(...removeAgentsFromTarget(cwd, t))
      } catch (e) {
        records.push({ agent: t, skill: 'agents', path: '', action: 'failed', note: e.message })
      }
    }
    const a = AGENTS[t]
    const base = { agent: t, skill: 'safety', path: safetyRel(cwd, a) }
    try {
      const f = a.safety.file(cwd)
      if (a.safety.kind === 'block') {
        for (const n of legacyBlockNames(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '')) {
          removeBlockText(f, `<!-- BEGIN brighttest:${n} -->`, `<!-- END brighttest:${n} -->`, cwd)
          records.push({ agent: t, skill: n, path: base.path, action: 'removed', note: 'legacy per-skill block' })
        }
        records.push({ ...base, action: removeBlockText(f, BLOCK_BEGIN, BLOCK_END, cwd) ? 'removed' : 'absent' })
      } else if (!fs.existsSync(f)) records.push({ ...base, action: 'absent' })
      else if (!/brighttest skills v[\w.-]+ /.test(fs.readFileSync(f, 'utf8')) && !opts.force)
        records.push({ ...base, action: 'skipped', note: 'not brighttest-owned — use --force' })
      else {
        removeInside(cwd, f, { force: true })
        records.push({ ...base, action: 'removed' })
      }
      for (const { name, file } of legacyFiles(cwd, a, null)) {
        removeInside(cwd, file, { force: true })
        records.push({ agent: t, skill: name, path: rel(cwd, file), action: 'removed', note: 'legacy flattened file' })
      }
    } catch (e) {
      records.push({ ...base, action: 'failed', note: e.message })
    }
  }
  if (!opts.skill) records.push(...configRecords(cwd, targets, opts, true))
  printSummary('brighttest skills — uninstall', records, c)
  return records.some((r) => r.action === 'failed') ? 1 : 0
}

// ---- output ----------------------------------------------------------------

function wrap(s, width, indent) {
  const words = s.split(/\s+/)
  const lines = []
  let line = ''
  for (const w of words) {
    if ((line + ' ' + w).trim().length > width) {
      lines.push(line)
      line = w
    } else line = (line ? line + ' ' : '') + w
  }
  if (line) lines.push(line)
  return lines.join('\n' + indent)
}

function printNoAgents(c) {
  process.stdout.write(
    '\n  ' +
      c.bold('No AI-agent config detected in this project.') +
      '\n' +
      '  Pick a target with --agent (or --agent all):\n\n' +
      ['claude', 'cursor', 'agents', 'copilot', 'windsurf', 'cline', 'zed', 'agentskills']
        .map((k) => `  ${c.dim('•')} brighttest skills install --agent ${k.padEnd(11)} ${c.dim(AGENTS[k].label)}`)
        .join('\n') +
      '\n' +
      `  ${c.dim('•')} brighttest skills export ${' '.repeat(19)} ${c.dim('dump raw skill folders to place manually')}\n`,
  )
}

function printSummary(header, records, c) {
  const sym = {
    created: c.green('✓'),
    updated: c.yellow('~'),
    removed: c.yellow('−'),
    migrated: c.yellow('→'),
    unchanged: c.grey('='),
    skipped: c.grey('•'),
    absent: c.grey('·'),
    failed: c.red('✗'),
  }
  process.stdout.write('\n  ' + c.bold(header) + '\n')
  for (const r of records) {
    process.stdout.write(
      `  ${sym[r.action] || '?'} ${c.dim(r.action.padEnd(7))} ${AGENTS[r.agent] ? AGENTS[r.agent].label : r.agent} ${c.dim('· ' + r.skill)}` +
        (r.path ? ` ${c.dim('→ ' + r.path)}` : '') +
        (r.note ? ` ${c.dim('(' + r.note + ')')}` : '') +
        '\n',
    )
  }
  const n = (a) => records.filter((r) => r.action === a).length
  const parts = ['created', 'updated', 'unchanged', 'migrated', 'removed', 'skipped', 'failed']
    .filter(n)
    .map((a) => `${n(a)} ${a}`)
  if (parts.length) process.stdout.write('  ' + c.dim(parts.join(' · ')) + '\n')
  if (n('skipped'))
    process.stdout.write('  ' + c.dim('Re-run with --force to overwrite files not created by brighttest.') + '\n')
}

// ---- drift check (`skills --check`) ---------------------------------------

module.exports = {
  detectAgents,
  resolveTargets,
  loadLocalSkills,
  buildBundle,
  upsertBlock,
  writeFilesTo,
  validRelFile,
  install,
  update,
  exportSkill,
  list,
  uninstall,
  removeInside,
  INSTALL_STEPS,
}
