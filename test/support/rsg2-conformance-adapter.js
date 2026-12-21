'use strict'
// Wraps lib/rsg2-host/tm-adapter.js into the ConformanceAdapter shape Roku's TM v1 suite drives
// ({ tm, anchor, structuredData, intern, probe, createAnchor }). The probe is the suite's non-frozen harness; it lives
// here, not in lib/, because production code has no use for it.
const { createTmAdapter } = require('../../lib/rsg2-host/tm-adapter')
const { ModelBackend } = require('../../lib/rsg2-host/model-backend')

function makeOurAdapter({ backend = new ModelBackend() } = {}) {
  const adapter = createTmAdapter({ backend })
  const listeners = new Set()
  const resolve = (ref) => ref.s
  const notify = (kind) => (anchor, nodeRef, fieldRef, value) => {
    const record = { nodeRef, field: resolve(fieldRef), kind }
    if (kind !== 'null') record.value = value
    for (const l of [...listeners]) l(record)
  }
  const kinds = ['null', 'bool', 'int', 'float', 'string', 'object', 'array']
  const sink = {}
  for (const k of kinds) sink[`onNode${k[0].toUpperCase()}${k.slice(1)}FieldChange`] = notify(k)
  adapter.setFieldChangeEvents(sink)
  return {
    tm: adapter.tm,
    anchor: adapter.anchor,
    structuredData: adapter.structuredData,
    intern: adapter.intern,
    createAnchor: () => adapter.createAnchor(),
    adapter,
    backend,
    probe: {
      onFieldChange(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      resolveString: resolve,
      reset() {
        listeners.clear()
      },
    },
  }
}

module.exports = { makeOurAdapter }
