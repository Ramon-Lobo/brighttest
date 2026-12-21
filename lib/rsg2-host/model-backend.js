'use strict'
// In-memory node tree behind the RSG 2.0 TM adapter (lib/rsg2-host/tm-adapter.js). It is the backend the adapter is
// tested against and later the test double for the engine backend: both implement the same small interface.
//
// Backend interface (ids are plain integers; the adapter owns object refs):
//   createAnchor(name) -> rootId            a root node every op of one anchor hangs from
//   createNode(type) -> id
//   append(parentId, childId)               a child with a parent is moved
//   insertBefore(parentId, childId, existingId)
//   remove(parentId, childId) -> ids[]      the removed subtree; its ids are dead afterwards and never reused
//   has(id) -> boolean                      false for a removed or never-created id
//   setField(id, field, kind, value)        kind: null|bool|int|float|string|object|array
//   observe(id, field) / unobserve(id, field)
//   setFocus(id, focus)
//   onFieldChange(listener) -> unsubscribe  listener({id, field, kind, value}) for observed fields only
//
// Every write to an observed field notifies, including a write of the value the field already holds: the model does not
// guess whether the device suppresses equal writes (device-qa case, see the design doc).

const MAX_NODES = 1_000_000

class ModelBackend {
  constructor() {
    this.nodes = new Map()
    this.nextId = 1
    this.listeners = new Set()
    this.focusedId = null
  }

  _node(id) {
    const node = this.nodes.get(id)
    if (!node) throw new Error(`model-backend: unknown node id ${id}`)
    return node
  }

  _add(type) {
    if (this.nodes.size >= MAX_NODES) throw new Error(`model-backend: more than ${MAX_NODES} live nodes`)
    const id = this.nextId++
    this.nodes.set(id, { id, type, parent: null, children: [], fields: new Map(), observed: new Set() })
    return id
  }

  createAnchor(name) {
    return this._add(`anchor:${name}`)
  }

  createNode(type) {
    return this._add(type)
  }

  has(id) {
    return this.nodes.has(id)
  }

  typeOf(id) {
    return this._node(id).type
  }

  parentOf(id) {
    return this._node(id).parent
  }

  childrenOf(id) {
    return this._node(id).children.slice()
  }

  _detach(node) {
    if (node.parent === null) return
    const siblings = this.nodes.get(node.parent).children
    siblings.splice(siblings.indexOf(node.id), 1)
    node.parent = null
  }

  _checkAttach(parentId, childId) {
    for (let id = parentId; id !== null; id = this._node(id).parent) {
      if (id === childId)
        throw new Error(`model-backend: node ${childId} cannot be placed under itself or a descendant`)
    }
  }

  append(parentId, childId) {
    const parent = this._node(parentId)
    const child = this._node(childId)
    this._checkAttach(parentId, childId)
    this._detach(child)
    child.parent = parentId
    parent.children.push(childId)
  }

  insertBefore(parentId, childId, existingId) {
    const parent = this._node(parentId)
    const child = this._node(childId)
    if (this._node(existingId).parent !== parentId) {
      throw new Error(`model-backend: node ${existingId} is not a child of ${parentId}`)
    }
    this._checkAttach(parentId, childId)
    this._detach(child)
    child.parent = parentId
    parent.children.splice(parent.children.indexOf(existingId), 0, childId)
  }

  remove(parentId, childId) {
    const child = this._node(childId)
    if (child.parent !== parentId) throw new Error(`model-backend: node ${childId} is not a child of ${parentId}`)
    this._detach(child)
    const removed = []
    const walk = (node) => {
      removed.push(node.id)
      for (const cid of node.children) walk(this.nodes.get(cid))
    }
    walk(child)
    for (const id of removed) {
      this.nodes.delete(id)
      if (this.focusedId === id) this.focusedId = null
    }
    return removed
  }

  observe(id, field) {
    this._node(id).observed.add(field)
  }

  unobserve(id, field) {
    this._node(id).observed.delete(field)
  }

  getField(id, field) {
    const slot = this._node(id).fields.get(field)
    return slot ? { kind: slot.kind, value: slot.value } : undefined
  }

  setField(id, field, kind, value) {
    const node = this._node(id)
    if (kind === null) node.fields.delete(field)
    else node.fields.set(field, { kind, value })
    if (!node.observed.has(field)) return
    const event = { id, field, kind: kind === null ? 'null' : kind, value: kind === null ? undefined : value }
    for (const listener of [...this.listeners]) listener(event)
  }

  setFocus(id, focus) {
    this._node(id)
    if (focus) this.focusedId = id
    else if (this.focusedId === id) this.focusedId = null
  }

  onFieldChange(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

module.exports = { ModelBackend, MAX_NODES }
