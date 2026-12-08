'use strict'
// One staging folder per lane per running process. The headless lanes stage the build in `<stagingDir>/<lane>`; bsc empties that
// folder at the start of every build, so two brighttest runs on one project at the same time (parallel CI jobs, two terminals,
// a load test) used to wipe each other's staged files: "Cannot zip package: missing manifest file", a pkg.zip that changed
// under a running engine, an interleaved run-output.log. The first process keeps the usual folder (`.brighttest/<lane>`, the
// path the docs name); a process that finds it claimed by a live process takes `.brighttest/<lane>.<pid>` instead and removes
// it when it exits. A claim whose process is gone (killed, crashed) is taken over, and its leftover `<lane>.<pid>` folder swept.
const fs = require('fs')
const path = require('path')

const held = new Map() // claim file -> staging dir this process uses
let exitHooked = false

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

function readPid(file) {
  try {
    const n = Number(fs.readFileSync(file, 'utf8').trim())
    return Number.isInteger(n) && n > 0 ? n : 0
  } catch {
    return 0
  }
}

function releaseAll() {
  for (const [claim, dir] of held) {
    if (dir.endsWith(`.${process.pid}`)) fs.rmSync(dir, { recursive: true, force: true })
    if (readPid(claim) === process.pid) fs.rmSync(claim, { force: true })
  }
  held.clear()
}

// Removes `<lane>.<pid>` folders left by processes that no longer exist.
function sweep(root, lane, isAlive) {
  let names
  try {
    names = fs.readdirSync(root)
  } catch {
    return
  }
  const re = new RegExp(`^${lane.replace(/[^\w-]/g, '\\$&')}\\.(\\d+)$`)
  for (const name of names) {
    const m = re.exec(name)
    if (m && !isAlive(Number(m[1]))) fs.rmSync(path.join(root, name), { recursive: true, force: true })
  }
}

/**
 * claimStaging(stagingRoot, lane) -> the folder this process stages `lane` in.
 * Repeated calls in one process return the same folder.
 * @param {string} stagingRoot @param {string} lane @param {{ pid?: number, isAlive?: (pid: number) => boolean }} [deps]
 */
function claimStaging(stagingRoot, lane, deps = {}) {
  const pid = deps.pid || process.pid
  const isAlive = deps.isAlive || alive
  const claim = path.join(stagingRoot, `${lane}.claim`)
  const mine = held.get(claim)
  if (mine) return mine
  fs.mkdirSync(stagingRoot, { recursive: true })
  sweep(stagingRoot, lane, isAlive)
  let dir = null
  for (let attempt = 0; attempt < 3 && !dir; attempt++) {
    try {
      fs.writeFileSync(claim, String(pid), { flag: 'wx' })
      dir = path.join(stagingRoot, lane)
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      const owner = readPid(claim)
      if (owner === pid) dir = path.join(stagingRoot, lane)
      else if (owner && isAlive(owner)) dir = path.join(stagingRoot, `${lane}.${pid}`)
      else if (readPid(claim) === owner) fs.rmSync(claim, { force: true }) // gone owner: take over, then retry the create
    }
  }
  if (!dir) dir = path.join(stagingRoot, `${lane}.${pid}`) // lost the takeover race: the unique folder is always safe
  if (!exitHooked) {
    exitHooked = true
    process.on('exit', releaseAll)
  }
  held.set(claim, dir)
  return dir
}

module.exports = { claimStaging, _held: held }
