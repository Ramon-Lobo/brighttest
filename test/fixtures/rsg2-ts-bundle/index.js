// Hand-written stand-in for what `rk build` emits (one strict IIFE, no modules, only the `roku` global). It speaks the
// same bridge ABI: reads roku.*, declares one anchor component, and hands its side to roku.Setup.initApiObject.
// Component CounterPanel (extends Group): inputs step (int), resetRequested (bool); outputs total (int), sendData (object),
// echo (string). On every input it updates `total`, sets the text of a Label child it made under the anchor, writes the
// outputs, and answers the Label's text field-change event with `echo`.
'use strict'
;(() => {
  const intern = roku.InternStringApi
  const tm = roku.TreeManipulationApi
  const events = roku.AnchorManipulationEventApi
  const declare = roku.ComponentDeclarationApi
  const tx = roku.Transaction
  const sd = roku.StructuredDataApi
  const logger = roku.getRuntimeSingletonSync('LoggerAPI')
  const log = logger.getLoggerRef('counter')
  const name = (s) => intern.internString(s)
  const anchors = new Map()

  const commit = () => Promise.resolve().then(() => tx.end())

  function publish(anchor) {
    events.onAnchorNodeIntPropChange(anchor.ref, name('total'), anchor.total)
    const obj = sd.createObject()
    sd.insertInt(obj, 'total', anchor.total)
    sd.insertInt(obj, 'step', anchor.step)
    events.onAnchorNodeObjectPropChange(anchor.ref, name('sendData'), obj)
    tm.setNodePropString(anchor.ref, anchor.label, name('text'), 'total ' + anchor.total)
  }

  const anchorApi = {
    createAnchorNode(nameRef, ref) {
      tx.start()
      const anchor = { ref, total: 0, step: 0 }
      anchor.label = tm.createNode(ref, name('Label'))
      tm.appendNode(ref, ref, anchor.label)
      tm.registerFieldChangeHandler(ref, anchor.label, name('text'))
      anchors.set(ref, anchor)
      logger.logDevConsole(log, roku.LogLevel.INFO, 'anchor created', undefined)
      commit()
    },
    removeAnchorNode(ref) {
      anchors.delete(ref)
    },
    removeAllAnchorNodes() {
      anchors.clear()
    },
    updateAnchorNodePropInt(ref, field, value) {
      tx.start()
      const anchor = anchors.get(ref)
      if (!anchor) throw new Error('unknown anchor')
      if (field.s === 'step') {
        anchor.step = value
        anchor.total += value
      }
      publish(anchor)
      commit()
    },
    updateAnchorNodePropBool(ref, field, value) {
      tx.start()
      const anchor = anchors.get(ref)
      if (field.s === 'resetRequested' && value) {
        anchor.total = 0
        publish(anchor)
      }
      commit()
    },
    updateAnchorNodePropFloat() {},
    updateAnchorNodePropString() {},
    updateAnchorNodePropObject() {},
    updateAnchorNodePropArray() {},
    registerAnchorNodeEventListener() {},
    unregisterAnchorNodeEventListener() {},
  }

  const treeManipulation = {
    onNodeStringFieldChange(anchorRef, nodeRef, field, value) {
      tx.start()
      events.onAnchorNodeStringPropChange(anchorRef, name('echo'), 'label:' + value)
      commit()
    },
    onNodeNullFieldChange() {},
    onNodeBoolFieldChange() {},
    onNodeIntFieldChange() {},
    onNodeFloatFieldChange() {},
    onNodeObjectFieldChange() {},
    onNodeArrayFieldChange() {},
  }

  const c = name('CounterPanel')
  declare.declareComponent(c, name('Group'))
  declare.addIntField(c, name('step'), false, false)
  declare.addBooleanField(c, name('resetRequested'), false, false)
  declare.addIntField(c, name('total'), false, true)
  declare.addObjectField(c, name('sendData'), false, true)
  declare.addStringField(c, name('echo'), false, true)
  declare.commit()
  roku.Setup.initApiObject({ anchorNode: anchorApi, structuredData: sd, treeManipulation })
})()
