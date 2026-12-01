import { describe, it, expect } from 'vitest'
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { spawnTracked, MAX_BUFFER_BYTES, TRUNCATION_MARKER, _live } = require('../lib/proc.js')

const node = process.execPath

describe('spawnTracked', () => {
  it('captures output and the exit status, and untracks the child once it closes', async () => {
    const { child, done } = spawnTracked(node, ['-e', 'console.log("out"); console.error("err"); process.exit(3)'])
    const r = await done
    expect(r.stdout).toBe('out\n')
    expect(r.stderr).toBe('err\n')
    expect(r.status).toBe(3)
    expect(r.timedOut).toBe(false)
    expect(_live.has(child)).toBe(false)
  })

  it('kills the child at the overall deadline', async () => {
    const r = await spawnTracked(node, ['-e', 'setInterval(()=>{},1000)'], { timeoutMs: 200 }).done
    expect(r.timedOut).toBe(true)
    expect(r.signal).toBe('SIGKILL')
    expect(r.status).toBeNull()
  })

  it('kills a silent child at the idle deadline but not one that keeps printing', async () => {
    const silent = await spawnTracked(node, ['-e', 'setInterval(()=>{},1000)'], { idleMs: 200 }).done
    expect(silent.idleTimedOut).toBe(true)
    const chatty = await spawnTracked(
      node,
      ['-e', 'let n=0;const t=setInterval(()=>{console.log("x");if(++n>6){clearInterval(t)}},100)'],
      { idleMs: 400 },
    ).done
    expect(chatty.idleTimedOut).toBe(false)
    expect(chatty.status).toBe(0)
  })

  it('does not re-arm idle for output the caller says is not progress', async () => {
    const r = await spawnTracked(node, ['-e', 'setInterval(()=>console.log("hb"),50)'], {
      idleMs: 300,
      isProgress: (s) => !/hb/.test(s),
    }).done
    expect(r.idleTimedOut).toBe(true)
  })

  it('caps the captured output and marks the truncation', async () => {
    const r = await spawnTracked(node, ['-e', 'process.stdout.write("a".repeat(5000))'], { maxBuffer: 1000 }).done
    expect(r.truncated).toBe(true)
    expect(r.stdout.length).toBeLessThan(5000)
    expect(r.stderr).toContain(TRUNCATION_MARKER.trim())
    expect(MAX_BUFFER_BYTES).toBeGreaterThan(0)
  })

  it('reports a spawn failure as an error', async () => {
    const r = await spawnTracked('/nonexistent/bt-bin', []).done
    expect(r.error).toBeTruthy()
    expect(r.status).toBeNull()
  })
})
