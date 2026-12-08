import { describe, it, expect } from 'vitest'
import { createRequire } from 'module'
import nodePath from 'path'
import { fileURLToPath } from 'url'
const require = createRequire(import.meta.url)
const { spawn } = require('child_process')
const here = nodePath.dirname(fileURLToPath(import.meta.url))
const procPath = nodePath.resolve(here, '../lib/proc.js')
const { watch } = require('../lib/engine-guard.js')

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}
async function until(cond, ms) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return cond()
}

// A host standing in for brighttest: starts an engine stand-in with the guard (the engine itself starts a helper child
// in its own group, like the engine's sync request child) and prints the pids.
const HOST = `
const { spawnTracked } = require(${JSON.stringify(procPath)});
const engine = "const h = require('child_process').spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)']); console.log('HELPER ' + h.pid); setInterval(()=>{},1000)";
const { child } = spawnTracked(process.execPath, ['-e', engine], { guard: true, stdio: ['ignore', 'inherit', 'inherit'] });
console.log('ENGINE ' + child.pid);
setInterval(()=>{}, 1000);
`

async function startHost(extraEnv = {}, hostSource = HOST) {
  const host = spawn(process.execPath, ['-e', hostSource], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, BRIGHTTEST_GUARD_POLL_MS: '100', ...extraEnv },
  })
  let out = ''
  host.stdout.on('data', (d) => {
    out += d
  })
  const ok = await until(() => /ENGINE \d+/.test(out) && /HELPER \d+/.test(out), 10000)
  expect(ok).toBe(true)
  return { host, engine: +/ENGINE (\d+)/.exec(out)[1], helper: +/HELPER (\d+)/.exec(out)[1] }
}
function cleanup(...pids) {
  for (const p of pids) {
    if (p && alive(p)) {
      try {
        process.kill(p, 'SIGKILL')
      } catch {
        /* gone */
      }
    }
  }
}

describe.skipIf(process.platform === 'win32')(
  'the engine ends itself when its parent is killed without a handler',
  () => {
    it('SIGKILL of the host leaves neither the engine nor its helper child running', async () => {
      const { host, engine, helper } = await startHost()
      try {
        expect(alive(engine)).toBe(true)
        expect(alive(helper)).toBe(true)
        host.kill('SIGKILL')
        expect(await until(() => !alive(engine), 8000)).toBe(true)
        expect(await until(() => !alive(helper), 8000)).toBe(true)
      } finally {
        cleanup(engine, helper, host.pid)
      }
    })

    it('leaves the engine alone while the host is running', async () => {
      const { host, engine, helper } = await startHost()
      try {
        await new Promise((r) => setTimeout(r, 1500)) // many polls
        expect(alive(engine)).toBe(true)
        expect(alive(helper)).toBe(true)
      } finally {
        host.kill('SIGKILL')
        await until(() => !alive(engine), 8000)
        cleanup(engine, helper, host.pid)
      }
    })

    it('normal exit of the host still reaps the engine through the registry', async () => {
      const quick = HOST.replace('setInterval(()=>{}, 1000);\n', 'setTimeout(()=>process.exit(0), 300);\n')
      const { host, engine, helper } = await startHost({}, quick)
      try {
        expect(await until(() => !alive(engine), 8000)).toBe(true)
        expect(await until(() => !alive(helper), 8000)).toBe(true)
      } finally {
        cleanup(engine, helper, host.pid)
      }
    })

    it('does nothing without BRIGHTTEST_PARENT_PID (an engine run by hand)', async () => {
      const child = spawn(
        process.execPath,
        ['--require', nodePath.join(here, '../lib/engine-guard.js'), '-e', 'setTimeout(()=>{},1200)'],
        {
          stdio: 'ignore',
          env: { ...process.env, BRIGHTTEST_PARENT_PID: '' },
        },
      )
      const code = await new Promise((r) => child.on('exit', r))
      expect(code).toBe(0)
    })
  },
)

describe('engine guard watcher', () => {
  const mk = (over, platform) => {
    const calls = { kill: [], exit: [] }
    const w = watch({
      parent: 4242,
      self: 777,
      pollMs: 1e9,
      platform,
      deps: {
        alive: () => over.alive,
        ppid: () => over.ppid,
        kill: (pid, sig) => calls.kill.push([pid, sig]),
        exit: (c) => calls.exit.push(c),
        taskkill: (pid) => calls.kill.push(['taskkill', pid]),
      },
    })
    clearInterval(w.timer)
    return { w, calls }
  }
  it('does nothing while the parent is alive and still the parent', () => {
    const { w, calls } = mk({ alive: true, ppid: 4242 }, 'linux')
    expect(w.check()).toBe(false)
    expect(calls.kill).toEqual([])
  })
  it('kills the whole process group when the parent is gone (POSIX)', () => {
    const { w, calls } = mk({ alive: false, ppid: 1 }, 'linux')
    expect(w.check()).toBe(true)
    expect(calls.kill[0]).toEqual([-777, 'SIGKILL'])
  })
  it('treats a changed ppid as orphaned even if the old pid number is reused (POSIX)', () => {
    const { w, calls } = mk({ alive: true, ppid: 1 }, 'darwin')
    expect(w.check()).toBe(true)
    expect(calls.kill[0]).toEqual([-777, 'SIGKILL'])
  })
  it('uses only the liveness probe on Windows and exits without a group kill', () => {
    const { w, calls } = mk({ alive: true, ppid: 1 }, 'win32')
    expect(w.check()).toBe(false)
    const dead = mk({ alive: false, ppid: 1 }, 'win32')
    expect(dead.w.check()).toBe(true)
    expect(dead.calls.kill).toEqual([['taskkill', 777]])
    expect(dead.calls.exit).toEqual([1])
    expect(calls.exit).toEqual([])
  })
})
