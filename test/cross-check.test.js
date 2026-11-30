import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { diffCases, parseRooibosCases } = require('../lib/cross-check.js')

const m = (o) => new Map(Object.entries(o))

describe('diffCases', () => {
  it('classifies agree, diverge, device-only and headless-only', () => {
    const r = diffCases(m({ 'S | g | a': true, 'S | g | b': true, 'S | g | h': true }), m({ 'S | g | a': true, 'S | g | b': false, 'S | g | d': true }))
    expect(r.agree).toEqual(['S | g | a'])
    expect(r.diverge).toEqual([{ key: 'S | g | b', hlPass: true, devPass: false }])
    expect(r.deviceOnly).toEqual(['S | g | d'])
    expect(r.headlessOnly).toEqual(['S | g | h'])
  })
  it('separates BTNet_ and BTMedia_ suites from unexpected headless-only cases', () => {
    const r = diffCases(m({ 'BTNet_x | g | a': true, 'BTMedia_y | g | b': true, 'Z | g | c': true }), m({}), { netSuites: new Set(['BTNet_x']), mediaSuites: new Set(['BTMedia_y']) })
    expect(r.netOnly).toEqual(['BTNet_x | g | a'])
    expect(r.mediaOnly).toEqual(['BTMedia_y | g | b'])
    expect(r.headlessOnly).toEqual(['Z | g | c'])
  })
  it('handles partial-run inputs: an empty leg', () => {
    expect(diffCases(m({ 'S | g | a': true }), m({}))).toMatchObject({ agree: [], deviceOnly: [], headlessOnly: ['S | g | a'] })
    expect(diffCases(m({}), m({ 'S | g | a': true }))).toMatchObject({ agree: [], deviceOnly: ['S | g | a'], headlessOnly: [] })
    expect(diffCases(m({}), m({}))).toMatchObject({ agree: [], diverge: [], deviceOnly: [], headlessOnly: [] })
  })
})

describe('parseRooibosCases', () => {
  it('keys cases by suite, group and name and strips colour', () => {
    const out = '> SUITE: S\n  Describe: g\n<<<< END It: \x1b[32mtest a\x1b[0m (PASS) >>>>\n<<<< END It: test b (FAIL) >>>>\n'
    expect([...parseRooibosCases(out)]).toEqual([['S | g | test a', true], ['S | g | test b', false]])
  })
})
