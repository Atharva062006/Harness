import * as React from "react"
import { cn } from "cn"
import { ScrollArea as ScrollAreaPrimitive } from "radix-ui"

const ScrollAreaRoot =
  ScrollAreaPrimitive.Root as unknown as React.ComponentType<
    React.ComponentProps<typeof ScrollAreaPrimitive.Root> &
      React.ComponentProps<"div">
  >
const ScrollAreaViewport =
  ScrollAreaPrimitive.Viewport as unknown as React.ComponentType<
    React.ComponentProps<typeof ScrollAreaPrimitive.Viewport> &
      React.ComponentProps<"div">
  >
const ScrollAreaCorner =
  ScrollAreaPrimitive.Corner as unknown as React.ComponentType<
    React.ComponentProps<typeof ScrollAreaPrimitive.Corner> &
      React.ComponentProps<"div">
  >
const ScrollAreaScrollbar =
  ScrollAreaPrimitive.ScrollAreaScrollbar as unknown as React.ComponentType<
    React.ComponentProps<typeof ScrollAreaPrimitive.ScrollAreaScrollbar> &
      React.ComponentProps<"div">
  >
const ScrollAreaThumb =
  ScrollAreaPrimitive.ScrollAreaThumb as unknown as React.ComponentType<
    React.ComponentProps<typeof ScrollAreaPrimitive.ScrollAreaThumb> &
      React.ComponentProps<"div">
  >

function ScrollArea({
  className,
  children,
  ...props
}: React.ComponentProps<typeof ScrollAreaRoot>) {
  return (
    <ScrollAreaRoot
      data-slot="scroll-area"
      className={cn("relative overflow-hidden", className)}
      {...props}
    >
      <ScrollAreaViewport
        data-slot="scroll-area-viewport"
        className="size-full max-h-[inherit] rounded-[inherit] transition-[color,box-shadow] outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-1 [&>div]:!block"
      >
        {children}
      </ScrollAreaViewport>
      <ScrollBar />
      <ScrollAreaCorner />
    </ScrollAreaRoot>
  )
}

function ScrollBar({
  className,
  orientation = "vertical",
  ...props
}: React.ComponentProps<typeof ScrollAreaScrollbar>) {
  return (
    <ScrollAreaScrollbar
      data-slot="scroll-area-scrollbar"
      orientation={orientation}
      className={cn(
        "flex touch-none p-px transition-colors select-none",
        orientation === "vertical" &&
          "h-full w-2.5 border-l border-l-transparent",
        orientation === "horizontal" &&
          "h-2.5 flex-col border-t border-t-transparent",
        className
      )}
      {...props}
    >
      <ScrollAreaThumb
        data-slot="scroll-area-thumb"
        className="relative flex-1 rounded-full bg-border"
      />
    </ScrollAreaScrollbar>
  )
}

export { ScrollArea, ScrollBar }
