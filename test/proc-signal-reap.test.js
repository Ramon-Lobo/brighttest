import { describe, it, expect } from 'vitest'
import { createRequire } from 'module'
import nodePath from 'path'
import { fileURLToPath } from 'url'
const require = createRequire(import.meta.url)
const { spawn } = require('child_process')
const procPath = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), '../lib/proc.js')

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

// A host process that starts a long-lived engine stand-in through the module and prints its pid.
const HOST = `
const { spawnTracked } = require(${JSON.stringify(procPath)});
const { child } = spawnTracked(process.execPath, ['-e', 'setInterval(()=>{},1000)']);
console.log('CHILD ' + child.pid);
setInterval(()=>{}, 1000);
`

describe.skipIf(process.platform === 'win32')('engine children are reaped when the host is signalled', () => {
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    it(`${sig} leaves no engine process and keeps the signal's exit`, async () => {
      const host = spawn(process.execPath, ['-e', HOST], { stdio: ['ignore', 'pipe', 'inherit'] })
      let engine = 0
      try {
        let out = ''
        host.stdout.on('data', (d) => {
          out += d
        })
        expect(await until(() => /CHILD \d+/.test(out), 10000)).toBe(true)
        engine = +/CHILD (\d+)/.exec(out)[1]
        expect(alive(engine)).toBe(true)
        const exited = new Promise((r) => host.on('exit', (code, signal) => r({ code, signal })))
        host.kill(sig)
        const res = await Promise.race([exited, new Promise((r) => setTimeout(() => r(null), 10000))])
        expect(res && res.signal).toBe(sig)
        expect(await until(() => !alive(engine), 10000)).toBe(true)
      } finally {
        try {
          host.kill('SIGKILL')
        } catch (e) {
          /* gone */
        }
        if (engine && alive(engine)) {
          try {
            process.kill(engine, 'SIGKILL')
          } catch (e) {
            /* gone */
          }
        }
      }
    }, 30000)
  }
})
