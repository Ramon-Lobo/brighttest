import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { parseFlow } = require('../lib/e2e/flow.js')

const flow = (step) => parseFlow(`steps:\n  - ${step}\n`).steps[0]

describe('step validation (ASM-RL-07)', () => {
  it('keeps a leading-zero code as text: text: 007', () => {
    expect(flow('text: 007').value).toBe('007')
    expect(flow('text: 0000').value).toBe('0000')
  })
  it('compares a numeric equals as text: assertText equals: 5', () => {
    expect(flow('assertText: { id: c, equals: 5 }').equals).toBe('5')
  })
  it('keeps a numeric selector text as a string', () => {
    expect(flow('assertVisible: { text: 2024 }').selector.text).toBe('2024')
  })
  it('rejects an unknown selector key naming step and key', () => {
    expect(() => flow('assertVisible: { id: x, txt: Hello }')).toThrow(/assertVisible: unknown key "txt"/)
    expect(() => flow('press: { key: Down, cnt: 2 }')).toThrow(/press: unknown key "cnt"/)
    expect(() => flow('wait: { ms: 5, foo: 1 }')).toThrow(/wait: unknown key "foo"/)
  })
  it('rejects a non-numeric count: press count: abc', () => {
    expect(() => flow('press: { key: Down, count: abc }')).toThrow(/press: count must be a whole number/)
  })
  it.each(['0', '-1', '1.5', '5000', 'abc'])('rejects count %s', (v) => {
    expect(() => flow(`press: { key: Down, count: ${v} }`)).toThrow(/count/)
  })
  it.each(['0', '-3', '2.5', '99999'])('rejects timeout %s naming the field', (v) => {
    expect(() => flow(`waitFor: { id: a, timeout: ${v} }`)).toThrow(/waitFor: timeout must be/)
    expect(() => flow(`assertLog: { pattern: x, timeout: ${v} }`)).toThrow(/assertLog: timeout must be/)
  })
  it('rejects a map given to a text field', () => {
    expect(() => flow('assertText: { id: a, equals: { x: 1 } }')).toThrow(/equals must be text/)
  })
  it('rejects missing required keys', () => {
    expect(() => flow('press: { count: 2 }')).toThrow(/needs a key/)
    expect(() => flow('assertText: { id: a }')).toThrow(/equals: or contains:/)
  })
  it('accepts valid steps unchanged', () => {
    expect(flow('press: { key: Down, count: 3 }')).toMatchObject({ op: 'press', key: 'Down', count: 3 })
    expect(flow('waitFor: { id: a, timeout: 10 }')).toMatchObject({ op: 'waitFor', timeout: 10, selector: { id: 'a' } })
    expect(flow('assertText: { id: t, equals: Home }')).toMatchObject({ selector: { id: 't' }, equals: 'Home' })
    expect(flow('pressUntil: { key: Down, visible: { id: r }, max: 10 }').max).toBe(10)
  })
})
