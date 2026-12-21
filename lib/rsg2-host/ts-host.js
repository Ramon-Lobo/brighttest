'use strict'
// The TypeScript host (experimental, opt-in through `--ts-host`): loads a built RSG 2.0 bundle next to the app in the
// headless engine. Three parts:
//  - the engine extension (createTsHostExtension): on the render thread it registers the bundle's anchor component types
//    before the app's XML is parsed (declarations come from a recording pre-pass, bundle-vm.js), adopts every node of
//    those types as an anchor, and keeps the bundle and the SceneGraph in step.
//  - the bundle runs in its own worker (ts-worker.js) in a vm context; the render thread talks to it over a MessagePort
//    (receiveMessageOnPort, polled from the extension's tick hooks) and waits for it with Atomics.wait after each batch
//    it sends, so BrightScript sees the bundle's reaction deterministically on the next hook, never "sometime later".
//  - the lane glue (resolveBundlePath, writePreload): `brs-cli --require <preload>` loads the extension into the engine.
// Bundle ops go through the TM adapter over the engine backend (tm-adapter.js, engine-backend.js); only sg-facade.js
// touches engine classes.
const fs = require('fs')
const path = require('path')
const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads')
const { createHostExtension, EngineBackend } = require('./engine-backend')
const { createTmAdapter } = require('./tm-adapter')
const { readBundle, collectDeclarations } = require('./bundle-vm')
const { HostCodedError, KINDS } = require('./roku-globals')

const ROUND_TRIP_TIMEOUT_MS = 10000
const MAX_ROUNDS = 10
const MAX_MESSAGES_PER_DRAIN = 2000
const WORKER_HEAP_MB = 256
const FIELD_TYPES = {
  bool: 'boolean',
  int: 'integer',
  float: 'float',
  string: 'string',
  object: 'assocarray',
  array: 'array',
}
const EVENT_KIND = {
  onAnchorNodeNullPropChange: 'null',
  onAnchorNodeBoolPropChange: 'bool',
  onAnchorNodeIntPropChange: 'int',
  onAnchorNodeFloatPropChange: 'float',
  onAnchorNodeStringPropChange: 'string',
  onAnchorNodeObjectPropChange: 'object',
  onAnchorNodeArrayPropChange: 'array',
}

class TsHost {
  // options: { facade, getInterpreter, bundle (source text), timeoutMs }
  constructor({ facade, getInterpreter, bundle, timeoutMs = ROUND_TRIP_TIMEOUT_MS }) {
    this.timeoutMs = timeoutMs
    this.backend = new EngineBackend({ facade, getInterpreter })
    this.adapter = createTmAdapter({ backend: this.backend })
    this.refByHandle = new Map()
    this.handleByRef = new WeakMap()
    this.anchors = new Map() // id -> { handle, decl, inputs: Map(lower -> name), outputs: Set(name) }
    this.anchorById = new Map()
    this.outbox = []
    this.seq = 0
    this.nextAnchor = 1
    this.applyingOutput = false
    this.stopped = false
    this.adapter.setFieldChangeEvents(this.fieldSink())
    this.backend.onFieldChange((e) => this.onEngineChange(e))
    this.startWorker(bundle)
  }

  startWorker(bundle) {
    const channel = new MessageChannel()
    this.port = channel.port1
    this.ack = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
    this.ack[0] = -1
    this.worker = new Worker(path.join(__dirname, 'ts-worker.js'), {
      workerData: { btRsg2TsWorker: true, bundle, port: channel.port2, ack: this.ack, loadTimeoutMs: this.timeoutMs },
      transferList: [channel.port2],
      execArgv: [], // never inherit the engine's `--require` of this extension
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
    })
    // The render thread's event loop does not run while the app does, so these only keep a late crash from being unhandled.
    this.worker.on('error', () => {})
    this.worker.unref()
    this.waitAck(0, 'the bundle to load')
    this.drain()
  }

  waitAck(seq, what) {
    const deadline = Date.now() + this.timeoutMs
    for (;;) {
      const current = Atomics.load(this.ack, 0)
      if (current >= seq) return
      const left = deadline - Date.now()
      if (left <= 0) {
        throw new HostCodedError(
          'BT-RSG2-TS-TIMEOUT',
          `the TypeScript worker did not finish ${what} within ${this.timeoutMs} ms (a loop in the bundle, or the worker died)`,
        )
      }
      Atomics.wait(this.ack, 0, current, left)
    }
  }

  stop() {
    this.stopped = true
    this.worker.terminate().catch(() => {}) // terminate rejects only when the worker already ended
    this.port.close()
  }

  fieldSink() {
    const sink = {}
    for (const [kind, name] of Object.entries(KINDS)) {
      sink[`onNode${name}FieldChange`] = (anchorRef, nodeRef, fieldRef, value) => {
        const node = this.handleByRef.get(nodeRef)
        if (!node || node.startsWith('a')) return // anchors are driven by onEngineChange
        this.outbox.push({
          t: 'nodeField',
          anchor: this.handleByRef.get(anchorRef),
          node,
          field: this.adapter.asString(fieldRef),
          kind,
          value,
        })
      }
    }
    return sink
  }

  onEngineChange(e) {
    const anchor = this.anchors.get(e.id)
    if (!anchor || this.applyingOutput) return
    const name = anchor.inputs.get(e.field.toLowerCase())
    if (name === undefined) return
    this.outbox.push({ t: 'input', h: anchor.handle, field: name, kind: e.kind, value: e.value })
  }

  // Makes a node of a declared component type an anchor: tells the bundle, then sends the input fields' current values.
  adopt(node, decl) {
    const id = this.backend.adoptAnchor(node)
    const handle = `a${this.nextAnchor++}`
    const ref = this.adapter.adoptAnchor(id)
    this.refByHandle.set(handle, ref)
    this.handleByRef.set(ref, handle)
    const inputs = new Map(decl.fields.filter((f) => !f.output).map((f) => [f.id.toLowerCase(), f.id]))
    const outputs = new Set(decl.fields.filter((f) => f.output).map((f) => f.id))
    const anchor = { handle, decl, inputs, outputs }
    this.anchors.set(id, anchor)
    this.anchorById.set(handle, id)
    this.outbox.push({ t: 'createAnchor', h: handle, name: decl.name, outputs: [...outputs] })
    for (const name of inputs.values()) {
      this.backend.observe(id, name)
      const current = this.backend.getField(id, name)
      if (current && current.kind !== 'null')
        this.outbox.push({ t: 'input', h: handle, field: name, kind: current.kind, value: current.value })
    }
  }

  send() {
    for (const message of this.outbox.splice(0)) this.port.postMessage({ ...message, seq: ++this.seq })
    this.waitAck(this.seq, 'reacting to the host')
  }

  decode([tag, value]) {
    if (tag !== 'r') return value
    const ref = this.refByHandle.get(value)
    if (!ref) throw new HostCodedError('BT-RSG2-BAD-REF', `the bundle named an unknown ref ${value}`)
    return ref
  }

  applyOp(op) {
    if (op.tm) {
      const result = this.adapter.tm[op.tm](...op.args.map((a) => this.decode(a)))
      if (op.h) {
        this.refByHandle.set(op.h, result)
        this.handleByRef.set(result, op.h)
      }
      return
    }
    const kind = EVENT_KIND[op.ev]
    const [handle, field, value] = op.args
    const id = this.anchorById.get(handle)
    const anchor = id === undefined ? null : this.anchors.get(id)
    if (!kind || !anchor) throw new HostCodedError('BT-RSG2-BAD-REF', `${op.ev}: not an anchor ref the host issued`)
    if (!anchor.outputs.has(field))
      throw new HostCodedError(
        'BT-RSG2-UNDECLARED-FIELD',
        `the bundle wrote "${field}" on ${anchor.decl.name}, which is not a declared output field`,
      )
    this.applyingOutput = true
    try {
      this.backend.setField(id, field, kind, value)
    } finally {
      this.applyingOutput = false
    }
  }

  // Applies everything the worker has sent. Returns how many messages it handled.
  drain() {
    let handled = 0
    for (
      let m = receiveMessageOnPort(this.port);
      m && handled < MAX_MESSAGES_PER_DRAIN;
      m = receiveMessageOnPort(this.port)
    ) {
      handled++
      const msg = m.message
      if (msg.t === 'error') throw new HostCodedError(msg.code, msg.message)
      if (msg.t === 'log') process.stdout.write(`[ts] ${msg.text}\n`)
      else if (msg.t === 'ops') for (const op of msg.ops) this.applyOp(op)
    }
    return handled
  }

  // One pass from an extension hook: take what the bundle made, deliver what the engine changed, repeat until quiet.
  step(pending) {
    if (this.stopped) return
    for (const { node, decl } of pending.splice(0)) this.adopt(node, decl)
    this.drain()
    this.backend.pump()
    for (let round = 0; this.outbox.length; round++) {
      if (round >= MAX_ROUNDS)
        throw new HostCodedError(
          'BT-RSG2-NOT-SETTLING',
          `the bundle and the scene kept changing each other for more than ${MAX_ROUNDS} rounds`,
        )
      this.send()
      this.drain()
      this.backend.pump()
    }
  }
}

const SCENE_TYPES = ['Group', 'Node']

function typeDescriptor(decl, pending) {
  if (!SCENE_TYPES.includes(decl.extends)) {
    throw new HostCodedError(
      'BT-RSG2-UNSUPPORTED',
      `anchor component ${decl.name} extends ${decl.extends}; the host supports Group and Node bases`,
    )
  }
  for (const f of decl.fields) {
    if (!FIELD_TYPES[f.type])
      throw new HostCodedError('BT-RSG2-UNSUPPORTED', `field type ${f.type} of ${decl.name}.${f.id}`)
  }
  return {
    name: decl.name,
    extends: decl.extends,
    fields: decl.fields.map((f) => ({ id: f.id, type: FIELD_TYPES[f.type], alwaysNotify: f.output })),
    onCreate: (node) => pending.push({ node, decl }),
  }
}

// options: { engineMain, bundlePath, name, timeoutMs, onError, loadFacade }
function createTsHostExtension(options) {
  const pending = []
  let host = null
  const ext = createHostExtension({
    engineMain: options.engineMain,
    name: options.name || 'bt-rsg2-ts-host',
    loadFacade: options.loadFacade,
    onInit(ctx) {
      ctx.state = { bundle: readBundle(options.bundlePath) }
      for (const decl of collectDeclarations(ctx.state.bundle, { timeoutMs: options.timeoutMs })) {
        ctx.facade.registerNodeType(typeDescriptor(decl, pending))
      }
    },
    onReady(ctx) {
      host = new TsHost({
        facade: ctx.facade,
        getInterpreter: () => ctx.interp,
        bundle: ctx.state.bundle,
        timeoutMs: options.timeoutMs,
      })
      ctx.state.host = host
      host.step(pending)
    },
    onPump: () => host.step(pending),
    onError(e, hook, ctx) {
      if (host) host.stop()
      const report = options.onError || defaultReport
      report(e, hook, ctx)
    },
  })
  return { ...ext, getHost: () => host }
}

function defaultReport(e, hook) {
  process.stderr.write(
    `[brighttest] ts-host error (${e.code || 'BT-RSG2-HOST-ERROR'}) in ${hook}: ${e && e.message ? e.message : e}\n`,
  )
}

// Registers the extension in an engine thread; the generated preload module calls this.
function installTsHost({ engineMain, bundlePath }) {
  const brs = require(engineMain)
  const { BrightScriptExtension } = createTsHostExtension({ engineMain, bundlePath })
  brs.registerExtension(() => new BrightScriptExtension())
}

class TsHostConfigError extends Error {}

function manifestTsPath(rootDir) {
  let text
  try {
    text = fs.readFileSync(path.join(rootDir, 'manifest'), 'utf8')
  } catch {
    throw new TsHostConfigError(`--ts-host: no manifest in ${rootDir}`)
  }
  const m = /^ts_path\s*=\s*pkg:\/(.+?)\s*$/m.exec(text)
  if (!m)
    throw new TsHostConfigError(
      '--ts-host: the manifest has no ts_path=pkg:/... entry (build the bundle with `rk build` first)',
    )
  return m[1].replace(/^\/+/, '')
}

// The built JavaScript bundle named by the manifest's ts_path: in the project, or in the `rk build` output folders.
function resolveBundlePath(rootDir) {
  const rel = manifestTsPath(rootDir)
  const tried = [rel, path.join('dist-build', 'bundle', rel), path.join('dist-build', 'pkg-dir', rel)].map((r) =>
    path.resolve(rootDir, r),
  )
  const found = tried.find((p) => fs.existsSync(p) && fs.statSync(p).isFile())
  if (!found)
    throw new TsHostConfigError(
      `--ts-host: the bundle for ts_path=pkg:/${rel} was not found; looked in:\n  ${tried.join('\n  ')}`,
    )
  return found
}

// Writes the module `brs-cli --require` loads (constants only, no environment) and returns its path.
function writePreload({ dir, engineMain, bundlePath }) {
  const file = path.join(dir, 'bt-ts-host-preload.js')
  const body = `'use strict'\nrequire(${JSON.stringify(__filename)}).installTsHost({ engineMain: ${JSON.stringify(engineMain)}, bundlePath: ${JSON.stringify(bundlePath)} })\n`
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(file, body)
  return file
}

module.exports = { TsHost, createTsHostExtension, installTsHost, resolveBundlePath, writePreload, TsHostConfigError }
