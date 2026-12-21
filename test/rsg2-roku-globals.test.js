import { describe, test, expect } from 'vitest'
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { createRokuGlobals } = require('../lib/rsg2-host/roku-globals.js')
const { runBundle, collectDeclarations, readBundle } = require('../lib/rsg2-host/bundle-vm.js')

const BUNDLE = path.join(import.meta.dirname, 'fixtures/rsg2-ts-bundle/index.js')

// Loads the fixture bundle against the globals; `sent` is every message the bundle sent to the host.
function load(code = readBundle(BUNDLE)) {
  const sent = []
  const globals = createRokuGlobals({ send: (m) => sent.push(m) })
  runBundle(code, globals.roku)
  return { globals, sent }
}
const ops = (sent) => sent.filter((m) => m.t === 'ops').flatMap((m) => m.ops)

describe('roku globals for a built bundle', () => {
  test('the fixture bundle loads, declares its component and calls initApiObject', () => {
    const { globals, sent } = load()
    expect(sent).toEqual([{ t: 'ready' }])
    expect(globals.declarations).toEqual([
      {
        name: 'CounterPanel',
        extends: 'Group',
        fields: [
          { id: 'step', type: 'int', optional: false, output: false },
          { id: 'resetRequested', type: 'bool', optional: false, output: false },
          { id: 'total', type: 'int', optional: false, output: true },
          { id: 'sendData', type: 'object', optional: false, output: true },
          { id: 'echo', type: 'string', optional: false, output: true },
        ],
      },
    ])
    expect(collectDeclarations(readBundle(BUNDLE))).toEqual(globals.declarations)
  })

  test('creating an anchor makes the bundle build its tree through the TM ops, in order', () => {
    const { globals, sent } = load()
    sent.length = 0
    globals.deliver({ t: 'createAnchor', h: 'a1', name: 'CounterPanel', outputs: ['total'] })
    globals.flush()
    expect(sent.filter((m) => m.t === 'log')).toEqual([{ t: 'log', level: 2, text: 'anchor created' }])
    expect(ops(sent)).toEqual([
      {
        tm: 'createNode',
        args: [
          ['r', 'a1'],
          ['s', 'Label'],
        ],
        h: 'n1',
      },
      {
        tm: 'appendNode',
        args: [
          ['r', 'a1'],
          ['r', 'a1'],
          ['r', 'n1'],
        ],
      },
      {
        tm: 'registerFieldChangeHandler',
        args: [
          ['r', 'a1'],
          ['r', 'n1'],
          ['s', 'text'],
        ],
      },
    ])
  })

  test('an input write reaches the bundle and its output events come back as ops', () => {
    const { globals, sent } = load()
    globals.deliver({ t: 'createAnchor', h: 'a1', name: 'CounterPanel', outputs: [] })
    sent.length = 0
    globals.deliver({ t: 'input', h: 'a1', field: 'step', kind: 'int', value: 4 })
    expect(ops(sent)).toEqual([
      { ev: 'onAnchorNodeIntPropChange', args: ['a1', 'total', 4] },
      { ev: 'onAnchorNodeObjectPropChange', args: ['a1', 'sendData', { total: 4, step: 4 }] },
      {
        tm: 'setNodePropString',
        args: [
          ['r', 'a1'],
          ['r', 'n1'],
          ['s', 'text'],
          ['v', 'total 4'],
        ],
      },
    ])
  })

  test('a node field change event is delivered to the bundle handler', () => {
    const { globals, sent } = load()
    globals.deliver({ t: 'createAnchor', h: 'a1', name: 'CounterPanel', outputs: [] })
    sent.length = 0
    globals.deliver({ t: 'nodeField', anchor: 'a1', node: 'n1', field: 'text', kind: 'string', value: 'hi' })
    expect(ops(sent)).toEqual([{ ev: 'onAnchorNodeStringPropChange', args: ['a1', 'echo', 'label:hi'] }])
  })

  test('a message the bundle cannot take is reported as an error message, never thrown or dropped', () => {
    const { globals, sent } = load()
    sent.length = 0
    globals.deliver({ t: 'input', h: 'nope', field: 'step', kind: 'int', value: 1 })
    globals.deliver({ t: 'bogus' })
    expect(sent).toEqual([
      { t: 'error', code: 'BT-RSG2-BAD-REF', message: 'the host named an unknown ref nope' },
      { t: 'error', code: 'BT-RSG2-BAD-MESSAGE', message: 'unknown host message "bogus"' },
    ])
  })

  test('messages before initApiObject are an error', () => {
    const sent = []
    const globals = createRokuGlobals({ send: (m) => sent.push(m) })
    globals.deliver({ t: 'removeAnchor', h: 'a1' })
    expect(sent[0].code).toBe('BT-RSG2-NOT-READY')
  })
})

describe('the vm context a bundle runs in', () => {
  test('an unknown roku member fails closed with BT-RSG2-UNSUPPORTED instead of returning undefined', () => {
    expect(() => load('"use strict";roku.fetchEverything()')).toThrow(/roku\.fetchEverything.*BT-RSG2-UNSUPPORTED/)
    expect(() => load('"use strict";roku.getRuntimeSingletonSync("Registry")')).toThrow(/BT-RSG2-UNSUPPORTED/)
    try {
      load('"use strict";roku.nothing')
    } catch (e) {
      expect(e.code).toBe('BT-RSG2-UNSUPPORTED')
    }
  })

  test('feature probes a bundle copes with stay undefined', () => {
    const { globals } = load(
      '"use strict";globalThis.seen=[typeof roku.hasFeature,typeof roku.perfetto,roku.__rsgCompat]',
    )
    expect(globals.roku.hasFeature).toBeUndefined()
  })

  test('nothing but roku is global, and eval / new Function are off', () => {
    const probe = (src) => runBundle(`"use strict";globalThis.out=${src}`, createRokuGlobals({ send() {} }).roku).out
    expect(probe('[typeof process,typeof require,typeof setTimeout,typeof fetch]')).toEqual(Array(4).fill('undefined'))
    expect(() => runBundle('eval("1")', createRokuGlobals({ send() {} }).roku)).toThrow(
      /Code generation from strings disallowed/,
    )
    expect(() => runBundle('new Function("return 1")', createRokuGlobals({ send() {} }).roku)).toThrow(
      /Code generation/,
    )
  })

  test('a bundle that never returns from load is stopped by the load timeout', () => {
    expect(() => runBundle('for(;;){}', createRokuGlobals({ send() {} }).roku, { timeoutMs: 100 })).toThrow(/timed out/)
  })

  test('a log line is capped', () => {
    const { sent } = load(
      '"use strict";roku.getRuntimeSingletonSync("LoggerAPI").logDevConsole({},2,"x".repeat(10000));roku.Setup.initApiObject({anchorNode:{},structuredData:{},treeManipulation:{}})',
    )
    const line = sent.find((m) => m.t === 'log')
    expect(line.text.length).toBeLessThan(4200)
    expect(line.text.endsWith('...')).toBe(true)
  })

  test('initApiObject without the three parts is an error', () => {
    expect(() => load('"use strict";roku.Setup.initApiObject({anchorNode:{}})')).toThrow(/structuredData is missing/)
  })
})
