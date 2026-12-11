import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const E = require('../lib/engines.js')
const { doctorEngines } = require('../lib/engine-caps.js')
const own = require('../package.json').dependencies

// A stale engine copy in an ancestor node_modules ("home"), with the working directory two levels below it.
let home, cwdDir, savedHome, savedProfile
function pkg(name, json) {
  const d = path.join(home, 'node_modules', ...name.split('/'))
  fs.mkdirSync(path.join(d, 'bin'), { recursive: true })
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name, bin: { 'brs-cli': 'bin/x.js' }, ...json }))
  fs.writeFileSync(path.join(d, 'bin', 'x.js'), 'console.log("CAP BRS-01 0")\n')
}
const P = () => ({ paths: [cwdDir] })
function banner(cfg = {}, extra = {}) {
  const out = []
  const warn = []
  E.printBanner(cfg, (s) => out.push(s), { ...P(), warn: (s) => warn.push(s), ...extra })
  return { out: out.join(''), warn: warn.join('') }
}

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-stale-')))
  cwdDir = path.join(home, 'work', 'proj')
  fs.mkdirSync(cwdDir, { recursive: true })
  savedHome = process.env.HOME
  savedProfile = process.env.USERPROFILE
  process.env.HOME = home
  process.env.USERPROFILE = home
  E.resetEngines()
  E.resetBanner()
})
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  if (savedProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = savedProfile
  fs.rmSync(home, { recursive: true, force: true })
})

describe('stale engine in an ancestor node_modules', () => {
  it('keeps resolving the ancestor copy, shows its directory with ~, and warns once with both versions', () => {
    pkg('@ramonlobo/brs-node', { version: '2.0.0-bt.1', brighttest: { patches: {} } })
    pkg('@ramonlobo/rooibos-roku', { version: own['@ramonlobo/rooibos-roku'], brighttest: { patches: {} } })
    expect(E.resolveEngine('brsNode', 'auto', P()).version).toBe('2.0.0-bt.1')
    const { out, warn } = banner()
    const where = path.join('~', 'node_modules', '@ramonlobo', 'brs-node')
    expect(out.split('\n')[0]).toMatch(/^engine: @ramonlobo\/brs-node@2\.0\.0-bt\.1 /)
    expect(out).toContain(`engine dir: @ramonlobo/brs-node at ${where}`)
    expect(out).not.toContain(home)
    expect(warn).toContain('2.0.0-bt.1')
    expect(warn).toContain(own['@ramonlobo/brs-node'])
    expect(warn).toContain(where)
    expect(warn).toMatch(/Remove or update that copy/)
    expect(warn.trim().split('\n')).toHaveLength(1) // rooibos copy matches the pin: no second warning
    const again = banner()
    expect(again.out + again.warn).toBe('') // once per process
  })

  it('is silent about versions when the ancestor copy matches the dependency', () => {
    pkg('@ramonlobo/brs-node', { version: own['@ramonlobo/brs-node'], brighttest: { patches: {} } })
    pkg('@ramonlobo/rooibos-roku', { version: own['@ramonlobo/rooibos-roku'], brighttest: { patches: {} } })
    const { out, warn } = banner()
    expect(warn).toBe('')
    expect(out).toContain('engine dir:') // still visible
  })

  it('warns for a stale stock brs-node', () => {
    pkg('brs-node', { version: '2.1.0' })
    pkg('rooibos-roku', { version: '5.17.0' })
    const { warn } = banner({ engines: { brsNode: 'stock', rooibos: 'stock' } })
    expect(warn).toContain('brs-node engine brs-node@2.1.0')
    expect(warn).toContain(own['brs-node'])
  })

  it('warns for a stale rooibos engine package', () => {
    pkg('@ramonlobo/brs-node', { version: own['@ramonlobo/brs-node'], brighttest: { patches: {} } })
    pkg('@ramonlobo/rooibos-roku', { version: '5.0.0-bt.1', brighttest: { patches: {} } })
    const { warn } = banner()
    expect(warn).toContain('rooibos engine @ramonlobo/rooibos-roku@5.0.0-bt.1')
    expect(warn).toContain(own['@ramonlobo/rooibos-roku'])
  })

  it("brighttest's own copy: banner is one line and nothing is warned", () => {
    const { out, warn } = banner({}, { paths: undefined })
    expect(out.trim().split('\n')).toHaveLength(1)
    expect(out).not.toContain('engine dir:')
    expect(warn).toBe('')
  })

  it('pin matching tolerates a ~ range', () => {
    pkg('brs-node', { version: '2.7.9' })
    pkg('rooibos-roku', { version: '5.17.0' })
    const e = E.resolveEngine('brsNode', 'stock', P())
    expect(E.diagnoseEngine(e)).toMatchObject({ own: false, mismatch: false })
  })

  it('doctor --engines reports a warning and keeps exit 0 (text and json)', () => {
    pkg('brs-node', { version: '2.1.0' })
    pkg('rooibos-roku', { version: '5.17.0' })
    const cfg = { engines: { brsNode: 'stock', rooibos: 'stock' } }
    const out = []
    const err = []
    const code = doctorEngines(cfg, { out: (s) => out.push(s), err: (s) => err.push(s), opts: P() })
    expect(code).toBe(0)
    expect(err.join('')).toContain('brs-node@2.1.0')
    const jo = []
    expect(doctorEngines(cfg, { json: true, out: (s) => jo.push(s), err: () => {}, opts: P() })).toBe(0)
    const rec = JSON.parse(jo.join(''))
    expect(rec.ok).toBe(true)
    expect(rec.versionWarnings).toEqual([
      expect.objectContaining({ name: 'brs-node', version: '2.1.0', pinned: own['brs-node'] }),
    ])
  })
})
