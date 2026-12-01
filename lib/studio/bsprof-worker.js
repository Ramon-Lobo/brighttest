'use strict'
// Worker-thread entry for the .bsprof parser: parsing is synchronous CPU work, so it never runs on Studio's event loop.
const { parentPort, workerData } = require('node:worker_threads')
const { parse } = require('./bsprof')

try {
  parentPort.postMessage({ ok: true, result: parse(workerData.bytes) })
} catch (e) {
  parentPort.postMessage({ ok: false, error: e && e.message ? e.message : String(e) })
}
