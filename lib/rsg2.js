'use strict'
// RSG 2.0 (Roku's TypeScript SDK for SceneGraph) detection. brighttest covers the BrightScript half of a project:
// the headless engine does not run TypeScript or Hermes, so TS components are never executed. This module only reads
// small project files (manifest, roku-config.*, package.json); it never runs anything and never fails a run.
const fs = require('fs')
const path = require('path')

const CONFIG_RE = /^roku-config\.(ts|js|mjs|cjs)$/
const SDK_DEP_RE = /^@roku-sdk\//
// manifest rsg_version values Roku documents: 1.0 (deprecated), 1.1 (treated as 1.2), 1.2, 1.3 and, for the TypeScript
// SDK, 2.0.
const KNOWN_VERSIONS = new Set(['1.0', '1.1', '1.2', '1.3', '2.0'])
const OLD_VERSIONS = new Set(['1.0', '1.1', '1.2'])

const SCOPE =
  'brighttest covers the BrightScript half of the project; TypeScript (RSG 2.0) components are not run by the headless engine'
const ABSENT_NOTE =
  'rsg_version is not set (reported: a device then uses 1.2, and Roku manifest docs say 1.3 is required to pass certification from 2026-10-01)'
const OLD_NOTE = (v) =>
  `rsg_version=${v} (reported: Roku manifest docs say 1.3 is required to pass certification from 2026-10-01)`
const UNKNOWN_NOTE = (v) =>
  `rsg_version=${JSON.stringify(v)} is not a value brighttest knows (1.0, 1.1, 1.2, 1.3, 2.0); a device that does not support the declared version fails at run time`

function sdkDeps(pkg) {
  const deps = Object.assign({}, pkg && pkg.devDependencies, pkg && pkg.dependencies)
  return Object.keys(deps).filter((n) => SDK_DEP_RE.test(n))
}

// Pure classification. `version` is the manifest rsg_version text or null; `configFile` a root-relative path or null;
// `sdk` the @roku-sdk/* dependency names; `hasManifest` false skips the version advice (not a Roku app folder).
function classify({ version, configFile, sdk, hasManifest }) {
  const signals = []
  if (version === '2.0') signals.push('manifest rsg_version=2.0')
  if (configFile) signals.push(configFile)
  if (sdk.length) signals.push(`dependencies: ${sdk.join(', ')}`)
  const warnings = []
  if (hasManifest) {
    if (version === null) warnings.push(ABSENT_NOTE)
    else if (OLD_VERSIONS.has(version)) warnings.push(OLD_NOTE(version))
    else if (!KNOWN_VERSIONS.has(version)) warnings.push(UNKNOWN_NOTE(version))
  }
  return { detected: signals.length > 0, signals, rsgVersion: version, scope: signals.length ? SCOPE : null, warnings }
}

function manifestVersion(text) {
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*rsg_version\s*=\s*(.*?)\s*$/.exec(line)
    if (m && !line.trim().startsWith('#')) return m[1]
  }
  return null
}

function readSafe(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null // missing or unreadable: no signal, detection is advisory
  }
}

function readJson(file) {
  const t = readSafe(file)
  if (t === null) return null
  try {
    return JSON.parse(t)
  } catch {
    return null // not valid JSON: no dependency signal
  }
}

// Detection from the folders a headless run uses: the rootDir (holds the manifest) and its parent (where a TS project
// keeps roku-config.* and package.json). Advisory only.
function detectDir(rootDir) {
  const dirs = [rootDir, path.dirname(rootDir)]
  const mt = readSafe(path.join(rootDir, 'manifest'))
  let configFile = null
  let sdk = []
  for (const d of dirs) {
    let names
    try {
      names = fs.readdirSync(d)
    } catch {
      continue // unreadable folder: skip it
    }
    const hit = names.find((n) => CONFIG_RE.test(n))
    if (hit && !configFile) configFile = d === rootDir ? hit : path.join('..', hit)
    if (!sdk.length) sdk = sdkDeps(readJson(path.join(d, 'package.json')))
  }
  return classify({ version: mt === null ? null : manifestVersion(mt), configFile, sdk, hasManifest: mt !== null })
}

const seen = new Set()
// One concise note per rootDir and process when the project looks like RSG 2.0. Never throws, never changes an exit
// code. Old rsg_version advice is left to `brighttest assess`.
function noteHeadless(rootDir, log = console.error, { tsHost = false } = {}) {
  let r
  try {
    r = detectDir(path.resolve(rootDir))
  } catch {
    return null // advisory only: a detection failure must not affect the run
  }
  if (!r.detected) return null
  const key = path.resolve(rootDir)
  if (seen.has(key)) return r
  seen.add(key)
  if (tsHost) {
    log(
      `[brighttest] note: RSG 2.0 project (${r.signals[0]}). --ts-host (experimental) runs the built TypeScript bundle in the headless engine; its timing and globals are not device-verified.`,
    )
    return r
  }
  log(
    `[brighttest] note: RSG 2.0 project (${r.signals[0]}). ${r.scope}; run them with Roku's own tools or on a device.`,
  )
  return r
}

module.exports = { classify, manifestVersion, detectDir, noteHeadless, sdkDeps, CONFIG_RE, SCOPE }
