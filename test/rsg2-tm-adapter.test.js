import { describe, test, expect } from 'vitest'
import { createRequire } from 'node:module'
import { runTmConformance, makeReferenceAdapter } from './fixtures/rsg2-conformance/contract/conformance/index.ts'

const require = createRequire(import.meta.url)
const { makeOurAdapter } = require('./support/rsg2-conformance-adapter.js')
const { ModelBackend } = require('../lib/rsg2-host/model-backend.js')

const harness = { describe, test, expect }

// Roku's suite, unmodified, against Roku's own reference adapter (proves the copied suite is intact) and ours.
runTmConformance(() => makeReferenceAdapter(), harness, 'roku reference adapter')
runTmConformance(() => makeOurAdapter(), harness, 'brighttest tm-adapter + model-backend')

// Runs the suite outside the vitest tree and returns { name: error|null }, so a test can assert which cases fail.
function runSuite(factory) {
  const cases = []
  const h = {
    describe: (_n, fn) => fn(),
    test: (name, fn) => cases.push({ name, fn }),
    expect: (actual) => {
      const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)
      const need = (ok, msg) => {
        if (!ok) throw new Error(msg)
      }
      return {
        toBe: (e) => need(Object.is(actual, e), 'toBe'),
        toEqual: (e) => need(eq(actual, e), 'toEqual'),
        toBeGreaterThan: (e) => need(actual > e, 'toBeGreaterThan'),
        toBeDefined: () => need(actual !== undefined, 'toBeDefined'),
        toContain: (e) => need(actual.includes(e), 'toContain'),
        toHaveLength: (e) => need(actual.length === e, `toHaveLength ${actual.length} != ${e}`),
        not: {
          toBe: (e) => need(!Object.is(actual, e), 'not.toBe'),
          toContain: (e) => need(!actual.includes(e), 'not.toContain'),
        },
      }
    },
  }
  runTmConformance(factory, h)
  const out = {}
  for (const c of cases) {
    try {
      c.fn()
      out[c.name.slice(0, c.name.indexOf(']') + 1)] = null
    } catch (e) {
      out[c.name.slice(0, c.name.indexOf(']') + 1)] = e
    }
  }
  return out
}

const failed = (r) => Object.keys(r).filter((k) => r[k])

describe('conformance mutation checks', () => {
  test('a clean adapter passes all 11 cases (the runner itself can pass)', () => {
    const r = runSuite(() => makeOurAdapter())
    expect(Object.keys(r)).toHaveLength(11)
    expect(failed(r)).toEqual([])
  })

  test('an adapter that throws on every access fails all 11 cases', () => {
    const boom = new Proxy(
      {},
      {
        get() {
          throw new Error('stub adapter')
        },
      },
    )
    const r = runSuite(() => boom)
    expect(Object.keys(r)).toHaveLength(11)
    expect(failed(r)).toHaveLength(11)
  })

  test('a backend that keeps removed nodes alive fails the subtree-removal case (H1) and only that one', () => {
    class LeakyBackend extends ModelBackend {
      remove(parentId, childId) {
        this._detach(this._node(childId))
        return [] // ids and observers survive the removal
      }
    }
    const factory = () => makeOurAdapter({ backend: new LeakyBackend() })
    expect(failed(runSuite(factory))).toEqual(['[H1]'])
  })

  test('an adapter that drops string writes fails the string-field cases and not the structural one', () => {
    const factory = () => {
      const a = makeOurAdapter()
      return { ...a, tm: { ...a.tm, setNodePropString() {} } }
    }
    const f = failed(runSuite(factory))
    expect(f).toContain('[H4]')
    expect(f).toContain('[H7]')
    expect(f).not.toContain('[S1]')
  })
})
