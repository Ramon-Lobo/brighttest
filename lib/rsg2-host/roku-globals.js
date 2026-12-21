'use strict'
// The `roku.*` globals a built RSG 2.0 bundle reads, and the object it hands back through `roku.Setup.initApiObject`
// (the bundle's side of the seam). This is the provider side of Roku's frozen bridge contract (TM v1); the surrounding
// `roku` members are not frozen, so what is provided is only what a bundle has been seen to touch, and anything else
// fails closed with code BT-RSG2-UNSUPPORTED instead of returning undefined.
//
// Pure and thread-agnostic: it never touches the engine or a worker. Every call the bundle makes that has to reach the
// SceneGraph (tree edits, anchor output writes) is recorded as an op and sent through `send` in batches; ops flush when
// the bundle ends a transaction (roku.Transaction.end) or when the scheduled flush runs. The reverse direction (anchor
// input writes, node field changes, anchor creation) arrives through deliver(message), which calls the objects the bundle
// passed to initApiObject. ts-worker.js runs this in a worker; collectDeclarations (bundle-vm.js) runs it with a send that
// only records component declarations.
//
// Wire format (structured-clone safe; refs travel as handles):
//   to the host:   { t: 'ready' } | { t: 'ops', ops } | { t: 'log', level, text } | { t: 'error', code, message }
//     op = { tm: <TreeManipulationApi method>, args: [[tag, value]...], h? }   tag: 'r' node/anchor handle, 's' string, 'v' plain
//        | { ev: <AnchorManipulationEventApi method>, args: [handle, field, value?] }
//   from the host: { t: 'createAnchor', h, name, outputs } | { t: 'input', h, field, kind, value } |
//                  { t: 'nodeField', anchor, node, field, kind, value } | { t: 'removeAnchor', h }

const { createInterner, createStructuredData } = require('./tm-adapter')

const TM_METHODS = [
  'createNode',
  'appendNode',
  'insertNodeBefore',
  'removeNode',
  'setNodePropNull',
  'setNodePropBool',
  'setNodePropInt',
  'setNodePropFloat',
  'setNodePropString',
  'setNodePropObject',
  'setNodePropArray',
  'setNodePropNodeRef',
  'removeNodeProp',
  'updateNodeProps',
  'removeNodeProps',
  'setFocus',
  'registerFieldChangeHandler',
  'unregisterFieldHandler',
]
const KINDS = {
  null: 'Null',
  bool: 'Bool',
  int: 'Int',
  float: 'Float',
  string: 'String',
  object: 'Object',
  array: 'Array',
}
const EVENT_METHODS = Object.values(KINDS).map((k) => `onAnchorNode${k}PropChange`)
const FIELD_ADDERS = {
  addBooleanField: 'bool',
  addIntField: 'int',
  addFloatField: 'float',
  addStringField: 'string',
  addObjectField: 'object',
  addArrayField: 'array',
}
// Members a bundle probes with a typeof/optional-chain check and copes with when they are absent.
const OPTIONAL_MEMBERS = new Set([
  '__rsgCompat',
  'hasFeature',
  'perfetto',
  'TmErrorReason',
  'MemoryLevel',
  'UIResolutionName',
  'then',
  'toJSON',
])
const LOG_LEVELS = { TRACE: 0, DEBUG: 1, INFO: 2, WARN: 3, ERROR: 4, FATAL: 5 }
const MAX_LOG_CHARS = 4096
const MAX_OPS_PER_BATCH = 20000

class HostCodedError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}
const unsupported = (what) =>
  new HostCodedError(
    'BT-RSG2-UNSUPPORTED',
    `the bundle used ${what}, which the TypeScript host does not provide (BT-RSG2-UNSUPPORTED)`,
  )

// options: { send(message), schedule(fn) (default: no scheduled flush) }
function createRokuGlobals(options) {
  const { send } = options
  const schedule = options.schedule || (() => {})
  const interner = createInterner()
  const { asString } = interner
  const sd = createStructuredData(asString)
  const declarations = []
  const handles = new WeakMap() // ref object -> handle
  const refs = new Map() // handle -> ref object (anchors the host named and nodes the bundle made)
  let pending = []
  let flushScheduled = false
  let nextNode = 1
  let bundleApi = null
  let errorCallback = null

  const makeRef = (handle) => {
    const ref = {}
    handles.set(ref, handle)
    refs.set(handle, ref)
    return ref
  }
  const flush = () => {
    flushScheduled = false
    while (pending.length) {
      const batch = pending.splice(0, MAX_OPS_PER_BATCH)
      send({ t: 'ops', ops: batch })
    }
  }
  const enqueue = (op) => {
    pending.push(op)
    if (!flushScheduled) {
      flushScheduled = true
      schedule(flush)
    }
  }
  // Tags: 'r' a node or anchor handle, 's' an interned string (sent as its text), 'v' plain data.
  const encode = (value) => {
    if (value && typeof value === 'object') {
      if (handles.has(value)) return ['r', handles.get(value)]
      try {
        return ['s', asString(value)]
      } catch {
        return ['v', value] // not an interned ref: a structured-data object or array
      }
    }
    return ['v', value]
  }

  const tm = {}
  for (const name of TM_METHODS) {
    tm[name] = (...args) => {
      const op = { tm: name, args: args.map(encode) }
      if (name === 'createNode') {
        op.h = `n${nextNode++}`
        enqueue(op)
        return makeRef(op.h)
      }
      enqueue(op)
      return undefined
    }
  }
  const anchorEvents = {}
  for (const name of EVENT_METHODS) {
    anchorEvents[name] = (anchorRef, fieldRef, value) => {
      if (!handles.has(anchorRef))
        throw new HostCodedError('BT-RSG2-BAD-REF', `${name}: not an anchor ref the host issued`)
      enqueue({ ev: name, args: [handles.get(anchorRef), asString(fieldRef), value] })
    }
  }

  const declarationFor = (nameRef) => {
    const name = asString(nameRef)
    const found = declarations.find((d) => d.name === name)
    if (!found) throw new HostCodedError('BT-RSG2-BAD-DECLARATION', `field added to "${name}" before declareComponent`)
    return found
  }
  const declare = {
    declareComponent(nameRef, baseRef) {
      declarations.push({ name: asString(nameRef), extends: asString(baseRef), fields: [] })
    },
    commit() {},
  }
  for (const [method, type] of Object.entries(FIELD_ADDERS)) {
    declare[method] = (nameRef, fieldRef, optional, output) => {
      declarationFor(nameRef).fields.push({
        id: asString(fieldRef),
        type,
        optional: Boolean(optional),
        output: Boolean(output),
      })
    }
  }

  const loggerRef = (name) => ({ name: String(name) })
  const singletons = {
    LoggerAPI: {
      getLoggerRef: loggerRef,
      logDevConsole(ref, level, message) {
        const text = String(message)
        send({ t: 'log', level, text: text.length > MAX_LOG_CHARS ? `${text.slice(0, MAX_LOG_CHARS)}...` : text })
      },
    },
  }

  const members = {
    InternStringApi: interner.api,
    TreeManipulationApi: tm,
    AnchorManipulationEventApi: anchorEvents,
    ComponentDeclarationApi: declare,
    StructuredDataApi: sd,
    LogLevel: LOG_LEVELS,
    Transaction: {
      start() {},
      end() {
        flush()
      },
      setErrorCallback(callback) {
        errorCallback = typeof callback === 'function' ? callback : null
      },
    },
    Setup: {
      initApiObject(api) {
        for (const key of ['anchorNode', 'structuredData', 'treeManipulation']) {
          if (!api || typeof api[key] !== 'object' || api[key] === null)
            throw new HostCodedError('BT-RSG2-BAD-SETUP', `roku.Setup.initApiObject: ${key} is missing`)
        }
        bundleApi = api
        send({ t: 'ready' })
      },
    },
    getRuntimeSingletonSync(name) {
      if (!Object.prototype.hasOwnProperty.call(singletons, name))
        throw unsupported(`roku.getRuntimeSingletonSync("${name}")`)
      return singletons[name]
    },
  }
  const roku = new Proxy(members, {
    get(target, key) {
      if (typeof key === 'symbol') return undefined
      if (Object.prototype.hasOwnProperty.call(target, key)) return target[key]
      if (OPTIONAL_MEMBERS.has(key)) return undefined
      throw unsupported(`roku.${key}`)
    },
    has: (target, key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(target, key),
  })

  // A host value (plain data) as a value of the bundle's own structured-data API.
  const toSd = (value) => {
    const api = bundleApi.structuredData
    if (Array.isArray(value)) {
      const arr = api.createArray()
      for (const item of value) appendTo(api, arr, item, toSd)
      return arr
    }
    const obj = api.createObject()
    for (const key of Object.keys(value)) insertInto(api, obj, key, value[key], toSd)
    return obj
  }

  const need = (handle) => {
    const ref = refs.get(handle)
    if (!ref) throw new HostCodedError('BT-RSG2-BAD-REF', `the host named an unknown ref ${handle}`)
    return ref
  }
  const valueFor = (kind, value) => (kind === 'object' || kind === 'array' ? toSd(value) : value)
  const handlers = {
    createAnchor(m) {
      const ref = makeRef(m.h)
      bundleApi.anchorNode.createAnchorNode(interner.api.internString(m.name), ref)
      for (const field of m.outputs || []) {
        bundleApi.anchorNode.registerAnchorNodeEventListener(ref, interner.api.internString(field))
      }
    },
    removeAnchor(m) {
      bundleApi.anchorNode.removeAnchorNode(need(m.h))
    },
    input(m) {
      if (m.kind === 'null') return // the contract has no null input update
      const fn = bundleApi.anchorNode[`updateAnchorNodeProp${KINDS[m.kind]}`]
      if (typeof fn !== 'function') throw unsupported(`an anchor input of kind ${m.kind}`)
      fn.call(bundleApi.anchorNode, need(m.h), interner.api.internString(m.field), valueFor(m.kind, m.value))
    },
    nodeField(m) {
      const fn = bundleApi.treeManipulation[`onNode${KINDS[m.kind]}FieldChange`]
      if (typeof fn !== 'function') throw unsupported(`a node field change of kind ${m.kind}`)
      const args = [need(m.anchor), need(m.node), interner.api.internString(m.field)]
      if (m.kind !== 'null') args.push(valueFor(m.kind, m.value))
      fn.apply(bundleApi.treeManipulation, args)
    },
  }

  return {
    roku,
    declarations,
    flush,
    isReady: () => bundleApi !== null,
    hasErrorCallback: () => errorCallback !== null,
    // Hands one host message to the bundle. A throw is reported to the host as an error message, never swallowed.
    deliver(message) {
      try {
        if (!bundleApi)
          throw new HostCodedError('BT-RSG2-NOT-READY', 'the bundle has not called roku.Setup.initApiObject')
        const handler = handlers[message.t]
        if (!handler) throw new HostCodedError('BT-RSG2-BAD-MESSAGE', `unknown host message "${message.t}"`)
        handler(message)
        flush()
      } catch (e) {
        send({ t: 'error', code: e.code || 'BT-RSG2-BUNDLE-ERROR', message: e && e.message ? e.message : String(e) })
      }
    },
  }
}

function insertInto(api, obj, key, value, toSd) {
  if (value === null || value === undefined) return api.insertNull(obj, key)
  if (typeof value === 'boolean') return api.insertBool(obj, key, value)
  if (typeof value === 'number')
    return Number.isInteger(value) ? api.insertInt(obj, key, value) : api.insertFloat(obj, key, value)
  if (typeof value === 'string') return api.insertString(obj, key, value)
  return Array.isArray(value) ? api.insertArray(obj, key, toSd(value)) : api.insertObject(obj, key, toSd(value))
}

function appendTo(api, arr, value, toSd) {
  if (value === null || value === undefined) return api.appendNull(arr)
  if (typeof value === 'boolean') return api.appendBool(arr, value)
  if (typeof value === 'number')
    return Number.isInteger(value) ? api.appendInt(arr, value) : api.appendFloat(arr, value)
  if (typeof value === 'string') return api.appendString(arr, value)
  return Array.isArray(value) ? api.appendArray(arr, toSd(value)) : api.appendObject(arr, toSd(value))
}

module.exports = { createRokuGlobals, HostCodedError, TM_METHODS, EVENT_METHODS, KINDS, MAX_LOG_CHARS }
