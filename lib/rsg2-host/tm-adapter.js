'use strict'
// RSG 2.0 TM v1 adapter: implements Roku's frozen Tree Manipulation, Anchor Manipulation, Structured Data and String
// Interning interfaces (contract version 1.x) on top of a backend (model-backend.js now, an engine backend later).
// Plain CommonJS; no @roku-sdk dependency. The adapter owns object refs; the backend only knows integer ids.
//
// Rules the adapter enforces (each is pinned by test/rsg2-tm-adapter.test.js):
//  - a ref the adapter never issued is an error (fail closed); a ref whose node was removed is dead: writes to it are
//    dropped and counted in `stats.droppedOps`, and its field handlers never fire again.
//  - field-change events go to the sinks set with setFieldChangeEvents / setAnchorEvents; without a sink they are dropped.
//  - an anchor ref passed to createAnchorNode (or made by createAnchor) is the root for ops that name it as the parent.

const MAX_INTERNED = 65536
const TYPED_EVENT = {
  null: 'onNodeNullFieldChange',
  bool: 'onNodeBoolFieldChange',
  int: 'onNodeIntFieldChange',
  float: 'onNodeFloatFieldChange',
  string: 'onNodeStringFieldChange',
  object: 'onNodeObjectFieldChange',
  array: 'onNodeArrayFieldChange',
}
const ANCHOR_EVENT = {
  null: 'onAnchorNodeNullPropChange',
  bool: 'onAnchorNodeBoolPropChange',
  int: 'onAnchorNodeIntPropChange',
  float: 'onAnchorNodeFloatPropChange',
  string: 'onAnchorNodeStringPropChange',
  object: 'onAnchorNodeObjectPropChange',
  array: 'onAnchorNodeArrayPropChange',
}

function createInterner() {
  const byString = new Map()
  const stringByRef = new WeakMap()
  return {
    api: {
      internString(str) {
        if (typeof str !== 'string') throw new TypeError('internString expects a string')
        let ref = byString.get(str)
        if (!ref) {
          if (byString.size >= MAX_INTERNED) throw new Error(`more than ${MAX_INTERNED} distinct interned strings`)
          ref = Object.freeze({ s: str })
          byString.set(str, ref)
          stringByRef.set(ref, str)
        }
        return ref
      },
    },
    // A plain string passes through (StructuredData accepts both); an object must be a ref this interner made.
    asString(ref) {
      if (typeof ref === 'string') return ref
      const str = ref && typeof ref === 'object' ? stringByRef.get(ref) : undefined
      if (str === undefined) throw new TypeError('not an interned string ref')
      return str
    },
  }
}

function createStructuredData(asString) {
  const obj = (ref) => {
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) throw new TypeError('not a structured-data object ref')
    return ref
  }
  const arr = (ref) => {
    if (!Array.isArray(ref)) throw new TypeError('not a structured-data array ref')
    return ref
  }
  const api = {
    createObject: () => Object.create(null),
    createArray: () => [],
    getArray: (ref) => (Array.isArray(ref) ? ref : undefined),
    getObject: (ref) => (ref && typeof ref === 'object' && !Array.isArray(ref) ? ref : undefined),
    insertNull: (o, k) => void (obj(o)[asString(k)] = null),
    appendNull: (a) => void arr(a).push(null),
  }
  for (const kind of ['Bool', 'Int', 'Float', 'String', 'Object', 'Array', 'NodeRef']) {
    api[`insert${kind}`] = (o, k, v) => void (obj(o)[asString(k)] = v)
    api[`append${kind}`] = (a, v) => void arr(a).push(v)
  }
  return api
}

function valueKind(v) {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'boolean') return 'bool'
  if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'float'
  if (typeof v === 'string') return 'string'
  return Array.isArray(v) ? 'array' : 'object'
}

function createTmAdapter({ backend }) {
  if (!backend) throw new TypeError('createTmAdapter needs a backend')
  const interner = createInterner()
  const { asString } = interner
  const stats = { droppedOps: 0 }
  const idByRef = new WeakMap() // node ref and anchor ref -> backend id
  const refById = new Map() // live id -> ref
  const anchorIds = new Set()
  const deadRefs = new WeakSet()
  let fieldSink = null
  let anchorSink = null
  const anchorOfNode = new Map() // node id -> the anchor ref it was created under
  const anchorFields = new Map() // anchor id -> Set of listened output fields

  const adopt = (ref, id) => {
    idByRef.set(ref, id)
    refById.set(id, ref)
  }
  // Returns the backend id, or null for a dead ref (the caller drops the op). Unknown refs throw.
  const resolve = (ref, what) => {
    if (!ref || typeof ref !== 'object') throw new TypeError(`${what}: not a node ref`)
    const id = idByRef.get(ref)
    if (id !== undefined && backend.has(id)) return id
    if (deadRefs.has(ref)) return null
    throw new TypeError(`${what}: node ref was not issued by this adapter`)
  }
  const resolveAnchor = (ref, what) => {
    const id = resolve(ref, what)
    if (id === null || !anchorIds.has(id)) throw new TypeError(`${what}: not a live anchor ref`)
    return id
  }
  const drop = () => void stats.droppedOps++
  // Ops on nodes run only when every named ref is live.
  const withIds = (what, refs, fn) => {
    const ids = refs.map((r) => resolve(r, what))
    if (ids.includes(null)) return drop()
    return fn(...ids)
  }
  const forget = (ids) => {
    for (const id of ids) {
      const ref = refById.get(id)
      refById.delete(id)
      anchorOfNode.delete(id)
      if (ref) deadRefs.add(ref)
    }
  }
  const makeAnchor = (name, ref) => {
    const id = backend.createAnchor(name)
    anchorIds.add(id)
    adopt(ref, id)
    return ref
  }

  const unsubscribe = backend.onFieldChange((e) => {
    const ref = refById.get(e.id)
    if (!ref || !fieldSink) return
    const anchorRef = anchorOfNode.get(e.id) || ref
    const fieldRef = interner.api.internString(e.field)
    const fn = fieldSink[TYPED_EVENT[e.kind]]
    if (typeof fn !== 'function') return
    if (e.kind === 'null') fn.call(fieldSink, anchorRef, ref, fieldRef)
    else fn.call(fieldSink, anchorRef, ref, fieldRef, e.value)
  })

  const setProp = (kind) => (anchor, node, prop, value) => {
    resolveAnchor(anchor, 'setNodeProp')
    withIds('setNodeProp', [node], (id) => backend.setField(id, asString(prop), kind, value))
  }
  const setNull = (anchor, node, prop) => setProp('null')(anchor, node, prop)
  const putProp = (anchor, node, name, value) => {
    const kind = idByRef.has(value) ? 'object' : valueKind(value)
    setProp(kind)(anchor, node, name, value)
  }
  const eachProp = (props, fn) => {
    if (!props || typeof props !== 'object') throw new TypeError('props must be a structured-data object')
    for (const key of Object.keys(props)) fn(key, props[key])
  }

  const tm = {
    createNode(anchor, nodeName) {
      resolveAnchor(anchor, 'createNode')
      const ref = {}
      const id = backend.createNode(asString(nodeName))
      adopt(ref, id)
      anchorOfNode.set(id, anchor)
      return ref
    },
    appendNode(anchor, parent, child) {
      resolveAnchor(anchor, 'appendNode')
      withIds('appendNode', [parent, child], (p, c) => backend.append(p, c))
    },
    insertNodeBefore(anchor, parent, newChild, existing) {
      resolveAnchor(anchor, 'insertNodeBefore')
      withIds('insertNodeBefore', [parent, newChild, existing], (p, c, e) => backend.insertBefore(p, c, e))
    },
    removeNode(anchor, parent, child) {
      resolveAnchor(anchor, 'removeNode')
      // The conformance suite passes the removed node itself as parentRef, so the parent is read from the model.
      withIds('removeNode', [parent, child], (_p, c) => {
        forget(backend.remove(backend.parentOf(c), c))
      })
    },
    setNodePropNull: setNull,
    setNodePropBool: setProp('bool'),
    setNodePropInt: setProp('int'),
    setNodePropFloat: setProp('float'),
    setNodePropString: setProp('string'),
    setNodePropObject: setProp('object'),
    setNodePropArray: setProp('array'),
    setNodePropNodeRef: setProp('object'),
    removeNodeProp: setNull,
    updateNodeProps(anchor, node, props) {
      eachProp(props, (key, value) => putProp(anchor, node, key, value))
    },
    removeNodeProps(anchor, node, props) {
      eachProp(props, (key) => setNull(anchor, node, key))
    },
    setFocus(anchor, node, focus) {
      resolveAnchor(anchor, 'setFocus')
      withIds('setFocus', [node], (id) => backend.setFocus(id, Boolean(focus)))
    },
    registerFieldChangeHandler(anchor, node, prop) {
      resolveAnchor(anchor, 'registerFieldChangeHandler')
      withIds('registerFieldChangeHandler', [node], (id) => backend.observe(id, asString(prop)))
    },
    unregisterFieldHandler(anchor, node, prop) {
      resolveAnchor(anchor, 'unregisterFieldHandler')
      withIds('unregisterFieldHandler', [node], (id) => backend.unobserve(id, asString(prop)))
    },
  }

  const updateInput = (kind) => (anchor, field, value) => {
    const id = resolveAnchor(anchor, 'updateAnchorNodeProp')
    backend.setField(id, `in:${asString(field)}`, kind, value)
  }
  const anchorApi = {
    createAnchorNode: (name, ref) => void makeAnchor(asString(name), ref),
    removeAnchorNode(ref) {
      const id = resolveAnchor(ref, 'removeAnchorNode')
      anchorIds.delete(id)
      anchorFields.delete(id)
      forget(backend.remove(backend.parentOf(id), id))
    },
    removeAllAnchorNodes() {
      for (const id of [...anchorIds]) anchorApi.removeAnchorNode(refById.get(id))
    },
    updateAnchorNodePropBool: updateInput('bool'),
    updateAnchorNodePropInt: updateInput('int'),
    updateAnchorNodePropFloat: updateInput('float'),
    updateAnchorNodePropString: updateInput('string'),
    updateAnchorNodePropObject: updateInput('object'),
    updateAnchorNodePropArray: updateInput('array'),
    registerAnchorNodeEventListener(ref, field) {
      const id = resolveAnchor(ref, 'registerAnchorNodeEventListener')
      if (!anchorFields.has(id)) anchorFields.set(id, new Set())
      anchorFields.get(id).add(asString(field))
    },
    unregisterAnchorNodeEventListener(ref, field) {
      anchorFields.get(resolveAnchor(ref, 'unregisterAnchorNodeEventListener'))?.delete(asString(field))
    },
  }

  return {
    tm,
    anchor: anchorApi,
    structuredData: createStructuredData(asString),
    intern: interner.api,
    // The string an interned ref (or a plain string) stands for; throws for anything else.
    asString,
    stats,
    // Takes a node the engine already has (an anchor component built from XML or by BrightScript) as an anchor root and
    // returns its ref; ops that name the ref as the anchor then work on that node.
    adoptAnchor(id) {
      if (!backend.has(id)) throw new TypeError('adoptAnchor: unknown backend id')
      const ref = {}
      anchorIds.add(id)
      adopt(ref, id)
      return ref
    },
    // The sentinel/real anchor every TM op is rooted at; the first call makes it, later calls return it.
    createAnchor() {
      const first = [...anchorIds][0]
      return first === undefined ? makeAnchor('host', {}) : refById.get(first)
    },
    // Where node field changes go (a NodeFieldChangeEvent implementation) and where anchor output changes go
    // (an AnchorManipulationEventApi implementation).
    setFieldChangeEvents(sink) {
      fieldSink = sink
    },
    setAnchorEvents(sink) {
      anchorSink = sink
    },
    // The anchor's input value last written by updateAnchorNodeProp*, as { kind, value } (or undefined).
    getAnchorInput(ref, field) {
      return backend.getField(resolveAnchor(ref, 'getAnchorInput'), `in:${field}`)
    },
    // Engine side of an anchor output: deliver a change when the bundle listens to that field.
    emitAnchorOutput(ref, field, kind, value) {
      const id = resolveAnchor(ref, 'emitAnchorOutput')
      if (!anchorFields.get(id)?.has(field) || !anchorSink) return false
      const fn = anchorSink[ANCHOR_EVENT[kind]]
      if (typeof fn !== 'function') throw new TypeError(`anchor event sink has no handler for kind ${kind}`)
      const fieldRef = interner.api.internString(field)
      if (kind === 'null') fn.call(anchorSink, ref, fieldRef)
      else fn.call(anchorSink, ref, fieldRef, value)
      return true
    },
    dispose: unsubscribe,
  }
}

module.exports = { createTmAdapter, createInterner, createStructuredData, MAX_INTERNED }
