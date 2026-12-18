// Source only: never built here (needs `rk`, Node >= 24). Not part of the brighttest package.
// Verified shape: an app root is an anchor node declared with defineAnchorNode and registered in main(); the
// BrightScript scene mounts it with createChild. GUESSED: import paths, the impl shape and the JSX components.
import { defineAnchorNode, registerAnchorNode } from '@roku-sdk/ts-core'
import { Label, Rectangle } from '@roku-sdk/components'
import { createSignal } from 'solid-js'

export const appRoot = defineAnchorNode(
  {
    componentName: 'AppRoot',
    extends: 'Group',
    inputFields: {},
    outputFields: {},
  },
  () => {
    const [greeting] = createSignal('hello from typescript')
    return (
      <Rectangle width={1920} height={1080} color="0x202020FF">
        <Label text={greeting()} translation={[100, 100]} />
      </Rectangle>
    )
  },
)

export function main() {
  registerAnchorNode(appRoot)
}
