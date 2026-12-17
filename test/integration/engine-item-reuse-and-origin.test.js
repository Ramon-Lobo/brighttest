import { describe, it, expect, afterAll } from 'vitest'
import { createRequire } from 'node:module'
import { makeProject, runCli, cleanupTemp } from './helpers.js'

afterAll(cleanupTemp)

const require = createRequire(import.meta.url)
const engines = require('../../lib/engines.js')
const has = (kind, id) => {
  try {
    return engines.engineFor(kind, {}).caps.includes(id)
  } catch {
    return false
  }
}

// Both specs need the patched engines: BRS-97 (item components reused) and BRS-98 plus ROO-LEFTOVERS-CREATED (the
// created-in label). On an older pin they are skipped, not failed.
describe('item components on a second content set', () => {
  it.skipIf(!has('brsNode', 'BRS-97'))(
    'MarkupGrid and MarkupList keep their item components and show the new content (needs BRS-97)',
    () => {
      const res = runCli(makeProject('item-reuse-project'))
      expect(res.output).toContain('2 passed, 0 failed')
      expect(res.status).toBe(0)
      // The Timers of the reused items are counted once (6 grid items, 3 list items), not once per content set.
      if (has('brsNode', 'BRS-13') && has('rooibos', 'ROO-LEFTOVERS')) {
        expect(res.output).toContain('9 Timers still running')
      }
    },
  )
})

describe('leftovers report origin', () => {
  it.skipIf(!(has('brsNode', 'BRS-98') && has('rooibos', 'ROO-LEFTOVERS-CREATED')))(
    'a Timer created in one test and started in another names both; no runner location is printed (needs BRS-98)',
    () => {
      const res = runCli(makeProject('leftover-origin-project'))
      expect(res.status).toBe(0)
      expect(res.output).toContain('3 passed, 0 failed')
      expect(res.output).toContain(
        'created in build > builds a widget and keeps it alive, started while unrelated > does not use any widget was running: Timer at components/Widget.brs:8',
      )
      expect(res.output).not.toContain('pkg:/source/rooibos')
      expect(res.output).not.toContain('TestRunner.brs')
    },
  )
})
