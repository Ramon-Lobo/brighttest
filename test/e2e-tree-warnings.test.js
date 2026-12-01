import { describe, it, expect, vi, afterEach } from 'vitest'
import { inspect } from '../lib/e2e/run.js'

// A tree read that dropped a tag says so in the `e2e inspect` output.
const c = { bold: (s) => s, dim: (s) => s, red: (s) => s, yellow: (s) => s, grey: (s) => s, green: (s) => s }
const wrap = (inner) => `<sgnodes><All_Nodes>${inner}</All_Nodes></sgnodes>`
const device = (xml) => ({
  async ecpGet() {
    return { status: 200, text: xml }
  },
})

let out
function capture() {
  out = []
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => {
    out.push(String(s))
    return true
  })
}
afterEach(() => vi.restoreAllMocks())

describe('e2e inspect tree warnings', () => {
  it('prints the unparsed-tag warning in the summary view', async () => {
    capture()
    const code = await inspect(device(wrap('<Label name="ok" /><Label name="bad" text=oops />')), {}, {}, c)
    expect(code).toBe(0)
    expect(out.join('')).toContain('warning: 1 tag could not be parsed and was left out of the tree')
  })

  it('prints the warning in the selector detail view too', async () => {
    capture()
    await inspect(device(wrap('<Label name="ok" /><Label name="bad" text=oops />')), {}, { sel: { id: 'ok' } }, c)
    expect(out.join('')).toContain('warning: 1 tag could not be parsed')
  })

  it('prints no warning for a clean tree', async () => {
    capture()
    await inspect(device(wrap('<Label name="ok" />')), {}, {}, c)
    expect(out.join('')).not.toContain('warning:')
  })
})
