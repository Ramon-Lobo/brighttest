import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { brsLiteral } = require('../lib/instrument/brs-literal')
const { renderBtConfig } = require('../lib/instrument/build')
const { probeMainBrs } = require('../lib/doctor')

// Decoder for the forms the helper emits: pieces joined by +, "" is a quote, chr(10)/chr(13) are newlines.
const unq = (s) => String(s).replace(/^"|"$/g, '').replace(/""/g, '"')
function decode(expr) {
  const toks = expr.match(/"(?:[^"]|"")*"|chr\(1[03]\)/g)
  expect(toks.join(' + ')).toBe(expr)
  return toks.map((t) => (t === 'chr(10)' ? '\n' : t === 'chr(13)' ? '\r' : unq(t))).join('')
}

describe('brsLiteral', () => {
  it('leaves plain values unchanged', () => {
    expect(brsLiteral('10.0.0.2')).toBe('"10.0.0.2"')
    expect(brsLiteral('')).toBe('""')
    expect(brsLiteral(undefined)).toBe('""')
  })
  it('round-trips quotes, newlines and backslashes', () => {
    for (const v of ['say "hi"', 'a\nb', '\nlead', 'trail\r\n', '""', 'a\\b "x"\r\n"y"', '\n', 'tab\there']) {
      expect(decode(brsLiteral(v))).toBe(v)
    }
  })
  it('never emits a raw newline or a backslash escape', () => {
    const out = brsLiteral('a"b\nc\rd')
    expect(out).toBe('"a""b" + chr(10) + "c" + chr(13) + "d"')
    expect(out).not.toMatch(/[\r\n]/)
  })
  it('replaces other control characters with ?', () => {
    expect(brsLiteral('a\u0001b')).toBe('"a?b"')
  })
  it('is used by the generated config and the probe source', () => {
    expect(renderBtConfig('a'.repeat(32), { hub: { host: 'h"o\nst' } })).toContain('host: "h""o" + chr(10) + "st"')
    expect(probeMainBrs('http://x/"y')).toContain('xfer.SetUrl("http://x/""y")')
  })
})
