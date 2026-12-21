'use strict'
// The one file that will reach into the engine's SceneGraph extension (node creation, field read/write, observers,
// focus) for the engine backend. Slice S1 has no engine backend: every entry point fails closed so nothing can use a
// half-wired facade. Slice S2 replaces this body; no other file in lib/rsg2-host/ may require the engine.

function loadSgFacade() {
  throw new Error('rsg2-host sg-facade: engine access is not implemented yet; only the in-memory model backend exists')
}

module.exports = { loadSgFacade }
