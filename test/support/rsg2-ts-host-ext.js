'use strict'
// Engine extension module for the TypeScript host tests (test/support/rsg2-engine-launch.js loads it into the render
// thread). BT_RSG2_ENGINE: the engine's brs.node.js; BT_RSG2_BUNDLE: the bundle file; BT_RSG2_TIMEOUT_MS: the host's wait per round trip.
const { createTsHostExtension } = require('../../lib/rsg2-host/ts-host')

const { BrightScriptExtension } = createTsHostExtension({
  engineMain: process.env.BT_RSG2_ENGINE,
  bundlePath: process.env.BT_RSG2_BUNDLE,
  name: 'bt-rsg2-host',
  timeoutMs: Number(process.env.BT_RSG2_TIMEOUT_MS) || undefined,
})

module.exports = { BrightScriptExtension }
