import { describe, test, expect } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { ModelBackend } = require('../lib/rsg2-host/model-backend.js')
const { createTmAdapter, MAX_INTERNED } = require('../lib/rsg2-host/tm-adapter.js')
const { loadSgFacade } = require('../lib/rsg2-host/sg-facade.js')

function setup() {
  const backend = new ModelBackend()
  const a = createTmAdapter({ backend })
  const anchor = a.createAnchor()
  const events = []
  const sink = {}
  for (const k of ['Null', 'Bool', 'Int', 'Float', 'String', 'Object', 'Array']) {
    sink[`onNode${k}FieldChange`] = (an, node, field, value) => events.push({ k, an, node, field: field.s, value })
  }
  a.setFieldChangeEvents(sink)
  const name = (s) => a.intern.internString(s)
  const node = (type = 'group') => a.tm.createNode(anchor, name(type))
  return { backend, a, anchor, events, name, node }
}

describe('tm-adapter', () => {
  test('interning returns one frozen ref per string and rejects non-strings', () => {
    const { a } = setup()
    expect(a.intern.internString('x')).toBe(a.intern.internString('x'))
    expect(() => a.intern.internString(5)).toThrow(/string/)
    expect(MAX_INTERNED).toBeGreaterThan(0)
  })

  test('a ref the adapter never issued is an error, not a silent no-op', () => {
    const { a, anchor, name } = setup()
    expect(() => a.tm.setNodePropBool(anchor, {}, name('f'), true)).toThrow(/not issued/)
    expect(() => a.tm.createNode({}, name('g'))).toThrow(/not issued/)
    expect(() => a.tm.setNodePropBool(anchor, {}, {}, true)).toThrow()
  })

  test('writes to a removed node are dropped and counted, and its handlers never fire', () => {
    const { a, anchor, name, node, events } = setup()
    const n = node()
    a.tm.appendNode(anchor, anchor, n)
    a.tm.registerFieldChangeHandler(anchor, n, name('f'))
    a.tm.removeNode(anchor, anchor, n)
    a.tm.setNodePropInt(anchor, n, name('f'), 1)
    expect(events).toHaveLength(0)
    expect(a.stats.droppedOps).toBe(1)
  })

  test('removing a parent kills the whole subtree', () => {
    const { a, anchor, node, backend } = setup()
    const p = node()
    const c = node()
    a.tm.appendNode(anchor, anchor, p)
    a.tm.appendNode(anchor, p, c)
    const before = backend.nodes.size
    a.tm.removeNode(anchor, anchor, p)
    expect(backend.nodes.size).toBe(before - 2)
    a.tm.appendNode(anchor, anchor, c)
    expect(a.stats.droppedOps).toBe(1)
  })

  test('insertNodeBefore places the child before the existing one; append moves a child', () => {
    const { a, anchor, node, backend } = setup()
    const p = node()
    const x = node()
    const y = node()
    const z = node()
    for (const c of [x, y]) a.tm.appendNode(anchor, p, c)
    a.tm.insertNodeBefore(anchor, p, z, y)
    // ids: 1 anchor root, 2 parent, 3 x, 4 y, 5 z
    expect(backend.childrenOf(2)).toEqual([3, 5, 4])
    a.tm.appendNode(anchor, p, x)
    expect(backend.childrenOf(2)).toEqual([5, 4, 3])
  })

  test('typed writes dispatch to the matching typed event and removeNodeProp is a null event', () => {
    const { a, anchor, node, name, events } = setup()
    const n = node()
    for (const f of ['b', 'i', 'f', 's', 'o', 'a', 'z']) a.tm.registerFieldChangeHandler(anchor, n, name(f))
    a.tm.setNodePropBool(anchor, n, name('b'), true)
    a.tm.setNodePropInt(anchor, n, name('i'), 3)
    a.tm.setNodePropFloat(anchor, n, name('f'), 1.5)
    a.tm.setNodePropString(anchor, n, name('s'), 'x')
    a.tm.setNodePropObject(anchor, n, name('o'), a.structuredData.createObject())
    a.tm.setNodePropArray(anchor, n, name('a'), a.structuredData.createArray())
    a.tm.removeNodeProp(anchor, n, name('z'))
    expect(events.map((e) => `${e.k}:${e.field}`)).toEqual([
      'Bool:b',
      'Int:i',
      'Float:f',
      'String:s',
      'Object:o',
      'Array:a',
      'Null:z',
    ])
    expect(events.every((e) => e.an === anchor && e.node === n)).toBe(true)
  })

  test('only registered fields notify, unregister stops them, and equal rewrites still notify', () => {
    const { a, anchor, node, name, events } = setup()
    const n = node()
    a.tm.setNodePropInt(anchor, n, name('i'), 1)
    expect(events).toHaveLength(0)
    a.tm.registerFieldChangeHandler(anchor, n, name('i'))
    a.tm.setNodePropInt(anchor, n, name('i'), 1)
    a.tm.setNodePropInt(anchor, n, name('i'), 1)
    expect(events).toHaveLength(2)
    a.tm.unregisterFieldHandler(anchor, n, name('i'))
    a.tm.setNodePropInt(anchor, n, name('i'), 2)
    expect(events).toHaveLength(2)
  })

  test('updateNodeProps types each value; removeNodeProps clears them', () => {
    const { a, anchor, node, name, events, backend } = setup()
    const n = node()
    const other = node()
    for (const f of ['a', 'b', 'c', 'd', 'e', 'f']) a.tm.registerFieldChangeHandler(anchor, n, name(f))
    const props = a.structuredData.createObject()
    props.a = true
    props.b = 2
    props.c = 2.5
    props.d = 's'
    props.e = null
    props.f = other
    a.tm.updateNodeProps(anchor, n, props)
    expect(events.map((e) => e.k)).toEqual(['Bool', 'Int', 'Float', 'String', 'Null', 'Object'])
    a.tm.removeNodeProps(anchor, n, props)
    expect(events.slice(6).map((e) => e.k)).toEqual(Array(6).fill('Null'))
    expect(backend.getField(1, 'a')).toBeUndefined()
  })

  test('setFocus reaches the backend and a removed focused node loses focus', () => {
    const { a, anchor, node, backend } = setup()
    const n = node()
    a.tm.appendNode(anchor, anchor, n)
    a.tm.setFocus(anchor, n, true)
    expect(backend.focusedId).not.toBe(null)
    a.tm.removeNode(anchor, anchor, n)
    expect(backend.focusedId).toBe(null)
  })

  test('structured data stores typed values and rejects a wrong ref kind', () => {
    const { a, name } = setup()
    const o = a.structuredData.createObject()
    a.structuredData.insertInt(o, 'x', 1)
    a.structuredData.insertString(o, name('y'), 'v')
    a.structuredData.insertNull(o, 'z')
    expect({ ...a.structuredData.getObject(o) }).toEqual({ x: 1, y: 'v', z: null })
    const arr = a.structuredData.createArray()
    a.structuredData.appendBool(arr, true)
    a.structuredData.appendNull(arr)
    expect(a.structuredData.getArray(arr)).toEqual([true, null])
    expect(a.structuredData.getArray(o)).toBeUndefined()
    expect(() => a.structuredData.insertInt(arr, 'x', 1)).toThrow(/object/)
    expect(() => a.structuredData.appendInt(o, 1)).toThrow(/array/)
    expect(() => a.structuredData.insertInt(o, {}, 1)).toThrow(/interned/)
  })

  test('anchor inputs are stored typed; outputs are delivered only to listened fields', () => {
    const { a, anchor, name } = setup()
    const out = []
    a.setAnchorEvents({ onAnchorNodeStringPropChange: (r, f, v) => out.push([r, f.s, v]) })
    a.anchor.updateAnchorNodePropInt(anchor, name('count'), 4)
    expect(a.getAnchorInput(anchor, 'count')).toEqual({ kind: 'int', value: 4 })
    expect(a.emitAnchorOutput(anchor, 'picked', 'string', 'a')).toBe(false)
    a.anchor.registerAnchorNodeEventListener(anchor, name('picked'))
    expect(a.emitAnchorOutput(anchor, 'picked', 'string', 'b')).toBe(true)
    a.anchor.unregisterAnchorNodeEventListener(anchor, name('picked'))
    expect(a.emitAnchorOutput(anchor, 'picked', 'string', 'c')).toBe(false)
    expect(out).toEqual([[anchor, 'picked', 'b']])
  })

  test('a bundle-created anchor is a separate root; removing it kills its nodes and the ref', () => {
    const { a, name, backend } = setup()
    const ref = {}
    a.anchor.createAnchorNode(name('Seam'), ref)
    const n = a.tm.createNode(ref, name('label'))
    a.tm.appendNode(ref, ref, n)
    expect(backend.parentOf(1)).toBe(null)
    a.anchor.removeAnchorNode(ref)
    expect(() => a.anchor.updateAnchorNodePropInt(ref, name('x'), 1)).toThrow(/live anchor/)
    a.tm.setNodePropInt(a.createAnchor(), n, name('x'), 1)
    expect(a.stats.droppedOps).toBe(1)
  })

  test('model backend rejects cycles and a foreign parent', () => {
    const b = new ModelBackend()
    const p = b.createNode('g')
    const c = b.createNode('g')
    b.append(p, c)
    expect(() => b.append(c, p)).toThrow(/descendant/)
    expect(() => b.remove(c, p)).toThrow(/not a child/)
    expect(() => b.insertBefore(p, p, c)).toThrow(/descendant|itself/)
  })

  test('engine access is not wired in this slice: the facade fails closed', () => {
    expect(() => loadSgFacade()).toThrow(/not implemented/)
  })
})
