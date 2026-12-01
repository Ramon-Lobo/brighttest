'use strict'
// Fake ffmpeg for the capture bridge tests. Writes small fake JPEG frames (SOI .. EOI, no FFD9 inside) to stdout.
// Mode comes from a `--mode <name>` pair in argv (the bridge test passes it as its input override):
//   ok (default) | no-signal (never writes) | crash-after:<n> | chatty | partial | busy | mode-error | oversize
// `fps=<n>` in the -vf argument sets the rate. -version answers like ffmpeg.
const args = process.argv.slice(2)
if (args.includes('-version')) {
  console.log('ffmpeg version fake')
  process.exit(0)
}
const mi = args.indexOf('--mode')
const mode = mi >= 0 ? String(args[mi + 1]) : 'ok'
const m = /fps=(\d+)/.exec(args.join(' '))
const fps = m ? Number(m[1]) : 15

const frame = (n) => {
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
process.on('SIGTERM', () => process.exit(0))
