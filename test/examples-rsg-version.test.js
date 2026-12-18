import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

// The example apps are copied by users, so they declare the current BrightScript value, rsg_version=1.3.
// legacy-app is the deliberate old-default case and declares none.
const EXAMPLES = path.join(__dirname, '..', 'examples')
const value = (dir) => {
  const m = fs.readFileSync(path.join(EXAMPLES, dir, 'manifest'), 'utf8').match(/^rsg_version=(.*)$/m)
  return m ? m[1].trim() : null
}

describe('example manifests', () => {
  const dirs = fs.readdirSync(EXAMPLES).filter((d) => fs.existsSync(path.join(EXAMPLES, d, 'manifest')))
  it('finds the example apps', () => expect(dirs.length).toBeGreaterThan(5))
  for (const d of dirs.filter((x) => x !== 'legacy-app')) {
    it(`${d} declares rsg_version=1.3`, () => expect(value(d)).toBe('1.3'))
  }
  it('legacy-app declares no rsg_version', () => expect(value('legacy-app')).toBeNull())
})
