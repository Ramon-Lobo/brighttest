'use strict'
// One capped request-body reader shared by the Studio server, the instrument hub and the net proxy.
//
// readBody(req, { max }) resolves { over, buf }. Past the cap it stops collecting, resolves at once with over: true and keeps
// draining (never destroys the socket), so the caller can still answer 413. A request that errors or closes before its body
// ends rejects with a BodyError (code ABORTED): the caller must not write a response to it.
// readJson(req, { max }) resolves the parsed object ({} for an empty body) or throws a BodyError carrying the HTTP status to answer:
// 413 TOO_LARGE, 400 BAD_JSON.

class BodyError extends Error {
  constructor(code, message, status) {
    super(message)
    this.name = 'BodyError'
    this.code = code
    this.status = status
  }
}

function readBody(req, { max = Infinity } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let n = 0,
      done = false,
      ended = false
    const finish = (fn, v) => {
      if (!done) {
        done = true
        fn(v)
      }
    }
    req.on('data', (c) => {
      if (done) return // over the cap: drained and dropped
      n += c.length
      if (n > max) {
        chunks.length = 0
        finish(resolve, { over: true, buf: Buffer.alloc(0) })
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      ended = true
      finish(resolve, { over: false, buf: Buffer.concat(chunks) })
    })
    req.on('error', (e) =>
      finish(reject, new BodyError('ABORTED', e && e.message ? e.message : 'request aborted', 400)),
    )
    req.on('close', () => {
      if (!ended) finish(reject, new BodyError('ABORTED', 'request closed before the body ended', 400))
    })
  })
}

async function readJson(req, { max } = {}) {
  const got = await readBody(req, { max })
  if (got.over) throw new BodyError('TOO_LARGE', `body exceeds ${max} bytes`, 413)
  const text = got.buf.toString('utf8')
  if (!text.trim()) return {}
  let v
  try {
    v = JSON.parse(text)
  } catch {
    throw new BodyError('BAD_JSON', 'body is not valid JSON', 400)
  }
  if (!v || typeof v !== 'object' || Array.isArray(v))
    throw new BodyError('BAD_JSON', 'body must be a JSON object', 400)
  return v
}

module.exports = { readBody, readJson, BodyError }
