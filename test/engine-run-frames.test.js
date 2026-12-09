import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
const { skipFrames } = createRequire(import.meta.url)('../lib/engine-run.js')

describe('engine-run frame skip (BRS-40)', () => {
  it('clears the frame consumer slot when the engine exports it', () => {
    const control = new Int32Array(new SharedArrayBuffer(4 * 16)).fill(-1)
    expect(skipFrames({ DataType: { FRM: 5 } }, control)).toBe(true)
    expect(control[5]).toBe(0)
    expect(control.filter((v) => v === 0).length).toBe(1)
  })
  it('leaves a stock engine alone', () => {
    const control = new Int32Array(new SharedArrayBuffer(4 * 16)).fill(-1)
    expect(skipFrames({}, control)).toBe(false)
    expect(skipFrames({ DataType: {} }, control)).toBe(false)
    expect(control.every((v) => v === -1)).toBe(true)
  })
  it('ignores a slot outside the buffer', () => {
    const control = new Int32Array(new SharedArrayBuffer(4 * 4)).fill(-1)
    skipFrames({ DataType: { FRM: 9 } }, control)
    expect(control.every((v) => v === -1)).toBe(true)
  })
})
