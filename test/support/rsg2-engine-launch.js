'use strict'
// Runs a BrightScript app on the engine with one extra extension module loaded into the render thread (the API route:
// payload.extensions + device.extensions). Prints the app's output, then `EXIT <reason>`.
//   node test/support/rsg2-engine-launch.js <engine brs.node.js> <app root> <extension module>
const path = require('path')
const { exitAfterFlush } = require('../../lib/cli-parse')

async function main([engineMain, root, extPath]) {
  const brs = require(path.resolve(engineMain))
  const sgPath = path.join(path.dirname(path.resolve(engineMain)), 'brs-sg.node.js')
  const sab = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * (brs.DataBufferIndex + brs.DataBufferSize))
  new Int32Array(sab).fill(-1)
  // Output reaches the host as events: app prints arrive as `message` events (`print,<text>`, `warning,<text>`,
  // `error,<text>`), what a worker (the render thread, so an extension) writes to stdout/stderr as `stdout`/`stderr`.
  brs.registerCallback(() => {}, sab)
  brs.subscribeHost('rsg2-launch', (event, data) => {
    const text = String(data)
    if (event === 'stdout') process.stdout.write(text.endsWith('\n') ? text : text + '\n')
    else if (event === 'stderr') process.stderr.write(text.endsWith('\n') ? text : text + '\n')
    else if (event === 'message' && text.startsWith('print,')) process.stdout.write(text.slice(6))
    else if (event === 'message' && /^(warning|error),/.test(text)) process.stderr.write(text + '\n')
  })
  const payload = await brs.createPayloadFromFiles([], undefined, undefined, root)
  payload.manifest.set('splash_min_time', '0')
  payload.extensions = ['brs-scenegraph', 'bt-rsg2-host']
  payload.device.extensions = new Map([
    ['brs-scenegraph', sgPath],
    ['bt-rsg2-host', path.resolve(extPath)],
  ])
  const result = await brs.executeApp(payload, { sharedBuffer: sab, frames: false })
  process.stdout.write(`EXIT ${result.exitReason}\n`)
}

main(process.argv.slice(2)).then(
  () => exitAfterFlush(0),
  (e) => {
    console.error(e && e.stack ? e.stack : String(e))
    exitAfterFlush(1)
  },
)
