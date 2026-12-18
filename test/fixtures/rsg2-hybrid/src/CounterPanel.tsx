// Source only: never built here (needs `rk`, Node >= 24). Not part of the brighttest package.
// Verified shape: defineAnchorNode({ componentName, extends, inputFields, outputFields }, impl), FieldType.*,
// registration in main(), mounted from BrightScript with createChild("CounterPanel").
// GUESSED: import paths, the `registerAnchorNode` call, the shape of `impl` (props in, callbacks out) and the JSX
// components (`Label`). Check each against the SDK anchor-node example before building.
import { defineAnchorNode, FieldType, registerAnchorNode } from '@roku-sdk/ts-core'
import { Label } from '@roku-sdk/components'
import { createSignal } from 'solid-js'

export const counterPanel = defineAnchorNode(
  {
    componentName: 'CounterPanel',
    extends: 'Group',
    // BrightScript writes these. Names are unique on purpose: an input whose type differs from a base <interface>
    // field of the same name is fatal at node creation.
    inputFields: {
      step: FieldType.Integer,
      resetRequested: FieldType.Boolean,
    },
    // TypeScript writes these, BrightScript observes them. Delivery is asynchronous; last value wins.
    outputFields: {
      total: FieldType.Integer,
      sendData: FieldType.Object,
    },
  },
  // GUESSED impl shape.
  (props: { step: number; resetRequested: boolean }, out: { total: (v: number) => void; sendData: (v: object) => void }) => {
    const [total, setTotal] = createSignal(0)
    const bump = () => {
      setTotal(props.resetRequested ? 0 : total() + props.step)
      out.total(total())
      out.sendData({ total: total() })
    }
    return <Label text={`total ${total()}`} onSelect={bump} />
  },
)

export function main() {
  registerAnchorNode(counterPanel)
}
