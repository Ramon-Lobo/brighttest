'use strict'
// Worker entry for the TypeScript bundle: runs it in a vm context (bundle-vm.js) with the roku globals
// (roku-globals.js) and talks to the render thread over a MessagePort. After every host message it lets the bundle's
// microtasks run, flushes the ops it made, and only then publishes the message's sequence number in the shared ack word,
// so the render thread can wait for "the bundle has reacted" with Atomics.wait.
// workerData: { bundle: <source text>, port, ack: Int32Array over a SharedArrayBuffer, loadTimeoutMs }
const { parentPort, workerData, isMainThread } = require('worker_threads')
const { createRokuGlobals } = require('./roku-globals')
const { runBundle } = require('./bundle-vm')

function publish(ack, seq) {
  Atomics.store(ack, 0, seq)
  Atomics.notify(ack, 0)
}

function start({ bundle, port, ack, loadTimeoutMs }) {
  const send = (m) => port.postMessage(m)
  const globals = createRokuGlobals({ send, schedule: (fn) => setImmediate(fn) })
  try {
    runBundle(bundle, globals.roku, { timeoutMs: loadTimeoutMs })
    if (!globals.isReady()) {
      send({ t: 'error', code: 'BT-RSG2-NOT-READY', message: 'the bundle never called roku.Setup.initApiObject' })
    }
  } catch (e) {
    send({ t: 'error', code: e.code || 'BT-RSG2-BUNDLE-ERROR', message: e && e.message ? e.message : String(e) })
  }
  setImmediate(() => {
    globals.flush()
    publish(ack, 0)
  })
  port.on('message', (message) => {
    globals.deliver(message)
    setImmediate(() => {
      globals.flush()
      publish(ack, message.seq)
    })
  })
}

if (!isMainThread && parentPort && workerData && workerData.btRsg2TsWorker) start(workerData)

module.exports = { start }
