'use strict'
// The one file that reaches into the engine's SceneGraph extension for the RSG 2.0 host (node creation, child edits,
// field read/write, observers, focus, component-type registration). Nothing else in lib/rsg2-host/ may require the
// engine or touch an engine class; engine-backend.js and the tests go through the object loadSgFacade returns.
//
// The engine does not document these exports: they are the same module instances the engine itself loaded (the facade
// requires brs.node.js and brs-sg.node.js by absolute path, so Node's module cache hands out one copy per thread). A
// repin can move or rename them, so loadSgFacade probes every export and member it relies on first and fails closed,
// naming what is missing, instead of failing later inside a render tick.
//
// Child removal: `Node#removeChildByReference` is protected in the engine's source, so the facade uses the public
// `removeChildrenAtIndex(index, count)` with the child's index in `getNodeChildren()`.
// Observers: one RoMessagePort per backend, observers registered in "permanent" scope (the port form needs no host node
// and survives the registering interpreter's scope). The engine has no public way to remove one permanent observer, so
// an unobserved field keeps its engine observer and the backend drops the events (engine-backend.js).

const fs = require('fs')
const path = require('path')

const SG_FILE = 'brs-sg.node.js'
const BRS_TYPES = [
  'BrsString',
  'BrsBoolean',
  'BrsInvalid',
  'Int32',
  'Int64',
  'Float',
  'Double',
  'RoArray',
  'RoAssociativeArray',
  'RoMessagePort',
]
const SG_EXPORTS = ['sgRoot', 'createNode', 'SGNodeFactory', 'Node', 'Group']
const NODE_METHODS = [
  'appendChildToParent',
  'insertChildAtIndex',
  'removeChildrenAtIndex',
  'getNodeChildren',
  'getNodeParent',
  'setNodeFocus',
  'addObserver',
  'getValue',
  'setValue',
  'addNodeField',
  'hasNodeField',
]
const MAX_FIELD_DEPTH = 32

class SgFacadeCapabilityError extends Error {
  constructor(missing, engineVersion) {
    super(
      `rsg2-host: this engine${engineVersion ? ` (${engineVersion})` : ''} lacks what the V8 host needs: ` +
        `${missing.join(', ')}. The host relies on SceneGraph internals and has to be re-checked after an engine ` +
        'repin (lib/rsg2-host/sg-facade.js); run without the host or pin an engine that provides them.',
    )
    this.name = 'SgFacadeCapabilityError'
    this.code = 'BT-RSG2-ENGINE-CAPS'
    this.missing = missing
  }
}

// Returns the list of engine exports and members the facade needs and `brs`/`sg` do not have (empty when all present).
function probeSgFacade(brs, sg) {
  const missing = []
  const types = brs && brs.types
  if (!types || !types.ValueKind) missing.push('brs.types.ValueKind')
  for (const name of BRS_TYPES) {
    if (!types || (typeof types[name] !== 'function' && typeof types[name] !== 'object'))
      missing.push(`brs.types.${name}`)
  }
  for (const name of ['jsValueOf', 'isUnboxable', 'registerExtension']) {
    if (!brs || typeof brs[name] !== 'function') missing.push(`brs.${name}`)
  }
  for (const name of SG_EXPORTS) {
    if (!sg || sg[name] === undefined || sg[name] === null) missing.push(`sg.${name}`)
  }
  const proto = sg && sg.Node && sg.Node.prototype
  for (const name of NODE_METHODS) {
    if (!proto || typeof proto[name] !== 'function') missing.push(`Node#${name}`)
  }
  const root = sg && sg.sgRoot
  if (root && (typeof root.inTaskThread !== 'function' || !('scene' in root) || !('focused' in root))) {
    missing.push('sgRoot.scene/focused/inTaskThread')
  }
  const factory = sg && sg.SGNodeFactory
  if (factory && (typeof factory.addNodeTypes !== 'function' || typeof factory.createNode !== 'function')) {
    missing.push('SGNodeFactory.addNodeTypes/createNode')
  }
  return missing
}

function engineVersionOf(engineMain) {
  try {
    const pkg = path.join(path.dirname(path.dirname(engineMain)), 'package.json')
    const parsed = JSON.parse(fs.readFileSync(pkg, 'utf8'))
    return typeof parsed.version === 'string' ? parsed.version : ''
  } catch {
    return '' // the version only decorates the error message
  }
}

function loadModules({ engineMain, modules }) {
  if (modules) return { brs: modules.brs, sg: modules.sg, version: '' }
  if (typeof engineMain !== 'string' || !path.isAbsolute(engineMain)) {
    throw new TypeError('loadSgFacade needs { engineMain: <absolute path of the engine brs.node.js> }')
  }
  const sgFile = path.join(path.dirname(engineMain), SG_FILE)
  if (!fs.existsSync(engineMain) || !fs.existsSync(sgFile)) {
    throw new SgFacadeCapabilityError([`${engineMain} and ${sgFile} must both exist`], '')
  }
  return { brs: require(engineMain), sg: require(sgFile), version: engineVersionOf(engineMain) }
}

function createValueCodec(brs) {
  const T = brs.types
  const toBrs = (value, depth = 0) => {
    if (depth > MAX_FIELD_DEPTH) throw new RangeError('rsg2-host: structured value nested deeper than 32 levels')
    if (value === null || value === undefined) return T.BrsInvalid.Instance
    if (typeof value === 'boolean') return T.BrsBoolean.from(value)
    if (typeof value === 'string') return new T.BrsString(value)
    if (typeof value === 'number') return numberToBrs(T, value)
    if (Array.isArray(value)) return new T.RoArray(value.map((v) => toBrs(v, depth + 1)))
    if (typeof value === 'object') {
      const members = Object.keys(value).map((key) => ({
        name: new T.BrsString(key),
        value: toBrs(value[key], depth + 1),
      }))
      return new T.RoAssociativeArray(members)
    }
    throw new TypeError(`rsg2-host: cannot convert a ${typeof value} to a SceneGraph value`)
  }
  // Values read from a node can be boxed (a class default a node still shares comes back as roBoolean, roString ...):
  // unbox first, then decide by the engine's ValueKind, never by instanceof.
  const K = brs.types.ValueKind
  const kindOf = (value) => {
    switch (value.kind) {
      case K.Boolean:
        return 'bool'
      case K.String:
        return 'string'
      case K.Int32:
      case K.Int64:
        return 'int'
      case K.Float:
      case K.Double:
        return 'float'
      case K.Object:
        if (Array.isArray(value.elements)) return 'array'
        return value.elements instanceof Map ? 'object' : 'null'
      default:
        return 'null'
    }
  }
  const fromBrs = (brsValue) => {
    const value = brs.isUnboxable(brsValue) ? brsValue.unbox() : brsValue
    const kind = kindOf(value)
    return { kind, value: kind === 'null' ? undefined : brs.jsValueOf(value) }
  }
  return { toBrs, fromBrs }
}

function numberToBrs(T, value) {
  if (!Number.isFinite(value)) throw new RangeError('rsg2-host: a non-finite number cannot be written to a field')
  if (!Number.isInteger(value)) return new T.Float(value)
  return value >= -2147483648 && value <= 2147483647 ? new T.Int32(value) : new T.Int64(value)
}

// Builds the typed value written for one backend kind (the adapter's `kind` names the TM setter that was used).
function brsForKind(T, codec, kind, value) {
  switch (kind) {
    case 'null':
      return T.BrsInvalid.Instance
    case 'bool':
      return T.BrsBoolean.from(Boolean(value))
    case 'int':
      return numberToBrs(T, Math.trunc(Number(value)))
    case 'float':
      return new T.Float(Number(value))
    case 'string':
      return new T.BrsString(String(value))
    case 'object':
    case 'array':
      return codec.toBrs(value)
    default:
      throw new TypeError(`rsg2-host: unknown value kind ${kind}`)
  }
}

function createNodeOps(sg) {
  const childrenOf = (node) => node.getNodeChildren().filter((c) => c instanceof sg.Node)
  const parentOf = (node) => {
    const p = node.getNodeParent()
    return p instanceof sg.Node ? p : null
  }
  return {
    childrenOf,
    parentOf,
    appendChild: (parent, child) => {
      if (!parent.appendChildToParent(child)) throw new Error('rsg2-host: the engine refused appendChild')
    },
    insertChild(parent, child, before) {
      const index = parent.getNodeChildren().indexOf(before)
      if (index < 0) throw new Error('rsg2-host: insertBefore target is not a child of the parent')
      if (!parent.insertChildAtIndex(child, index)) throw new Error('rsg2-host: the engine refused insertChild')
    },
    removeChild(parent, child) {
      const index = parent.getNodeChildren().indexOf(child)
      if (index < 0) throw new Error('rsg2-host: remove target is not a child of the parent')
      if (!parent.removeChildrenAtIndex(index, 1)) throw new Error('rsg2-host: the engine refused removeChild')
    },
  }
}

// Registers a node type (an anchor component) the engine's factory builds from a descriptor:
//   { name, extends = 'Group', fields: [{ id, type, alwaysNotify = false }], onCreate(node) }
function createTypeRegistrar(sg, registered) {
  return function registerNodeType(descriptor) {
    const { name, fields = [], onCreate } = descriptor || {}
    const base = (descriptor && descriptor.extends) || 'Group'
    const Base = sg[base]
    if (typeof name !== 'string' || !name) throw new TypeError('rsg2-host: a node type needs a name')
    if (typeof Base !== 'function' || !(Base === sg.Node || Base.prototype instanceof sg.Node)) {
      throw new TypeError(`rsg2-host: cannot extend "${base}": not a SceneGraph node class`)
    }
    registered.add(name.toLowerCase())
    sg.SGNodeFactory.addNodeTypes([
      [
        name,
        (nodeName) => {
          const node = new Base([], nodeName)
          for (const f of fields) node.addNodeField(f.id, f.type, Boolean(f.alwaysNotify))
          if (onCreate) onCreate(node)
          return node
        },
      ],
    ])
  }
}

function loadSgFacade(options = {}) {
  const { brs, sg, version } = loadModules(options)
  const missing = probeSgFacade(brs, sg)
  if (missing.length > 0) throw new SgFacadeCapabilityError(missing, version)
  const T = brs.types
  const codec = createValueCodec(brs)
  const ops = createNodeOps(sg)
  const registered = new Set()
  const isNode = (x) => x instanceof sg.Node

  return {
    engineVersion: version,
    isNode,
    inTaskThread: () => sg.sgRoot.inTaskThread(),
    scene: () => (isNode(sg.sgRoot.scene) ? sg.sgRoot.scene : null),
    focused: () => (isNode(sg.sgRoot.focused) ? sg.sgRoot.focused : null),
    typeOf: (node) => String(node.nodeSubtype),
    createNode(type, interp) {
      const node = sg.createNode(type, interp)
      if (!isNode(node)) throw new Error(`rsg2-host: the engine cannot create a node of type "${type}"`)
      return node
    },
    registerNodeType: createTypeRegistrar(sg, registered),
    hasNodeType: (name) => registered.has(String(name).toLowerCase()),
    ...ops,
    hasField: (node, field) => node.hasNodeField(field),
    readField(node, field) {
      if (!node.hasNodeField(field)) return undefined
      return codec.fromBrs(node.getValue(field))
    },
    // Writes a field, creating it from the value's type when the node has none. Returns true when it created the field.
    writeField(node, field, kind, value) {
      const created = !node.hasNodeField(field)
      node.setValue(field, brsForKind(T, codec, kind, value), created ? false : undefined)
      return created
    },
    createPort: () => new T.RoMessagePort(),
    observe(node, field, port, interp) {
      if (!node.addObserver(interp, 'permanent', new T.BrsString(field), port).toBoolean()) {
        throw new Error(`rsg2-host: the engine refused to observe "${field}"`)
      }
    },
    // Takes every event waiting on `port`: [{ node, field, kind, value }] in arrival order.
    drain(port) {
      const events = []
      for (let msg = port.getNextMessage(); msg && msg !== T.BrsInvalid.Instance; msg = port.getNextMessage()) {
        if (!(msg.node instanceof sg.Node) || !msg.fieldName) continue
        events.push({ node: msg.node, field: msg.fieldName.getValue(), ...codec.fromBrs(msg.fieldValue) })
      }
      return events
    },
    setFocus(node, focus) {
      node.setNodeFocus(Boolean(focus))
    },
  }
}

module.exports = { loadSgFacade, probeSgFacade, SgFacadeCapabilityError, SG_FILE }
