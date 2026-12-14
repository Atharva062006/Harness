import * as React from "react"
import { Collapsible as CollapsiblePrimitive } from "radix-ui"

const CollapsibleRoot = CollapsiblePrimitive.Root as unknown as React.ComponentType<
  React.ComponentProps<typeof CollapsiblePrimitive.Root> &
    React.ComponentProps<"div">
>
const CollapsibleTriggerPrimitive =
  CollapsiblePrimitive.CollapsibleTrigger as unknown as React.ComponentType<
    React.ComponentProps<typeof CollapsiblePrimitive.CollapsibleTrigger> &
      React.ComponentProps<"button"> & { asChild?: boolean }
  >
const CollapsibleContentPrimitive =
  CollapsiblePrimitive.CollapsibleContent as unknown as React.ComponentType<
    React.ComponentProps<typeof CollapsiblePrimitive.CollapsibleContent> &
      React.ComponentProps<"div">
  >

function Collapsible({
  ...props
}: React.ComponentProps<typeof CollapsibleRoot>) {
  return <CollapsibleRoot data-slot="collapsible" {...props} />
}

function CollapsibleTrigger({
  ...props
}: React.ComponentProps<typeof CollapsibleTriggerPrimitive>) {
  return (
    <CollapsibleTriggerPrimitive
      data-slot="collapsible-trigger"
      {...props}
    />
  )
}

function CollapsibleContent({
  ...props
}: React.ComponentProps<typeof CollapsibleContentPrimitive>) {
  return (
    <CollapsibleContentPrimitive
      data-slot="collapsible-content"
      {...props}
    />
  )
}

export { Collapsible, CollapsibleTrigger, CollapsibleContent }
