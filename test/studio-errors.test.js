import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const httpBody = require('../lib/http-body')
const errors = require('../lib/studio/errors')
const table = require('../lib/studio/routes/table')

describe('mapError', () => {
  it('maps a plain error to 502 with its code', () => {
    expect(errors.mapError(Object.assign(new Error('x'), { code: 'EBAD' }))).toEqual({
      status: 502,
      body: { error: 'x', code: 'EBAD' },
    })
  })
  it('keeps a missing code as null', () => {
    expect(errors.mapError(new Error('x'))).toEqual({ status: 502, body: { error: 'x', code: null } })
  })
  it('maps a missing device to 502 with NO_DEVICE', () => {
    const e = Object.assign(new Error('no device connected'), { code: 'NO_DEVICE' })
    expect(errors.mapError(e)).toEqual({ status: 502, body: { error: 'no device connected', code: 'NO_DEVICE' } })
  })
  it('uses the status of a body error', () => {
    expect(errors.mapError(new httpBody.BodyError('TOO_LARGE', 'big', 413))).toEqual({
      status: 413,
      body: { error: 'big', code: 'TOO_LARGE' },
    })
    expect(errors.mapError(new httpBody.BodyError('PARSE', 'bad', 400)).status).toBe(400)
  })
  it('handles a non-error value', () => {
    expect(errors.mapError('boom')).toEqual({ status: 502, body: { error: 'boom', code: null } })
  })
})

describe('nodeRefusalStatus', () => {
  const expected = {
    NODE_NOT_FOUND: 404,
    M_NOT_AVAILABLE: 409,
    M_PATH_FORBIDDEN: 409,
    PATH_UNDER_NODE: 400,
    STATE_TOO_LARGE: 413,
    BAD_PATH: 400,
    BAD_COMMAND: 400,
    BAD_LAYER: 400,
    TYPE_MISMATCH: 400,
    FIELD_NOT_FOUND: 404,
  }
  for (const [code, status] of Object.entries(expected))
    it(`${code} is ${status}`, () => expect(errors.nodeRefusalStatus(code)).toBe(status))
  it('passes an unknown code through as 502', () => {
    expect(errors.nodeRefusalStatus('SOMETHING_ELSE')).toBe(502)
    expect(errors.nodeRefusalStatus('toString')).toBe(502)
  })
})

describe('stateWriteStatus', () => {
  it('maps size, full and other failures', () => {
    expect(errors.stateWriteStatus({ code: 'STATE_TOO_LARGE' })).toBe(413)
    expect(errors.stateWriteStatus({ code: 'TOO_LARGE' })).toBe(413)
    expect(errors.stateWriteStatus({ code: 'STORE_FULL' })).toBe(409)
    expect(errors.stateWriteStatus({ code: 'BAD_PATH' })).toBe(400)
    expect(errors.stateWriteStatus(null)).toBe(400)
  })
})

describe('bsprofFailure', () => {
  it('answers a parse failure as a bare error at 400', () => {
    expect(errors.bsprofFailure({ code: 'PARSE', message: 'm' }, 'p')).toEqual({ status: 400, body: { error: 'p: m' } })
  })
  it('answers a busy parser as 503 and others as 500, with the code', () => {
    expect(errors.bsprofFailure({ code: 'BUSY', message: 'm' }, 'p')).toEqual({
      status: 503,
      body: { error: 'p: m', code: 'BUSY' },
    })
    expect(errors.bsprofFailure({ code: 'OTHER', message: 'm' }, 'p')).toEqual({
      status: 500,
      body: { error: 'p: m', code: 'OTHER' },
    })
  })
})

describe('route table', () => {
  const url = (p) => new URL(p, 'http://localhost')
  it('rejects a bad entry and a duplicate', () => {
    expect(() => table.defineRoute({ method: 'GET', path: 'x', handler() {} })).toThrow()
    expect(() => table.defineRoute({ method: 'GET', path: '/x', gate: 'bad', handler() {} })).toThrow()
    const r = table.defineRoute({ method: 'GET', path: '/x', handler() {} })
    expect(() => table.createDispatcher([r, r])).toThrow(/duplicate/)
  })
  it('applies the gate by kind and stops when it refuses', async () => {
    const calls = []
    const mk = (path, gate) => table.defineRoute({ method: 'GET', path, gate, handler: () => calls.push(path) })
    const dispatch = table.createDispatcher([mk('/n', 'none'), mk('/r', 'read'), mk('/w', 'write')])
    const gate = async (user) => {
      calls.push(`gate:${user}`)
      return user !== true
    }
    expect(await dispatch({ method: 'GET' }, {}, url('/n'), gate)).toBe(true)
    expect(await dispatch({ method: 'GET' }, {}, url('/r'), gate)).toBe(true)
    expect(await dispatch({ method: 'GET' }, {}, url('/w'), gate)).toBe(true)
    expect(calls).toEqual(['/n', 'gate:false', '/r', 'gate:true'])
    expect(await dispatch({ method: 'POST' }, {}, url('/n'), gate)).toBe(false)
    expect(await dispatch({ method: 'GET' }, {}, url('/other'), gate)).toBe(false)
  })
  it('matches a prefix route after the exact ones and hands the handler the gate', async () => {
    const seen = []
    const exact = table.defineRoute({ method: 'GET', path: '/runs', handler: () => seen.push('list') })
    const one = table.defineRoute({
      method: 'GET',
      path: '/runs/',
      prefix: true,
      handler: (_q, _s, u, g) => seen.push([u.pathname, typeof g]),
    })
    const dispatch = table.createDispatcher([one, exact])
    const gate = async () => true
    expect(await dispatch({ method: 'GET' }, {}, url('/runs'), gate)).toBe(true)
    expect(await dispatch({ method: 'GET' }, {}, url('/runs/7'), gate)).toBe(true)
    expect(await dispatch({ method: 'POST' }, {}, url('/runs/7'), gate)).toBe(false)
    expect(await dispatch({ method: 'GET' }, {}, url('/run'), gate)).toBe(false)
    expect(seen).toEqual(['list', ['/runs/7', 'function']])
  })
})
