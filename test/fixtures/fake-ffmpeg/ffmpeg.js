'use strict'
// Fake ffmpeg for the capture bridge tests. Writes small fake JPEG frames (SOI .. EOI, no FFD9 inside) to stdout.
// Mode comes from a `--mode <name>` pair in argv (the bridge test passes it as its input override):
//   slow-exit:<ms> = ok, but after SIGTERM it takes <ms> to exit (a device that is slow to release)
//   open-fails-after:<n> = ok for the first <n> runs, then every run fails at once (`--counter <file>` counts runs)
//   ok (default) | jpeg (frames a browser can decode: a 160x90 test card) | no-signal (never writes) | hang | crash-after:<n> | chatty | partial | busy | mode-error | oversize
// `fps=<n>` in the -vf argument sets the rate. -version answers like ffmpeg.
const args = process.argv.slice(2)
if (args.includes('-version')) {
  console.log('ffmpeg version fake')
  process.exit(0)
}
const mi = args.indexOf('--mode')
const mode = mi >= 0 ? String(args[mi + 1]) : 'ok'
if (mode === 'hang') {
  // Ignores SIGTERM and never exits (an ffmpeg stuck in device enumeration); only SIGKILL ends it.
  process.on('SIGTERM', () => {})
  setInterval(() => {}, 1000)
}
const slowExit = /^slow-exit:(\d+)$/.exec(mode)
if (slowExit) process.on('SIGTERM', () => setTimeout(() => process.exit(0), Number(slowExit[1])))
const openFails = /^open-fails-after:(\d+)$/.exec(mode)
if (openFails) {
  const ci = args.indexOf('--counter')
  const file = ci >= 0 ? args[ci + 1] : null
  const fs = require('fs')
  let runs = 0
  try {
    runs = Number(fs.readFileSync(file, 'utf8')) || 0
  } catch {
    /* first run */
  }
  fs.writeFileSync(file, String(runs + 1))
  if (runs >= Number(openFails[1])) {
    console.error('[avfoundation @ 0x1] Error opening input: Input/output error')
    process.exit(1)
  }
}
const m = /fps=(\d+)/.exec(args.join(' '))
const fps = m ? Number(m[1]) : 15

// A real 160x90 baseline JPEG (one FFD9, at its end) for the `jpeg` mode.
const REAL_JPEG = Buffer.from(
  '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' +
  'C8qpsHOJsHOaBdm94NoXZveDaKYFSDQAAAAf/9k=',
  'base64',
)
const frame = (n) => {
  if (mode === 'jpeg') return REAL_JPEG
  const body = Buffer.alloc(200, 0x11)
  body.writeUInt32BE(n, 0)
  body[10] = 0xff
  body[11] = 0x00 // stuffed 0xFF, as real entropy data
  return Buffer.concat([Buffer.from([0xff, 0xd8]), body, Buffer.from([0xff, 0xd9])])
}

if (mode === 'partial') {
  process.stderr.write('no newline at the end', () => process.exit(1))
  return
}
if (mode === 'chatty') {
  for (let i = 0; i < 400; i++) console.error(`noise ${i}`)
  console.error('last-line')
  process.exit(1)
}
if (mode === 'busy') {
  console.error('[avfoundation @ 0x1] Could not run graph: Device or resource busy')
  process.exit(1)
}
if (mode === 'mode-error') {
  console.error('[avfoundation @ 0x1] Selected framerate (60.000000) is not supported by the device.')
  console.error('[avfoundation @ 0x1] Supported modes:')
  console.error('[avfoundation @ 0x1]   1280x720@[30.000000 30.000000]fps')
  process.exit(1)
}
if (mode === 'no-signal') {
  setInterval(() => {}, 1000)
} else if (mode === 'oversize') {
  process.stdout.write(Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(5 * 1024 * 1024, 0x22)]))
  setInterval(() => {}, 1000)
} else {
  const crashAfter = /^crash-after:(\d+)$/.exec(mode)
  let n = 0
  const timer = setInterval(() => {
    n++
    process.stdout.write(frame(n))
    if (crashAfter && n >= Number(crashAfter[1])) {
      console.error('fake ffmpeg crashed')
      process.exit(3)
    }
  }, Math.round(1000 / fps))
  process.stdout.on('error', () => process.exit(0)) // SIGPIPE-like: reader gone
  void timer
}
if (!slowExit) process.on('SIGTERM', () => process.exit(0))
