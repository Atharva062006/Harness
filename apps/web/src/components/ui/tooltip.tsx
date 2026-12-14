"use client"

import * as React from "react"
import { cn } from "cn"
import { Tooltip as TooltipPrimitive } from "radix-ui"

const TooltipProviderPrimitive =
  TooltipPrimitive.Provider as unknown as React.ComponentType<
    React.ComponentProps<typeof TooltipPrimitive.Provider> & {
      children?: React.ReactNode
    }
  >
const TooltipRoot = TooltipPrimitive.Root as unknown as React.ComponentType<
  React.ComponentProps<typeof TooltipPrimitive.Root> & {
    children?: React.ReactNode
  }
>
const TooltipTriggerPrimitive =
  TooltipPrimitive.Trigger as unknown as React.ComponentType<
    React.ComponentProps<typeof TooltipPrimitive.Trigger> &
      React.ComponentProps<"button"> & { asChild?: boolean }
  >
const TooltipPortalPrimitive =
  TooltipPrimitive.Portal as unknown as React.ComponentType<
    React.ComponentProps<typeof TooltipPrimitive.Portal> & {
      children?: React.ReactNode
    }
  >
const TooltipContentPrimitive =
  TooltipPrimitive.Content as unknown as React.ComponentType<
    React.ComponentProps<typeof TooltipPrimitive.Content> &
      React.ComponentProps<"div">
  >
const TooltipArrowPrimitive =
  TooltipPrimitive.Arrow as unknown as React.ComponentType<
    React.ComponentProps<typeof TooltipPrimitive.Arrow> &
      React.ComponentProps<"svg">
  >

function TooltipProvider({
  delayDuration = 0,
  ...props
}: React.ComponentProps<typeof TooltipProviderPrimitive>) {
  return (
    <TooltipProviderPrimitive
      data-slot="tooltip-provider"
      delayDuration={delayDuration}
      {...props}
    />
  )
}

function Tooltip({
  ...props
}: React.ComponentProps<typeof TooltipRoot>) {
  return <TooltipRoot data-slot="tooltip" {...props} />
}

function TooltipTrigger({
  ...props
}: React.ComponentProps<typeof TooltipTriggerPrimitive>) {
  return <TooltipTriggerPrimitive data-slot="tooltip-trigger" {...props} />
}

function TooltipContent({
  className,
  sideOffset = 0,
  children,
  ...props
}: React.ComponentProps<typeof TooltipContentPrimitive>) {
  return (
    <TooltipPortalPrimitive>
      <TooltipContentPrimitive
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        className={cn(
          "z-50 w-fit origin-(--radix-tooltip-content-transform-origin) animate-in rounded-md bg-foreground px-3 py-1.5 text-xs text-balance text-background fade-in-0 zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95",
          className
        )}
        {...props}
      >
        {children}
        <TooltipArrowPrimitive className="z-50 size-2.5 translate-y-[calc(-50%_-_2px)] rotate-45 rounded-[2px] bg-foreground fill-foreground" />
      </TooltipContentPrimitive>
    </TooltipPortalPrimitive>
  )
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider }
