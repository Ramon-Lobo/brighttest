'use strict'
// Engine backend for the RSG 2.0 TM adapter: the same interface as model-backend.js (documented there), implemented
// on the engine's real SceneGraph nodes through sg-facade.js. It runs on the engine's render thread (the thread that
// owns the Scene), so it can only be built and used from an engine extension hook; createHostExtension below gives
// such an extension with every hook wrapped.
//
// Differences from the in-memory model that the engine decides (pinned by test/rsg2-engine-backend.test.js):
//  - every write to an observed field notifies (as the model does), including one that leaves the value unchanged: the
//    engine skips those, so the backend reports the change itself when the engine delivered none.
//  - a field change event reports the kind of the value the field holds (a `float` field written as an int reports
//    `float`); the model reports the kind that was written.
//  - an object value's keys come back lower-cased (BrightScript associative arrays are case-insensitive).
//  - writing null does not delete the field: a typed field keeps (or coerces to its default) its value; an observed
//    field still gets a `null` event.
//  - re-parenting the focused node (or an ancestor of it) drops its focus in the engine; the model keeps it.
//  - `in:<name>` (the adapter's anchor input prefix) is the field `<name>` of the anchor node.
// Ids: a node created through this backend gets the next id; a node the engine or BrightScript made (the Scene, an
// XML child) gets one the first time it is reached through parentOf/childrenOf. Ids are never reused.

const { loadSgFacade } = require('./sg-facade')
const { MAX_NODES } = require('./model-backend')

const INPUT_PREFIX = 'in:'

class EngineBackend {
  // options: { facade, getInterpreter() -> Interpreter } (the interpreter of the hook that is running)
  constructor({ facade, getInterpreter }) {
    if (!facade || typeof getInterpreter !== 'function')
      throw new TypeError('EngineBackend needs { facade, getInterpreter }')
    this.facade = facade
    this.getInterpreter = getInterpreter
    this.nodes = new Map() // id -> engine node
    this.ids = new Map() // engine node -> id
    this.nextId = 1
    this.listeners = new Set()
    this.observed = new Map() // id -> Map(lower-case field -> name as observed)
    this.registered = new Map() // id -> Set(lower-case field) with an engine observer
    this.anchors = new Set()
    this.port = facade.createPort()
  }

  _adopt(node) {
    let id = this.ids.get(node)
    if (id !== undefined) return id
    if (this.nodes.size >= MAX_NODES) throw new Error(`engine-backend: more than ${MAX_NODES} live nodes`)
    id = this.nextId++
    this.nodes.set(id, node)
    this.ids.set(node, id)
    return id
  }

  _node(id) {
    const node = this.nodes.get(id)
    if (!node) throw new Error(`engine-backend: unknown node id ${id}`)
    return node
  }

  _fieldName(field) {
    return field.startsWith(INPUT_PREFIX) ? field.slice(INPUT_PREFIX.length) : field
  }

  createAnchor(name) {
    const scene = this.facade.scene()
    if (!scene)
      throw new Error('engine-backend: the Scene does not exist yet; create anchors after the app has started')
    const node = this.facade.createNode(this.facade.hasNodeType(name) ? name : 'Group', this.getInterpreter())
    this.facade.appendChild(scene, node)
    const id = this._adopt(node)
    this.anchors.add(id)
    return id
  }

  // Takes a node the engine built (an anchor component instantiated from XML) as an anchor root.
  adoptAnchor(node) {
    const id = this._adopt(node)
    this.anchors.add(id)
    return id
  }

  // Registers a component type built from a descriptor ({ name, extends, fields: [{ id, type, alwaysNotify }], onCreate }).
  // Call it before the app's XML is parsed (from the onInit hook); createAnchor(name) then builds that type.
  registerAnchorType(descriptor) {
    this.facade.registerNodeType(descriptor)
  }

  createNode(type) {
    return this._adopt(this.facade.createNode(type, this.getInterpreter()))
  }

  has(id) {
    return this.nodes.has(id)
  }

  typeOf(id) {
    return this.facade.typeOf(this._node(id))
  }

  parentOf(id) {
    const parent = this.facade.parentOf(this._node(id))
    return parent ? this._adopt(parent) : null
  }

  childrenOf(id) {
    return this.facade.childrenOf(this._node(id)).map((c) => this._adopt(c))
  }

  _checkAttach(parent, child) {
    for (let n = parent; n; n = this.facade.parentOf(n)) {
      if (n === child)
        throw new Error(`engine-backend: node ${this.ids.get(child)} cannot be placed under itself or a descendant`)
    }
  }

  append(parentId, childId) {
    const parent = this._node(parentId)
    const child = this._node(childId)
    this._checkAttach(parent, child)
    this.facade.appendChild(parent, child)
  }

  insertBefore(parentId, childId, existingId) {
    const parent = this._node(parentId)
    const child = this._node(childId)
    const existing = this._node(existingId)
    if (this.facade.parentOf(existing) !== parent) {
      throw new Error(`engine-backend: node ${existingId} is not a child of ${parentId}`)
    }
    if (child === existing) throw new Error(`engine-backend: cannot insert node ${childId} before itself`)
    this._checkAttach(parent, child)
    this.facade.insertChild(parent, child, existing)
  }

  remove(parentId, childId) {
    const child = this._node(childId)
    const parent = this.facade.parentOf(child)
    if (parentId !== null && parent !== this.nodes.get(parentId)) {
      throw new Error(`engine-backend: node ${childId} is not a child of ${parentId}`)
    }
    if (parent) this.facade.removeChild(parent, child)
    const removed = []
    const walk = (node) => {
      const id = this.ids.get(node)
      if (id !== undefined) removed.push(id)
      for (const c of this.facade.childrenOf(node)) walk(c)
    }
    walk(child)
    for (const id of removed) this._forget(id)
    return removed
  }

  _forget(id) {
    this.ids.delete(this.nodes.get(id))
    this.nodes.delete(id)
    this.observed.delete(id)
    this.registered.delete(id)
    this.anchors.delete(id)
  }

  // Ends the anchors this backend created: removes them from the Scene and stops event delivery.
  dispose() {
    for (const id of [...this.anchors]) if (this.nodes.has(id)) this.remove(this.parentOf(id), id)
    this.listeners.clear()
  }

  _register(id, node, lower) {
    let set = this.registered.get(id)
    if (!set) this.registered.set(id, (set = new Set()))
    if (set.has(lower)) return
    this.facade.observe(node, lower, this.port, this.getInterpreter())
    set.add(lower)
  }

  observe(id, field) {
    const node = this._node(id)
    const name = this._fieldName(field)
    const lower = name.toLowerCase()
    let fields = this.observed.get(id)
    if (!fields) this.observed.set(id, (fields = new Map()))
    fields.set(lower, name)
    // A field the node does not have yet cannot be observed in the engine: it is registered by the write that creates it.
    if (this.facade.hasField(node, name)) this._register(id, node, lower)
  }

  unobserve(id, field) {
    this._node(id)
    this.observed.get(id)?.delete(this._fieldName(field).toLowerCase())
  }

  getField(id, field) {
    return this.facade.readField(this._node(id), this._fieldName(field))
  }

  setField(id, field, kind, value) {
    const node = this._node(id)
    const name = this._fieldName(field)
    const lower = name.toLowerCase()
    const watched = this.observed.get(id)?.get(lower)
    const isNull = kind === null || kind === 'null'
    if (isNull) {
      if (this.facade.hasField(node, name)) this.facade.writeField(node, name, 'null')
    } else {
      this.facade.writeField(node, name, kind, value)
      // A field that did not exist when observe() ran has an engine observer from the first write that finds it (the
      // write that created it is reported below, since the observer came too late for it).
      if (watched !== undefined) this._register(id, node, lower)
    }
    const delivered = this.pump()
    if (watched === undefined || delivered.some((e) => e.id === id && e.field === watched)) return
    // Every write to an observed field notifies, as in the model: the engine skips a write that leaves the value as it was
    // (and has no event for the write that created the field, or for a null), so the change is reported here.
    const read = isNull ? { kind: 'null', value: undefined } : this.facade.readField(node, name)
    this._emit({ id, field: watched, kind: read.kind, value: read.value })
  }

  setFocus(id, focus) {
    this.facade.setFocus(this._node(id), focus)
  }

  focusedId() {
    const node = this.facade.focused()
    return node && this.ids.has(node) ? this.ids.get(node) : null
  }

  onFieldChange(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  _emit(event) {
    for (const listener of [...this.listeners]) listener(event)
  }

  // Delivers the field changes the engine queued since the last call (writes made by BrightScript included). Writes made
  // through this backend pump themselves; an extension hook calls this to pick up the rest.
  pump() {
    const delivered = []
    for (const e of this.facade.drain(this.port)) {
      const id = this.ids.get(e.node)
      const name = id === undefined ? undefined : this.observed.get(id)?.get(e.field.toLowerCase())
      if (name === undefined) continue
      const event = { id, field: name, kind: e.kind, value: e.value }
      delivered.push(event)
      this._emit(event)
    }
    return delivered
  }
}

// An engine extension class whose every hook is wrapped: a throw is passed to options.onError (default: one line on
// stderr), the extension disables itself, and the app goes on. An unwrapped throw ends the app with a crash exit.
// options: { engineMain, name, loadFacade (default: sg-facade's loadSgFacade), onInit(ctx), isReady(ctx), onReady(ctx), onPump(ctx), onError(error, hook, ctx) }
//  - onInit runs once the facade loaded (register node types here: it is before the app's XML is parsed).
//  - onReady runs once, on the first tick or message-loop pass where the Scene exists and isReady(ctx) (default: true)
//    holds. The Scene exists while CreateScene is still building it, with its interface fields still `invalid`: pass an
//    isReady that checks a field of your Scene component when onReady reads or writes through the app's own nodes.
//  - onPump runs on every later tick and message-loop pass.
// ctx: { facade, interp, state }. Task threads get no-op hooks; a hook that fires while another of this extension's hooks
// is running (a write that runs BrightScript observers ticks the interpreter) does nothing.
function createHostExtension(options) {
  const { engineMain, name = 'bt-rsg2-host', loadFacade = loadSgFacade } = options
  const report =
    options.onError ||
    ((e, hook) => process.stderr.write(`rsg2-host: ${hook} failed, host disabled: ${e && e.stack ? e.stack : e}\n`))
  const ctx = { facade: null, interp: null, state: undefined }
  let disabled = false
  let ready = false
  let busy = false

  const guard = (hook, fn) => (interp) => {
    // A write from a hook can run BrightScript observers, which tick the interpreter: no hook runs inside another.
    if (disabled || busy) return undefined
    busy = true
    try {
      ctx.interp = interp
      if (!ctx.facade) ctx.facade = loadFacade({ engineMain })
      if (ctx.facade.inTaskThread()) return undefined
      return fn(interp)
    } catch (e) {
      disabled = true
      try {
        report(e, hook, ctx)
      } catch (e2) {
        process.stderr.write(`rsg2-host: error handler failed: ${e2 && e2.message}\n`)
      }
      return undefined
    } finally {
      busy = false
    }
  }
  const pump = () => {
    if (!ready) {
      if (!options.onReady || !ctx.facade.scene() || (options.isReady && !options.isReady(ctx))) return
      ready = true
      options.onReady(ctx)
    } else if (options.onPump) {
      options.onPump(ctx)
    }
  }

  class BrightScriptExtension {
    constructor() {
      this.name = name
      this.version = '1'
    }
  }
  BrightScriptExtension.prototype.onInit = guard('onInit', () => options.onInit && options.onInit(ctx))
  BrightScriptExtension.prototype.tick = guard('tick', pump)
  BrightScriptExtension.prototype.onMessageLoop = guard('onMessageLoop', pump)
  // The other hooks the engine defines do nothing for this extension; they are listed so none is left unguarded.
  BrightScriptExtension.prototype.onBeforeExecute = guard('onBeforeExecute', () => undefined)
  BrightScriptExtension.prototype.updateSourceMap = guard('updateSourceMap', () => undefined)
  BrightScriptExtension.prototype.execTask = guard('execTask', () => undefined)
  return { BrightScriptExtension, ctx }
}

module.exports = { EngineBackend, createHostExtension, INPUT_PREFIX }
