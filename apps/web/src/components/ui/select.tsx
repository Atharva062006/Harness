import * as React from "react"
import { cn } from "cn"
import { CheckIcon, ChevronDownIcon, ChevronUpIcon } from "lucide-react"
import { Select as SelectPrimitive } from "radix-ui"

const SelectRoot = SelectPrimitive.Root as unknown as React.ComponentType<
  React.ComponentProps<typeof SelectPrimitive.Root> & {
    children?: React.ReactNode
  }
>
const SelectGroupPrimitive =
  SelectPrimitive.Group as unknown as React.ComponentType<
    React.ComponentProps<typeof SelectPrimitive.Group> &
      React.ComponentProps<"div">
  >
const SelectValuePrimitive =
  SelectPrimitive.Value as unknown as React.ComponentType<
    React.ComponentProps<typeof SelectPrimitive.Value> &
      React.ComponentProps<"span">
  >
const SelectTriggerPrimitive =
  SelectPrimitive.Trigger as unknown as React.ComponentType<
    React.ComponentProps<typeof SelectPrimitive.Trigger> &
      React.ComponentProps<"button">
  >
const SelectIconPrimitive =
  SelectPrimitive.Icon as unknown as React.ComponentType<
    React.ComponentProps<typeof SelectPrimitive.Icon> & {
      asChild?: boolean
      children?: React.ReactNode
    }
  >
const SelectPortalPrimitive =
  SelectPrimitive.Portal as unknown as React.ComponentType<
    React.ComponentProps<typeof SelectPrimitive.Portal> & {
      children?: React.ReactNode
    }
  >
const SelectContentPrimitive =
  SelectPrimitive.Content as unknown as React.ComponentType<
    React.ComponentProps<typeof SelectPrimitive.Content> &
      React.ComponentProps<"div"> & {
        align?: "start" | "center" | "end"
      }
  >
const SelectViewportPrimitive =
  SelectPrimitive.Viewport as unknown as React.ComponentType<
    React.ComponentProps<typeof SelectPrimitive.Viewport> &
      React.ComponentProps<"div">
  >
const SelectLabelPrimitive =
  SelectPrimitive.Label as unknown as React.ComponentType<
    React.ComponentProps<typeof SelectPrimitive.Label> &
      React.ComponentProps<"div">
  >
const SelectItemPrimitive =
  SelectPrimitive.Item as unknown as React.ComponentType<
    React.ComponentProps<typeof SelectPrimitive.Item> &
      React.ComponentProps<"div">
  >
const SelectItemIndicatorPrimitive =
  SelectPrimitive.ItemIndicator as unknown as React.ComponentType<
    React.ComponentProps<typeof SelectPrimitive.ItemIndicator> & {
      children?: React.ReactNode
    }
  >
const SelectItemTextPrimitive =
  SelectPrimitive.ItemText as unknown as React.ComponentType<
    React.ComponentProps<typeof SelectPrimitive.ItemText> & {
      children?: React.ReactNode
    }
  >
const SelectSeparatorPrimitive =
  SelectPrimitive.Separator as unknown as React.ComponentType<
    React.ComponentProps<typeof SelectPrimitive.Separator> &
      React.ComponentProps<"div">
  >
const SelectScrollUpButtonPrimitive =
  SelectPrimitive.ScrollUpButton as unknown as React.ComponentType<
    React.ComponentProps<typeof SelectPrimitive.ScrollUpButton> &
      React.ComponentProps<"div">
  >
const SelectScrollDownButtonPrimitive =
  SelectPrimitive.ScrollDownButton as unknown as React.ComponentType<
    React.ComponentProps<typeof SelectPrimitive.ScrollDownButton> &
      React.ComponentProps<"div">
  >

function Select({
  ...props
}: React.ComponentProps<typeof SelectRoot>) {
  return <SelectRoot data-slot="select" {...props} />
}

function SelectGroup({
  ...props
}: React.ComponentProps<typeof SelectGroupPrimitive>) {
  return <SelectGroupPrimitive data-slot="select-group" {...props} />
}

function SelectValue({
  ...props
}: React.ComponentProps<typeof SelectValuePrimitive>) {
  return <SelectValuePrimitive data-slot="select-value" {...props} />
}

function SelectTrigger({
  className,
  size = "default",
  children,
  ...props
}: React.ComponentProps<typeof SelectTriggerPrimitive> & {
  size?: "sm" | "default"
}) {
  return (
    <SelectTriggerPrimitive
      data-slot="select-trigger"
      data-size={size}
      className={cn(
        "flex w-fit items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 py-2 text-sm whitespace-nowrap shadow-xs transition-[color,box-shadow] outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 data-[placeholder]:text-muted-foreground data-[size=default]:h-9 data-[size=sm]:h-8 *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-2 dark:bg-input/30 dark:hover:bg-input/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground",
        className
      )}
      {...props}
    >
      {children}
      <SelectIconPrimitive asChild>
        <ChevronDownIcon className="size-4 opacity-50" />
      </SelectIconPrimitive>
    </SelectTriggerPrimitive>
  )
}

function SelectContent({
  className,
  children,
  position = "item-aligned",
  align = "center",
  ...props
}: React.ComponentProps<typeof SelectContentPrimitive>) {
  return (
    <SelectPortalPrimitive>
      <SelectContentPrimitive
        data-slot="select-content"
        className={cn(
          "relative z-50 max-h-(--radix-select-content-available-height) min-w-[8rem] origin-(--radix-select-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-md border bg-popover text-popover-foreground shadow-md data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
          position === "popper" &&
            "data-[side=bottom]:translate-y-1 data-[side=left]:-translate-x-1 data-[side=right]:translate-x-1 data-[side=top]:-translate-y-1",
          className
        )}
        position={position}
        align={align}
        {...props}
      >
        <SelectScrollUpButton />
        <SelectViewportPrimitive
          className={cn(
            "p-1",
            position === "popper" &&
              "h-[var(--radix-select-trigger-height)] w-full min-w-[var(--radix-select-trigger-width)] scroll-my-1"
          )}
        >
          {children}
        </SelectViewportPrimitive>
        <SelectScrollDownButton />
      </SelectContentPrimitive>
    </SelectPortalPrimitive>
  )
}

function SelectLabel({
  className,
  ...props
}: React.ComponentProps<typeof SelectLabelPrimitive>) {
  return (
    <SelectLabelPrimitive
      data-slot="select-label"
      className={cn("px-2 py-1.5 text-xs text-muted-foreground", className)}
      {...props}
    />
  )
}

function SelectItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof SelectItemPrimitive>) {
  return (
    <SelectItemPrimitive
      data-slot="select-item"
      className={cn(
        "relative flex w-full cursor-default items-center gap-2 rounded-sm py-1.5 pr-8 pl-2 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2",
        className
      )}
      {...props}
    >
      <span
        data-slot="select-item-indicator"
        className="absolute right-2 flex size-3.5 items-center justify-center"
      >
        <SelectItemIndicatorPrimitive>
          <CheckIcon className="size-4" />
        </SelectItemIndicatorPrimitive>
      </span>
      <SelectItemTextPrimitive>{children}</SelectItemTextPrimitive>
    </SelectItemPrimitive>
  )
}

function SelectSeparator({
  className,
  ...props
}: React.ComponentProps<typeof SelectSeparatorPrimitive>) {
  return (
    <SelectSeparatorPrimitive
      data-slot="select-separator"
      className={cn("pointer-events-none -mx-1 my-1 h-px bg-border", className)}
      {...props}
    />
  )
}

function SelectScrollUpButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectScrollUpButtonPrimitive>) {
  return (
    <SelectScrollUpButtonPrimitive
      data-slot="select-scroll-up-button"
      className={cn(
        "flex cursor-default items-center justify-center py-1",
        className
      )}
      {...props}
    >
      <ChevronUpIcon className="size-4" />
    </SelectScrollUpButtonPrimitive>
  )
}

function SelectScrollDownButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectScrollDownButtonPrimitive>) {
  return (
    <SelectScrollDownButtonPrimitive
      data-slot="select-scroll-down-button"
      className={cn(
        "flex cursor-default items-center justify-center py-1",
        className
      )}
      {...props}
    >
      <ChevronDownIcon className="size-4" />
    </SelectScrollDownButtonPrimitive>
  )
}

export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
}
