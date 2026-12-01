'use strict'
// Orphan guard for the Studio capture bridge. Studio spawns this wrapper with an IPC channel; the wrapper spawns ffmpeg
// with stdout inherited (frames flow straight to Studio's pipe) and stops ffmpeg when the channel closes, so a dead
// Studio never leaves a process holding the capture card. Messages in: { type: 'start', argv, ffmpegPath, dir,
// studioPid } and { type: 'stop' }. Messages out: { type: 'spawned', pid }, { type: 'stderr', line }, { type: 'exit',
// code, signal }.
const { spawn } = require('child_process')
const fs = require('fs')
const path = require('path')

const KILL_AFTER_MS = 3000
const MAX_LINE = 512
const RING_LINES = 64 // newest stderr lines kept between flushes
const FLUSH_MS = 250

function main() {
  let child = null
  let stopping = false
  let finished = false
  let recordFile = null
  let pending = []
  let flushTimer = null

  const removeRecord = () => {
    if (!recordFile) return
    try {
      const rec = JSON.parse(fs.readFileSync(recordFile, 'utf8'))
      if (rec.guardPid === process.pid) fs.unlinkSync(recordFile)
    } catch {
      /* already gone */
    }
  }
  const finish = (code) => {
    if (finished) return
    finished = true
    clearInterval(flushTimer)
    removeRecord()
    process.exit(code)
  }
  const send = (m) => {
    try {
      if (process.connected) process.send(m)
    } catch {
      /* channel closed */
    }
  }
  // Bounded relay: at most the newest RING_LINES lines go out per flush, so a chatty ffmpeg never grows memory or the
  // channel, and the last lines before an exit (the useful ones) always arrive.
  const flush = () => {
    const lines = pending
    pending = []
    for (const line of lines) send({ type: 'stderr', line })
  }
  const stop = () => {
    if (stopping) return
    stopping = true
    if (!child) return finish(0)
    try {
      child.kill('SIGTERM')
    } catch {
      /* already gone */
    }
    const t = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
      setTimeout(() => finish(0), 500).unref()
    }, KILL_AFTER_MS)
    t.unref()
  }

  const start = (m) => {
    if (child || !Array.isArray(m.argv) || typeof m.ffmpegPath !== 'string') return finish(2)
    child = spawn(m.ffmpegPath, m.argv.map(String), {
      stdio: ['ignore', 'inherit', 'pipe'],
      shell: false,
      windowsHide: true,
    })
    child.on('error', (e) => {
      send({ type: 'exit', code: e && e.code ? e.code : 'ERROR', signal: null })
      finish(1)
    })
    child.on('close', (code, signal) => {
      if (rest.trim()) pending.push(rest.slice(0, MAX_LINE))
      flush()
      send({ type: 'exit', code, signal })
      finish(0)
    })
    if (child.pid && m.dir) {
      try {
        fs.mkdirSync(m.dir, { recursive: true })
        recordFile = path.join(m.dir, `${Number(m.studioPid) || process.ppid}.json`)
        fs.writeFileSync(
          recordFile,
          JSON.stringify({
            guardPid: process.pid,
            ffmpegPid: child.pid,
            studioPid: Number(m.studioPid) || process.ppid,
            startedAt: Date.now(),
          }),
        )
      } catch {
        recordFile = null // the sweep is a second line of defence; the guard still works without it
      }
    }
    let rest = ''
    send({ type: 'spawned', pid: child.pid })
    flushTimer = setInterval(flush, FLUSH_MS)
    flushTimer.unref()
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d) => {
      rest += d
      const parts = rest.split(/\r?\n|\r/)
      rest = (parts.pop() || '').slice(-MAX_LINE)
      for (const line of parts) {
        if (!line.trim()) continue
        pending.push(line.slice(0, MAX_LINE))
        if (pending.length > RING_LINES) pending.shift()
      }
    })
    if (stopping) stop()
  }

  process.on('disconnect', stop)
  process.on('message', (m) => {
    if (!m || typeof m !== 'object') return
    if (m.type === 'start') start(m)
    else if (m.type === 'stop') stop()
  })
  for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, stop)
}

if (require.main === module && process.send) main()

module.exports = { main }
