'use strict'
// What an aborted device run prints. The console of a crash lists every local variable, so a plain "last 25 lines"
// tail cuts off the runtime-error line and the `Backtrace:` block above it. This keeps the error line and the whole
// backtrace, adds a short tail, and saves the full console to a file.
const fs = require('fs')
const path = require('path')

const PLAIN_TAIL = 25
const TAIL_WITH_BACKTRACE = 10
const MAX_BLOCK_LINES = 60
const ERROR_LINE = /\(runtime error &h[0-9a-f]+\)/i
const BACKTRACE = /^\s*Backtrace:/i
const ERROR_LOCATION = /\bin (pkg:\/\S+?\(\d+\))/

const splitLines = (s) => String(s).split(/\r\n|\r|\n/)

// Index of the last `Backtrace:` line, or -1.
function lastBacktrace(lines) {
  for (let i = lines.length - 1; i >= 0; i--) if (BACKTRACE.test(lines[i])) return i
  return -1
}

const FRAME = /^\s*#\d+/
const FRAME_DETAIL = /^\s+\S/
const BACKTRACE_END = /^\s*(Local Variables:|Threads:|Brightscript Debugger>)/i
const MAX_FOREIGN_RUN = 20

// End (exclusive) of the backtrace block: the `#n Function ...` lines and their indented `file/line:` lines. The device
// can print other console lines (a blank line, a second runtime-error line, a debugger-adapter log line) between the
// `Backtrace:` header and the first frame, or between a frame and its `file/line:` line, so those are skipped, for at
// most MAX_FOREIGN_RUN lines in a row. Once a frame is complete, the first line that is not another frame ends the block,
// as does a `Local Variables:` / `Threads:` header. The skipped lines stay in the block in their original order.
function blockEnd(lines, from) {
  let end = from + 1
  let last = from // index of the last line that belongs to a frame
  let needsDetail = false // a `#n` line was seen and its `file/line:` line has not
  for (let i = from + 1; i < lines.length && i - from <= MAX_BLOCK_LINES; i++) {
    const line = lines[i]
    if (BACKTRACE_END.test(line)) break
    if (FRAME.test(line)) {
      needsDetail = true
    } else if (FRAME_DETAIL.test(line) && last > from) {
      needsDetail = false
    } else if (last > from && !needsDetail) {
      break
    } else if (i - last > MAX_FOREIGN_RUN) {
      break
    } else continue
    last = i
    end = i + 1
  }
  return end
}

// The nearest runtime-error line above the backtrace (the device prints it just before the local variables), or the
// backtrace line itself when there is none.
function errorStart(lines, bt) {
  for (let i = bt - 1; i >= 0; i--) if (ERROR_LINE.test(lines[i])) return i
  return bt
}

/**
 * The crash block of a console: the runtime-error line through the end of the backtrace frames.
 * @param {string} out
 * @returns {{ lines: string[], location: string|null }|null} null when the console has no backtrace
 */
function crashBlock(out) {
  const lines = splitLines(out)
  const bt = lastBacktrace(lines)
  if (bt < 0) return null
  const start = errorStart(lines, bt)
  const block = lines.slice(start, blockEnd(lines, bt))
  const m = ERROR_LOCATION.exec(lines[start])
  return { lines: block, location: m ? m[1] : null }
}

/**
 * The text printed under the abort header: the plain last 25 lines when there is no backtrace; otherwise the runtime
 * error and the whole backtrace, then a short tail.
 * @param {string} out
 * @returns {string}
 */
function abortTail(out) {
  const lines = splitLines(out)
  const block = crashBlock(out)
  if (!block) return lines.slice(-PLAIN_TAIL).join('\n')
  const tail = lines.slice(-TAIL_WITH_BACKTRACE)
  if (tail.join('\n').includes(block.lines.join('\n'))) return lines.slice(-PLAIN_TAIL).join('\n')
  return [...block.lines, '  ...', ...tail].join('\n')
}

// "run aborted by runtime error while <suite> was running": the suite named is the one running when the debugger
// stopped the channel, which need not own the crashing code (a node an earlier suite left running can crash later).
function abortHeadline(out, suite) {
  const block = crashBlock(out)
  const at = block && block.location ? ` (error at ${block.location})` : ''
  return `run aborted by runtime error while ${suite || 'an unknown suite (no suite header in the output)'} was running${at}`
}

/**
 * Save the full console under <stagingDir>/device/. The known password value is replaced even though the console is
 * not expected to hold it. Returns the file path, or null (reported on stderr) when it cannot be written.
 * @param {{ stagingDir: string }} cfg
 * @param {string} out
 * @param {{ password?: string, now?: Date }} [o]
 */
function saveConsole(cfg, out, o = {}) {
  const stamp = (o.now || new Date()).toISOString().replace(/[:.]/g, '-')
  const file = path.join(cfg.stagingDir || path.resolve('.brighttest'), 'device', `console-${stamp}.log`)
  const text = o.password ? String(out).split(o.password).join('[redacted]') : String(out)
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text, { mode: 0o600 })
    return file
  } catch (e) {
    process.stderr.write(`[brighttest device] could not save the console to ${file}: ${e.message}\n`)
    return null
  }
}

module.exports = { abortTail, abortHeadline, crashBlock, saveConsole }
