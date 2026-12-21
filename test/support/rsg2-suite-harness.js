'use strict'
// Collects the cases of Roku's TM conformance suite (a function that calls describe/test/expect) so a caller can run
// them one by one in any thread, and runs them. The expect subset is the one the suite's ConformanceHarness type lists.
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const need = (ok, msg) => {
  if (!ok) throw new Error(msg)
}

function expectFor(actual) {
  return {
    toBe: (e) => need(Object.is(actual, e), `toBe: ${String(actual)} is not ${String(e)}`),
    toEqual: (e) => need(eq(actual, e), `toEqual: ${JSON.stringify(actual)} != ${JSON.stringify(e)}`),
    toBeGreaterThan: (e) => need(actual > e, `toBeGreaterThan: ${actual} <= ${e}`),
    toBeDefined: () => need(actual !== undefined, 'toBeDefined'),
    toContain: (e) => need(actual.includes(e), `toContain: ${JSON.stringify(actual)} lacks ${JSON.stringify(e)}`),
    toHaveLength: (e) => need(actual.length === e, `toHaveLength ${actual.length} != ${e}`),
    not: {
      toBe: (e) => need(!Object.is(actual, e), 'not.toBe'),
      toContain: (e) => need(!actual.includes(e), 'not.toContain'),
    },
  }
}

// Returns [{ id, name, run() }] where id is the case tag ("[H1]").
function collectCases(runTmConformance, factory) {
  const cases = []
  const harness = {
    describe: (_name, fn) => fn(),
    test: (name, fn) => cases.push({ id: name.slice(0, name.indexOf(']') + 1), name, run: fn }),
    expect: expectFor,
  }
  runTmConformance(factory, harness)
  return cases
}

// Runs every case; returns { [id]: null | error message }.
function runCases(cases, { after } = {}) {
  const out = {}
  for (const c of cases) {
    try {
      c.run()
      out[c.id] = null
    } catch (e) {
      out[c.id] = e && e.message ? e.message : String(e)
    } finally {
      if (after) after()
    }
  }
  return out
}

module.exports = { collectCases, runCases }
