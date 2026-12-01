import { describe, it, expect } from 'vitest'
import { spawn } from 'node:child_process'
import path from 'node:path'

const RUN = path.join(__dirname, '..', 'lib', 'engine-run.js')
const ENGINE = path.join(__dirname, 'fixtures', 'fake-engine-main.js')

describe('engine-run exit path', () => {
  it('writes a large piped stdout in full before exiting', async () => {
    const child = spawn(process.execPath, [RUN, ENGINE, '-', 'a.brs'], { stdio: ['ignore', 'pipe', 'pipe'] })
    const guard = setTimeout(() => child.kill('SIGKILL'), 60000)
    let bytes = 0
    child.stdout.on('data', (d) => {
      bytes += d.length
    })
    const code = await new Promise((resolve) => child.on('close', resolve))
    clearTimeout(guard)
    expect(code).toBe(0)
    expect(bytes).toBe(600 * 1024)
  })
})
