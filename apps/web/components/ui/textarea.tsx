"use client"

import * as React from "react"
import { Textarea as HeroTextarea } from "@heroui/react"

import { cn } from "@/lib/utils"

// Same box as `Input`: see the note there on `className` and the `inputWrapper` slot.
const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.ComponentPropsWithRef<typeof HeroTextarea>
>(({ classNames, ...props }, ref) => {
  return (
    <HeroTextarea
      ref={ref}
      variant="bordered"
      radius="sm"
      classNames={{ ...classNames, inputWrapper: cn("border-small", classNames?.inputWrapper) }}
      {...props}
    />
  )
})
Textarea.displayName = "Textarea"

export { Textarea }
