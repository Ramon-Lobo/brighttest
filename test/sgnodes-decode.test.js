import { describe, it, expect } from 'vitest'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const sg = require('../lib/e2e/sgnodes.js')

const wrapAll = (inner) =>
  `<sgnodes><All_Nodes node-count="2">${inner}</All_Nodes><status>OK</status></sgnodes>`
const wrapUi = (inner) =>
  `<app-ui><topscreen><screen>${inner}</screen></topscreen><status>OK</status></app-ui>`

describe('decodeEntities numeric references', () => {
  it('decodes decimal and hex references, both x cases', () => {
    expect(sg.decodeEntities('&#65;&#x42;&#X43; &#128512;')).toBe('ABC \u{1F600}')
  })
  it('leaves zero, out-of-range, surrogate and malformed references as is', () => {
    for (const bad of ['&#0;', '&#x110000;', '&#1114112;', '&#xD800;', '&#xZZ;', '&#;', '&#65'])
      expect(sg.decodeEntities(bad)).toBe(bad)
  })
  it('keeps named entities and does not double-decode', () => {
    expect(sg.decodeEntities('a &lt; b &amp; c')).toBe('a < b & c')
    expect(sg.decodeEntities('&amp;#65;')).toBe('&#65;')
  })
})

describe('tree parse warnings', () => {
  it('well-formed input has no warnings field, for both sources', () => {
    const node = '<Label name="a" text="a &amp; b > c" bounds="{0, 0, 10, 10}" />'
    const t = sg.parseTree(wrapAll(node))
    expect('warnings' in t).toBe(false)
    expect(t.roots[0].text).toBe('a & b > c')
    const u = sg.parseAppUi(wrapUi(node))
    expect('warnings' in u).toBe(false)
    expect(u.roots[0].text).toBe('a & b > c')
  })

  it('numeric references in attributes are decoded in both sources', () => {
    const node = '<Label name="a" text="&#65;&#x42;" />'
    expect(sg.parseTree(wrapAll(node)).roots[0].text).toBe('AB')
    expect(sg.parseAppUi(wrapUi(node)).roots[0].text).toBe('AB')
  })

  it('an out-of-range reference stays as written in the tree', () => {
    const t = sg.parseTree(wrapAll('<Label name="a" text="x &#x110000; y" />'))
    expect(t.roots[0].text).toBe('x &#x110000; y')
  })

  it('sgnodes: a tag the scanner cannot parse is counted and warned about', () => {
    const t = sg.parseTree(wrapAll('<Label name="ok" /><Label name="bad" text=oops /><Label name="ok2" />'))
    expect(t.roots.map((r) => r.id)).toEqual(['ok', 'ok2'])
    expect(t.warnings).toEqual(['1 tag could not be parsed and was left out of the tree'])
  })

  it('sgnodes: an unterminated tag at the end is counted', () => {
    const t = sg.parseTree('<sgnodes><All_Nodes><Label name="ok" /><Label name="cut" text="x')
    expect(t.roots.map((r) => r.id)).toEqual(['ok'])
    expect(t.warnings).toHaveLength(1)
    expect(t.warnings[0]).toMatch(/^1 tag /)
  })

  it('app-ui: an unterminated tag is counted', () => {
    const u = sg.parseAppUi('<app-ui><topscreen><screen><Label name="ok" /><Label name="cut" text="x')
    expect(u.roots.map((r) => r.id)).toEqual(['ok'])
    expect(u.warnings).toEqual(['1 tag could not be parsed and was left out of the tree'])
  })

  it('app-ui: a tag with no readable name is counted, plural wording for several', () => {
    const u = sg.parseAppUi(wrapUi('<Label name="ok" /><1bad x="1" /><2bad />'))
    expect(u.roots.map((r) => r.id)).toEqual(['ok'])
    expect(u.warnings).toEqual(['2 tags could not be parsed and were left out of the tree'])
  })
})
