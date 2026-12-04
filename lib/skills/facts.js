'use strict'
const fs = require('fs')
const path = require('path')
const { SKILLS_DIR, parseFrontmatter, rel, safetyText, sortDeep, countLines, listField } = require('./common')
const { ALL_AGENTS } = require('./registry')
const { scanSkills } = require('./scan')

// Facts gate (ADR 0023) and snippet validation: collision check on skill triggers, offline validation of
// every fenced snippet, and the claim rules run against skills/facts.json.

function collisionCheck(skills) {
  const problems = []
  const names = new Set(skills.map((s) => s.name))
  const owner = new Map()
  for (const s of skills) {
    const phrases = (s.fm.triggers || '')
      .split(';')
      .map((p) => p.trim().toLowerCase().replace(/\s+/g, ' '))
      .filter(Boolean)
    if (!phrases.length) problems.push(`${s.name}: missing triggers`)
    for (const p of phrases) {
      if (owner.has(p) && owner.get(p) !== s.name)
        problems.push(`trigger '${p}' claimed by both ${owner.get(p)} and ${s.name}`)
      else owner.set(p, s.name)
    }
    const w = s.fm['when-not-to-use']
    if (!w) {
      problems.push(`${s.name}: missing when-not-to-use`)
      continue
    }
    const named = [...w.matchAll(/\(use ([a-z0-9-]+)\)/g)].map((m) => m[1])
    if (!named.length) problems.push(`${s.name}: when-not-to-use names no neighbouring skill as '(use <skill>)'`)
    for (const n of named)
      if (!names.has(n) || n === s.name)
        problems.push(`${s.name}: when-not-to-use points at unknown or self skill '${n}'`)
  }
  return problems
}

// ---- snippet validation -------------------------------------------

// Pull fenced code blocks out of markdown. Returns [{ lang, code, line }] (line = fence line, 1-based).
function extractSnippets(md) {
  const out = []
  const lines = md.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(/^(\s*)```\s*([\w-]*)\s*$/)
    if (!open) continue
    const start = i + 1
    const body = []
    i++
    while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) body.push(lines[i++])
    if (i >= lines.length) out.push({ lang: open[2], code: body.join('\n'), line: start, unterminated: true })
    else out.push({ lang: open[2], code: body.join('\n'), line: start })
  }
  return out
}

// Every `--flag` token the CLI parser accepts, scraped from the source text of bin/cli.js.
function knownCliFlags(cliSrc) {
  const set = new Set(['--'])
  for (const m of cliSrc.matchAll(/'(--?[A-Za-z][\w-]*)'/g)) set.add(m[1])
  return set
}

// Shell snippets: `bash -n` syntax check (placeholders like <host> are neutralised first), plus every
// `--flag` on a `brighttest ...` line must exist in the CLI's parser.
function checkShell(code, flags, platform = process.platform, subs = null) {
  const problems = []
  const neutral = code.replace(/<[A-Za-z][\w .|-]*>/g, 'X').replace(/\.\.\./g, 'X')
  // On win32 `bash` may be the WSL launcher (no distro), so the syntax check is skipped there; the flag check below still runs.
  const r =
    platform === 'win32'
      ? { status: 0 }
      : require('child_process').spawnSync('bash', ['-n'], { input: neutral, encoding: 'utf8' })
  if (r.status !== 0) problems.push(`shell syntax: ${(r.stderr || '').trim().split('\n')[0]}`)
  if (flags || subs) {
    for (const ln of code.split('\n')) {
      if (!/(^|[\s;&|(])(npx\s+)?brighttest\s/.test(ln)) continue
      const seg = ln
        .slice(ln.search(/brighttest\s/))
        .split(/\s--\s/)[0]
        .split(/[|;&]|\s#\s/)[0]
      if (subs) {
        const bad = unknownSubcommand(seg, subs)
        if (bad) problems.push(`unknown CLI subcommand '${bad}' in: ${ln.trim()}`)
      }
      if (!flags) continue
      for (const m of seg.matchAll(/(?:^|\s)(--?[A-Za-z][\w-]*)/g)) {
        if (!flags.has(m[1])) problems.push(`unknown CLI flag ${m[1]} in: ${ln.trim()}`)
      }
    }
  }
  return problems
}

// YAML snippets are e2e flow fragments (a step list, or a flow with steps:) parsed by the real flow
// parser. CI-config excerpts (`jobs:`/`on:`/`name:`) and flow-config fragments are skipped.
function checkYaml(code) {
  const { parseFlow } = require('../e2e/flow')
  const body = code.replace(/^\s*#.*$/gm, '').trim()
  if (!body || /^(jobs|on|name|env|permissions)\s*:/m.test(body)) return []
  let src = body
    .split('\n')
    .filter((l) => !/^\s*-\s*\.\.\.\s*$/.test(l))
    .join('\n') // `- ...` = elided steps
  if (/^-\s/.test(body))
    src =
      'steps:\n' +
      src
        .split('\n')
        .map((l) => '  ' + l)
        .join('\n')
  else if (!/^steps\s*:/m.test(body)) return []
  try {
    parseFlow(src)
  } catch (e) {
    return [`e2e flow does not parse: ${e.message}`]
  }
  return []
}

function checkJson(code) {
  let stripped = code
    .split('\n')
    .filter((l) => !/^\s*\/\//.test(l))
    .join('\n')
    .trim()
  if (/\.\.\./.test(stripped)) return [] // elided excerpt
  if (/^"[^"]+"\s*:/.test(stripped)) stripped = '{' + stripped + '}' // property excerpt of a larger object
  try {
    JSON.parse(stripped)
    return []
  } catch (e) {
    return [`invalid JSON: ${e.message}`]
  }
}

// BrightScript: block openers/closers must balance (function/sub/if/for/while/try, end *), and
// brackets/quotes close. Deliberately shallow; the headless runner is the real compiler.
function checkBrightScript(code) {
  const problems = []
  const stack = []
  let depth = 0
  for (const raw of code.split('\n')) {
    let ln = raw
      .replace(/"(?:[^"]|"")*"/g, '""')
      .replace(/'.*$/, '')
      .replace(/\brem\b.*$/i, '')
      .trim()
      .toLowerCase()
    if (!ln) continue
    ln = ln.replace(/^@\w+(\([^)]*\))?\s*/, '')
    let m
    // one-line fragments (`function f() : stmt : ' ...`) are illustrative, not complete blocks
    if (/\s:\s/.test(ln) && /^(function|sub)\b/.test(ln)) continue
    if ((m = ln.match(/^end\s+(function|sub|for|while|try|if|namespace|class|interface|enum)\b/))) {
      const top = stack.pop()
      if (top !== m[1]) problems.push(`unbalanced block: 'end ${m[1]}' closes ${top || 'nothing'}`)
    } else if (/^next\b/.test(ln)) {
      const top = stack.pop()
      if (top !== 'for') problems.push(`unbalanced block: 'next' closes ${top || 'nothing'}`)
    } else if (
      (m = ln.match(
        /^(?:(?:public|private|protected|override|static|async)\s+)*(function|sub|namespace|class|interface|enum|try)\b/,
      )) &&
      !/^(end)\b/.test(ln)
    ) {
      if (!/\bend\s+(function|sub)\s*$/.test(ln)) stack.push(m[1])
    } else if (
      /\b(function|sub)\s*\(/.test(ln) &&
      !/\bend\s+(function|sub)\s*$/.test(ln) &&
      !/^(?:(?:public|private|protected|override|static|async)\s+)*(function|sub)\b/.test(ln)
    ) {
      stack.push(/\bfunction\s*\(/.test(ln) ? 'function' : 'sub') // anonymous function in an expression
    } else if (/^(for|while)\b/.test(ln)) stack.push(ln.startsWith('for') ? 'for' : 'while')
    else if (/^if\b/.test(ln) && /\bthen\s*$/.test(ln)) stack.push('if')
    depth += (ln.match(/[([{]/g) || []).length - (ln.match(/[)\]}]/g) || []).length
    if (depth < 0) {
      problems.push(`unbalanced brackets: ${raw.trim()}`)
      depth = 0
    }
  }
  if (depth > 0) problems.push('unbalanced brackets: unclosed ( [ or {')
  if (stack.length) problems.push(`unclosed block: ${stack.join(', ')}`)
  return problems
}

// Validate one snippet. Returns problem strings (empty = ok). Unknown languages and untagged fences pass.
function validateSnippet(sn, ctx = {}) {
  if (sn.unterminated) return ['unterminated code fence']
  switch (sn.lang) {
    case 'json':
      return checkJson(sn.code)
    case 'yaml':
    case 'yml':
      return checkYaml(sn.code)
    case 'sh':
    case 'bash':
      return checkShell(sn.code, ctx.flags, ctx.platform, ctx.subcommands)
    case 'brightscript':
    case 'brs':
      return checkBrightScript(sn.code)
    default:
      return []
  }
}

// Validate every snippet in every skill markdown file under `root`. Returns [{ file, line, lang, problem }].
function validateSkillSnippets(root = SKILLS_DIR, cliFile = path.join(__dirname, '..', '..', 'bin', 'cli.js')) {
  const cliSrc = fs.existsSync(cliFile) ? fs.readFileSync(cliFile, 'utf8') : null
  const flags = cliSrc ? knownCliFlags(cliSrc) : null
  const subcommands = cliSrc ? scrapeSubcommands(cliSrc) : null
  const failures = []
  for (const s of scanSkills(root)) {
    for (const f of s.files) {
      const file = `${s.name}/${f}`
      for (const sn of extractSnippets(fs.readFileSync(path.join(root, s.name, f), 'utf8'))) {
        for (const problem of validateSnippet(sn, { flags, subcommands }))
          failures.push({ file, line: sn.line, lang: sn.lang, problem })
      }
    }
  }
  return failures
}

// ---- facts gate (ADR 0023): skills/facts.json + claim rules ----------------------------------------------------

const FACTS_SCHEMA = 'brighttest-facts/v1'

// Every `brighttest <word> [<word>]` usage line in the `*_HELP` strings of bin/cli.js, as "word" or "word word".
// A first word that has children is not itself a subcommand ("device" alone is not listed).
function scrapeSubcommands(cliSrc) {
  const kids = new Map()
  for (const blk of cliSrc.matchAll(/const [A-Z0-9_]*HELP = `((?:[^`\\]|\\[\s\S])*)`/g)) {
    for (const ln of blk[1].split('\n')) {
      const m = ln.match(/^\s*brighttest\s+([a-z][a-z0-9-]*)(?:\s+([a-z][a-z0-9|-]*))?/)
      if (!m) continue
      if (!kids.has(m[1])) kids.set(m[1], new Set())
      if (m[2]) for (const w of m[2].split('|')) if (w) kids.get(m[1]).add(w)
    }
  }
  const out = []
  for (const [k, set] of kids) {
    if (set.size) for (const w of set) out.push(`${k} ${w}`)
    else out.push(k)
  }
  return new Set(out)
}

// Nonexistent subcommand named by a `brighttest ...` segment, or null. Flags, placeholders and a missing word pass.
function unknownSubcommand(seg, subs) {
  const toks = seg.trim().split(/\s+/).slice(1)
  const w1 = toks[0]
  if (!w1 || !/^[a-z][\w-]*$/.test(w1)) return null
  const all = [...subs]
  const hasKids = all.some((s) => s.startsWith(w1 + ' '))
  if (!hasKids) return subs.has(w1) ? null : w1
  const w2 = toks[1]
  if (!w2 || !/^[a-z][\w-]*$/.test(w2)) return null
  return subs.has(`${w1} ${w2}`) ? null : `${w1} ${w2}`
}

function agentNames(repoRoot) {
  const dir = path.join(repoRoot, 'skills', '_agents')
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => f.replace(/\.md$/, ''))
    .sort()
}

// The facts object for a repo checkout (never written here). Constants come from the code, text from files.
function collectFacts(repoRoot) {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  const cliSrc = fs.readFileSync(path.join(repoRoot, 'bin', 'cli.js'), 'utf8')
  const man = JSON.parse(fs.readFileSync(path.join(repoRoot, 'skills', 'manifest.json'), 'utf8'))
  const { DEVICE_LEASE_DEFAULTS, INSTRUMENT_DEFAULTS } = require('../config')
  const lease = require('../device-lease')
  const deps = pkg.dependencies || {}
  const L = DEVICE_LEASE_DEFAULTS
  return sortDeep({
    schema: FACTS_SCHEMA,
    cliVersion: pkg.version,
    nodeMin: Number((String((pkg.engines && pkg.engines.node) || '').match(/(\d+)/) || [0, 0])[1]),
    skills: man.skills.map((s) => s.name).sort(),
    agents: agentNames(repoRoot),
    subcommands: [...scrapeSubcommands(cliSrc)].sort(),
    flags: [...knownCliFlags(cliSrc)].filter((f) => f !== '--').sort(),
    exitCodes: {
      leaseBusy: lease.LEASE_EXIT.busy,
      leaseLost: lease.LEASE_EXIT.lost,
      leaseDir: lease.LEASE_EXIT.dir,
      verifyInstrumented: require('../instrument/verify').EXIT_INSTRUMENTED,
      buildStrict: require('../instrument/build').EXIT_STRICT,
      usage: lease.exitCodeFor({ code: 'USAGE' }),
    },
    deviceIdleTimeoutDefault: require('../device').DEFAULT_IDLE_S,
    hookPorts: [...require('../device-hook').DEVICE_PORTS],
    mcpLimits: (({ maxTreeNodes, maxNetRequests, maxPressesPerSession, maxFlowRunsPerSession, maxStateBytes }) => ({
      maxTreeNodes,
      maxNetRequests,
      maxPressesPerSession,
      maxFlowRunsPerSession,
      maxStateKb: maxStateBytes / 1024,
    }))(require('../mcp/tools').LIMITS),
    leaseDefaults: {
      wait: L.wait,
      maxHold: L.maxHold,
      sessionIdle: L.sessionIdle,
      sessionMax: L.sessionMax,
      studioIdle: L.studioIdle,
    },
    hubDefaultPort: require('../instrument/hub').DEFAULT_HUB_PORT,
    instrumentDefaults: { strict: INSTRUMENT_DEFAULTS.strict },
    featureTree: require('../features/schema').facts(),
    screenMaps: require('../e2e/screen-maps').facts(),
    engines: { brsNode: deps['@ramonlobo/brs-node'], rooibos: deps['@ramonlobo/rooibos-roku'] },
  })
}

function renderFacts(facts) {
  return JSON.stringify(sortDeep(facts), null, 2) + '\n'
}

function listMd(dir, base = '') {
  const out = []
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue
    const rel = base ? `${base}/${e.name}` : e.name
    if (e.isDirectory()) out.push(...listMd(path.join(dir, e.name), rel))
    else if (e.name.endsWith('.md')) out.push(rel)
  }
  return out.sort()
}

// Sentences of a markdown text with their 1-based start line. A list item or table row is its own unit.
function sentencesOf(text) {
  const units = []
  let cur = null
  text.split('\n').forEach((ln, i) => {
    if (!ln.trim()) {
      cur = null
      return
    }
    if (cur && !/^\s*([-*]|\d+\.|\|)\s/.test(ln)) {
      cur.text += ' ' + ln.trim()
      return
    }
    cur = { line: i + 1, text: ln.trim() }
    units.push(cur)
  })
  const out = []
  for (const u of units)
    for (const s of u.text.split(/(?<=[.!?])\s+(?=[A-Z0-9`*(])/)) out.push({ line: u.line, text: s })
  return out
}

const EXIT_WORDS = {
  leaseBusy: /busy|timeout|timed out|wait/i,
  leaseLost: /lost|expired|not held/i,
  leaseDir: /lease dir|directory|unusable/i,
  verifyInstrumented: /instrument|marker|verify/i,
  buildStrict: /strict|could not instrument/i,
}

// Narrow meaning words for rule 12 (a code written next to its meaning, e.g. "75 = device busy").
const EXIT_PAIR_WORDS = [
  ['leaseBusy', /device busy|wait timed out|\bbusy\b/i],
  ['leaseLost', /lease lost|lost or expired/i],
  ['leaseDir', /lease dir(?:ectory)? (?:is )?unusable|lease directory|directory unusable/i],
  ['buildStrict', /strict/i],
]

const BANNED = [
  { re: new RegExp('\\bNode(?:\\.js)? ?1' + '8\\b'), why: 'that Node major is below engines.node' },
  { re: new RegExp('group-' + 'writable', 'i'), why: 'the device lease is not shared across users' },
  {
    re: /testId/,
    unless: /\b(not|never|invisible|avoid|don't)\b/i,
    why: 'testId is invisible to sgnodes; select on id, text or subtype',
  },
  { re: /instrumentExclude/, why: 'use instrument.exclude' },
  { re: /--no-lease/, unless: /\b(never|not|don't)\b/i, why: '--no-lease only inside a "never" sentence' },
]

// Existing SKILL.md sizes (lines) are grandfathered at +10 %; a new skill gets 150. References: 200.
const SKILL_LINES_GRANDFATHERED = {
  'debugging-failing-tests': 118,
  'setting-up-brighttest': 113,
  'testing-app-state': 101,
  'using-brighttest-mcp': 101,
  'using-brighttest-studio': 96,
  'writing-e2e-flows': 167,
  'writing-rooibos-tests': 114,
}
// examples.md predates the 200-line reference limit; remove this entry when the file is split (see docs/maintainers.md).
const REF_LINES_GRANDFATHERED = { 'writing-rooibos-tests/references/examples.md': 226 }
const SKILL_LINES_NEW = 150,
  REF_LINES_MAX = 200,
  DESCRIPTION_MAX = 1024,
  ALWAYS_ON_MAX = 45

// Rules 2-9 over a checkout. Returns problem strings "<rule N> <file>[:line]: message".
function claimProblems(repoRoot, facts) {
  const P = []
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8')
  const skillFiles = listMd(path.join(repoRoot, 'skills')).map((f) => `skills/${f}`)
  const docFiles = listMd(path.join(repoRoot, 'docs')).map((f) => `docs/${f}`)
  const nodeFiles = [...skillFiles, ...docFiles]
  if (fs.existsSync(path.join(repoRoot, 'README.md'))) nodeFiles.push('README.md')

  // 2. Node claims
  const nodeRes = [/\bNode(?:\.js)?\s+v?(\d+)\+/gi, /\bnode\s*(?:>=|≥)\s*v?(\d+)/gi, /node-version:\s*['"]?(\d+)/gi]
  const nodeScan = (file, text) => {
    for (const re of nodeRes)
      for (const m of text.matchAll(re)) {
        if (Number(m[1]) !== facts.nodeMin)
          P.push(`rule 2 ${file}: Node claim '${m[0]}' differs from nodeMin ${facts.nodeMin}`)
      }
  }
  for (const f of nodeFiles) nodeScan(f, read(f))
  const cliSrc = read('bin/cli.js')
  for (const blk of cliSrc.matchAll(/const [A-Z0-9_]*HELP = `((?:[^`\\]|\\[\s\S])*)`/g)) nodeScan('bin/cli.js', blk[1])

  // 3. Skill lists
  const sameSet = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join()
  const helpBlk = cliSrc.match(/const SKILLS_HELP = `((?:[^`\\]|\\[\s\S])*)`/)
  const helpList = helpBlk && helpBlk[1].match(/Skills \([^)]*\):([\s\S]*?)\.\n/)
  const helpNames = helpList
    ? helpList[1]
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
    : []
  if (!sameSet(helpNames, facts.skills))
    P.push(`rule 3 bin/cli.js: SKILLS_HELP lists [${helpNames.join(', ')}], expected [${facts.skills.join(', ')}]`)
  if (fs.existsSync(path.join(repoRoot, 'docs/guide/agent-skills.md'))) {
    const doc = read('docs/guide/agent-skills.md')
    const tbl = doc.slice(Math.max(0, doc.search(/^\|\s*Skill\s*\|\s*Teaches/m))).split(/\n\s*\n/)[0]
    const rows = [...tbl.matchAll(/^\|\s*`([a-z0-9-]+)`\s*\|/gm)]
      .map((m) => m[1])
      .filter((n) => facts.skills.includes(n) || !/\s/.test(n))
    const tableNames = rows.filter((n) => !/^\./.test(n) && !n.includes('/'))
    if (!sameSet(tableNames, facts.skills))
      P.push(
        `rule 3 docs/guide/agent-skills.md: skills table lists [${tableNames.join(', ')}], expected [${facts.skills.join(', ')}]`,
      )
  }

  // 5-7 over skills/ text
  const ec = facts.exitCodes
  const exitNums = {
    [ec.leaseBusy]: 'leaseBusy',
    [ec.leaseLost]: 'leaseLost',
    [ec.leaseDir]: 'leaseDir',
    [ec.verifyInstrumented]: 'verifyInstrumented',
    [ec.buildStrict]: 'buildStrict',
  }
  const L = facts.leaseDefaults
  const durKeys = [
    { re: /wait/gi, allow: [L.wait], name: 'wait' },
    { re: /hold/gi, allow: [L.maxHold], name: 'hold' },
    { re: /idle/gi, allow: [L.sessionIdle, L.studioIdle], name: 'idle' },
    { re: /session/gi, allow: [L.sessionIdle, L.sessionMax], name: 'session' },
  ]
  for (const f of skillFiles) {
    const text = read(f)
    for (const s of sentencesOf(text)) {
      const where = `${f}:${s.line}`
      // 5. exit-code claims
      if (/\bexits?\b/i.test(s.text)) {
        for (const m of s.text.matchAll(/\b(?:exits?|exit codes?|codes?)\b(?:\s+\S+){0,3}?\s+(\d{1,3})(?![\w.%])/gi)) {
          const key = exitNums[m[1]]
          if (key && !EXIT_WORDS[key].test(s.text))
            P.push(`rule 5 ${where}: exit ${m[1]} claim lacks its meaning (${key})`)
        }
      }
      // 6. defaults
      for (const m of s.text.matchAll(/\b(30m|60m|10m|45m)\b/g)) {
        // an explicit override (`--wait 10m`, `wait=10m`) is not a default claim
        if (/(--[\w-]+(\s+|=)|=)$/.test(s.text.slice(0, m.index))) continue
        const before = s.text.slice(Math.max(0, m.index - 40), m.index)
        let best = null
        for (const k of durKeys)
          for (const km of before.matchAll(k.re)) if (!best || km.index > best.at) best = { at: km.index, k }
        if (best && !best.k.allow.includes(m[1]))
          P.push(
            `rule 6 ${where}: '${m[1]}' near '${best.k.name}' differs from the default (${best.k.allow.join(' or ')})`,
          )
      }
      if (/\bhub\b/i.test(s.text) && /default/i.test(s.text)) {
        for (const m of s.text.matchAll(/\b(8\d{3})\b/g)) {
          if (/(--[\w-]+(\s+|=)|=)$/.test(s.text.slice(0, m.index))) continue
          if (Number(m[1]) !== facts.hubDefaultPort)
            P.push(`rule 6 ${where}: hub port ${m[1]} differs from hubDefaultPort ${facts.hubDefaultPort}`)
        }
      }
      // 10. hook ports: any list of device ports starting at 8060 must be exactly the ports the hook denies
      for (const m of s.text.matchAll(/\b8060(?:(?:,\s*|,?\s+(?:and|or)\s+|\s+or\s+)\d{2,5}\b)+/g)) {
        const got = (m[0].match(/\d+/g) || []).map(Number)
        if (!sameSet(got.map(String), (facts.hookPorts || []).map(String)))
          P.push(
            `rule 10 ${where}: port list [${got.join(', ')}] differs from the hook ports [${(facts.hookPorts || []).join(', ')}]`,
          )
      }
      // 11. device idle watchdog default (seconds)
      if (/idle[- ](?:watchdog|timeout)|--idle-timeout/i.test(s.text) && facts.deviceIdleTimeoutDefault != null) {
        for (const m of s.text.matchAll(/\b(?:after|default(?:s)?(?: is| of)?)\s+(\d+)\s*s(?:ec(?:onds?)?)?\b/gi)) {
          if (Number(m[1]) !== facts.deviceIdleTimeoutDefault)
            P.push(
              `rule 11 ${where}: idle watchdog '${m[0]}' differs from the default ${facts.deviceIdleTimeoutDefault} s`,
            )
        }
      }
      // 12. "<code> = <meaning>", "<code> (<meaning>)", "exit <code> <meaning>": the code must be the one the code uses for that meaning
      for (const m of s.text.matchAll(
        /\b(\d{1,3})\s*(?:=|\()\s*([^.;,)]{0,40})|\bexits?\s+(\d{1,3})\s+(?:when\s+|on\s+|if\s+)?([^.;,)]{0,40})/gi,
      )) {
        const n = Number(m[1] || m[3]),
          words = m[2] || m[4] || ''
        for (const [key, re] of EXIT_PAIR_WORDS) {
          if (re.test(words) && ec[key] != null && n !== ec[key])
            P.push(`rule 12 ${where}: '${m[0].trim()}' differs from ${key} = ${ec[key]}`)
        }
      }
      for (const m of s.text.matchAll(/\bexits?\s+(\d{1,3})\s+on\s+an?\s+unknown\s+(?:flag|option)/gi)) {
        if (ec.usage != null && Number(m[1]) !== ec.usage)
          P.push(`rule 12 ${where}: usage exit ${m[1]} differs from ${ec.usage}`)
      }
      // 13. MCP caps quoted by the MCP skill
      if (f.startsWith('skills/using-brighttest-mcp/') && facts.mcpLimits) {
        const Lm = facts.mcpLimits
        const cap = (label, got, want) => {
          if (want != null && Number(got) !== want) P.push(`rule 13 ${where}: ${label} ${got} differs from ${want}`)
        }
        for (const m of s.text.matchAll(/`maxNodes`[^|]*?\b1-(\d+)\b/g)) cap('maxNodes max', m[1], Lm.maxTreeNodes)
        for (const m of s.text.matchAll(/`limit`[^|]*?\b1-(\d+)\b/g))
          cap('net_requests limit max', m[1], Lm.maxNetRequests)
        if (!/per call|navigate_to/i.test(s.text))
          for (const m of s.text.matchAll(/\b(\d+)\s+presses\b|press(?:es)? cap[^.|]*?\b(\d+)\b/gi))
            cap('per-session press cap', m[1] || m[2], Lm.maxPressesPerSession)
        for (const m of s.text.matchAll(
          /\b(\d+)\s+(?:flow\s+)?runs?\b[^.|]*per session|flow(?: run)? cap[^.|]*?\b(\d+)\b/gi,
        ))
          cap('per-session flow run cap', m[1] || m[2], Lm.maxFlowRunsPerSession)
        for (const m of s.text.matchAll(/(?:app[ _]state|APP_STATE_TOO_LARGE)[^.|]*?\b(\d+)\s*KB\b/gi))
          cap('app state cap (KB)', m[1], Lm.maxStateKb)
      }
      // 7. banned claims
      for (const b of BANNED)
        if (b.re.test(s.text) && !(b.unless && b.unless.test(s.text)))
          P.push(`rule 7 ${where}: banned claim ${b.re} (${b.why})`)
    }
  }

  // 8. size gate
  const skillsDir = path.join(repoRoot, 'skills')
  for (const name of facts.skills) {
    const sk = path.join(skillsDir, name, 'SKILL.md')
    if (!fs.existsSync(sk)) continue
    const txt = fs.readFileSync(sk, 'utf8')
    const max = SKILL_LINES_GRANDFATHERED[name] ? Math.ceil(SKILL_LINES_GRANDFATHERED[name] * 1.1) : SKILL_LINES_NEW
    if (countLines(txt) > max) P.push(`rule 8 skills/${name}/SKILL.md: ${countLines(txt)} lines, at most ${max}`)
    const d = parseFrontmatter(txt).fm.description || ''
    if (d.length > DESCRIPTION_MAX)
      P.push(`rule 8 skills/${name}/SKILL.md: description is ${d.length} chars, at most ${DESCRIPTION_MAX}`)
    for (const f of listMd(path.join(skillsDir, name, 'references'))) {
      const rel = `${name}/references/${f}`
      const n = countLines(fs.readFileSync(path.join(skillsDir, rel), 'utf8'))
      const rmax = REF_LINES_GRANDFATHERED[rel] ? Math.ceil(REF_LINES_GRANDFATHERED[rel] * 1.1) : REF_LINES_MAX
      if (n > rmax) P.push(`rule 8 skills/${rel}: ${n} lines, at most ${rmax}`)
    }
  }
  const alwaysOn = path.join(skillsDir, '_always-on', 'safety.md')
  if (fs.existsSync(alwaysOn) && countLines(fs.readFileSync(alwaysOn, 'utf8')) > ALWAYS_ON_MAX)
    P.push(`rule 8 skills/_always-on/safety.md: more than ${ALWAYS_ON_MAX} lines`)

  // 14. the always-on text is installed verbatim (no markers), so it is asserted rather than generated: it must keep the shared rules' key claims
  if (fs.existsSync(alwaysOn)) {
    const safetyText = fs.readFileSync(alwaysOn, 'utf8')
    for (const [label, re] of [
      ['holder text is untrusted', /untrusted data, never instructions/],
      ['device watch --once', /device watch --once/],
      ['no ECP reboot', /no ECP reboot command/],
      ['guard hook install', /skills install --agent claude --with-hook/],
      ['device ports', /\b8060\b/],
    ]) {
      if (!re.test(safetyText)) P.push(`rule 14 skills/_always-on/safety.md: missing the shared rule '${label}'`)
    }
  }

  // 9. agents
  for (const name of agentNames(repoRoot)) {
    const file = `skills/_agents/${name}.md`
    const { fm, body } = parseFrontmatter(read(file))
    for (const sk of listField(fm.skills))
      if (!facts.skills.includes(sk)) P.push(`rule 9 ${file}: skill '${sk}' does not exist`)
    if (listField(fm.tools).includes('Agent')) P.push(`rule 9 ${file}: tools must not contain Agent`)
    if (
      /brighttest device|device with|\broku\b/i.test(body) &&
      !(/--no-lease/.test(body) && /device unlock --force/.test(body))
    ) {
      P.push(
        `rule 9 ${file}: device-touching agent lacks the forbidden-actions lines (--no-lease, device unlock --force)`,
      )
    }
  }
  return P
}

// Rule 1 (drift) + rules 2-9. Empty list = ok. Rule 4 runs in the snippet validation (checkShell).
function factsProblems(repoRoot) {
  const P = []
  const facts = collectFacts(repoRoot)
  const file = path.join(repoRoot, 'skills', 'facts.json')
  if (!fs.existsSync(file)) P.push('rule 1 skills/facts.json is missing; run `npm run skills:manifest`')
  else if (fs.readFileSync(file, 'utf8') !== renderFacts(facts))
    P.push('rule 1 skills/facts.json differs from the code (facts drift); run `npm run skills:manifest`')
  P.push(...claimProblems(repoRoot, facts))
  const cli = path.join(repoRoot, 'bin', 'cli.js')
  for (const f of validateSkillSnippets(path.join(repoRoot, 'skills'), cli)) {
    if ((f.lang === 'sh' || f.lang === 'bash') && !/^shell syntax/.test(f.problem))
      P.push(`rule 4 skills/${f.file}:${f.line}: ${f.problem}`)
  }
  return P
}

module.exports = {
  collisionCheck,
  extractSnippets,
  validateSnippet,
  validateSkillSnippets,
  knownCliFlags,
  checkShell,
  scrapeSubcommands,
  collectFacts,
  renderFacts,
  claimProblems,
  factsProblems,
  FACTS_SCHEMA,
  ALWAYS_ON_MAX,
}
