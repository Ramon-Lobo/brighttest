'use strict'
// One poll-until-deadline loop. Order each round: probe, stop check, abort check, deadline, sleep. So the probe runs
// at least once, and a hit on the last round still counts.

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * @template T
 * @param {object} o
 * @param {number} o.timeoutMs
 * @param {number} o.intervalMs
 * @param {(left: number) => T | Promise<T>} o.probe  a truthy result ends the poll with status 'done'
 * @param {AbortSignal | { aborted?: boolean, reason?: any }} [o.signal]  aborted: ends with status 'aborted'
 * @param {() => boolean} [o.stop]  true: ends with status 'stopped' (for example the process crashed)
 * @param {boolean} [o.swallowErrors]  treat a throwing probe as a miss instead of rethrowing
 * @param {(ms: number) => Promise<void>} [o.sleepFn]
 * @param {() => number} [o.now]
 * @returns {Promise<{ status: 'done' | 'timeout' | 'aborted' | 'stopped', value: T | undefined }>}
 *   `value` is the last probe result.
 */
async function pollUntil({
  timeoutMs,
  intervalMs,
  probe,
  signal,
  stop,
  swallowErrors = false,
  sleepFn = defaultSleep,
  now = Date.now,
}) {
  const end = now() + timeoutMs
  for (;;) {
    let value
    try {
      value = await probe(Math.max(0, end - now()))
    } catch (e) {
      if (!swallowErrors) throw e
      value = undefined
    }
    if (value) return { status: 'done', value }
    if (stop && stop()) return { status: 'stopped', value }
    if (signal && signal.aborted) return { status: 'aborted', value }
    if (now() >= end) return { status: 'timeout', value }
    await sleepFn(intervalMs)
  }
}

module.exports = { pollUntil }
