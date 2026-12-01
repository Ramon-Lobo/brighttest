'use strict'
// `brighttest studio --host` with no value: list cached + LAN-discovered devices, pick one (or none).
// Pure of process state: discovery, prompt and output are injected so tests need no network or TTY.
// Passwords are never printed here; only name, model, ip and cached/found.

const DISCOVER_MS = 3000

function mergeChoices(cached, found) {
  const byHost = new Map()
  for (const d of cached || [])
    byHost.set(d.host, { host: d.host, name: d.name || 'Roku', model: d.model || '', source: 'cached' })
  for (const d of found || []) {
    const prev = byHost.get(d.host)
    if (prev) {
      if (!prev.model && d.model) prev.model = d.model
      if (prev.name === 'Roku' && d.name) prev.name = d.name
    } // already cached: stays "cached"
    else byHost.set(d.host, { host: d.host, name: d.name || 'Roku', model: d.model || '', source: 'found' })
  }
  return [...byHost.values()]
}

// deps: { cachedDevices, discover, ask, isTTY, out, err }. Resolves { host } (host null = start without a device).
// A rejected ask() with code 'ABORT' (Ctrl-C) propagates to the caller, which exits 130.
async function pickHost(deps = {}) {
  const out = deps.out || ((s) => process.stdout.write(s + '\n'))
  const isTTY = deps.isTTY !== undefined ? deps.isTTY : !!(process.stdin.isTTY && process.stdout.isTTY)
  if (!isTTY) {
    out(
      'brighttest studio: --host without a value needs a terminal to choose in; starting without a device (pick one in the Devices tab or pass --host <ip>)',
    )
    return { host: null }
  }
  const cached = (deps.cachedDevices || (() => []))()
  let found = []
  out('looking for Roku devices on the network…')
  try {
    found =
      (await Promise.race([
        Promise.resolve((deps.discover || (() => []))({ timeoutMs: DISCOVER_MS })),
        new Promise((res) => {
          const t = setTimeout(() => res([]), DISCOVER_MS + 1500)
          if (t.unref) t.unref()
        }),
      ])) || []
  } catch {
    found = []
  }
  const list = mergeChoices(cached, found)
  list.forEach((d, i) => out(`  ${i + 1}. ${d.name}  ·  ${d.model || '?'}  ·  ${d.host}  ·  ${d.source}`))
  const none = list.length + 1
  out(`  ${none}. Start without a device`)
  for (;;) {
    const raw = String(await deps.ask(`select a device [1-${none}]: `)).trim()
    if (raw === '') return { host: null }
    const n = /^\d+$/.test(raw) ? parseInt(raw, 10) : 0
    if (n >= 1 && n <= list.length) return { host: list[n - 1].host, choice: list[n - 1] }
    if (n === none) return { host: null }
    out(`  enter a number from 1 to ${none}`)
  }
}

// Default prompt on stdin/stdout; Ctrl-C rejects with code 'ABORT'.
function readlineAsk(q) {
  const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout })
  return new Promise((resolve, reject) => {
    let done = false
    rl.on('SIGINT', () => {
      done = true
      rl.close()
      const e = new Error('aborted')
      e.code = 'ABORT'
      reject(e)
    })
    rl.on('close', () => {
      if (!done) {
        done = true
        resolve('')
      }
    })
    rl.question(q, (a) => {
      done = true
      rl.close()
      resolve(a)
    })
  })
}

module.exports = { pickHost, mergeChoices, readlineAsk, DISCOVER_MS }
