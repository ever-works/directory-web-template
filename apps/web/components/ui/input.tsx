"use client"

import * as React from "react";
import { Input as HeroInput } from "@heroui/react";

import { cn } from "@/lib/utils";

// HeroUI puts `className` on the outer wrapper, not on the field. Draw the box through the variant and the
// `inputWrapper` slot only, or the field gets a second one. Icons go in `startContent` / `endContent`.
const Input = React.forwardRef<
  HTMLInputElement,
  React.ComponentPropsWithRef<typeof HeroInput>
>(({ classNames, ...props }, ref) => {
  return (
    <HeroInput
      ref={ref}
      variant="bordered"
      radius="sm"
      classNames={{ ...classNames, inputWrapper: cn("border-small", classNames?.inputWrapper) }}
      {...props}
    />
  );
});
Input.displayName = "Input";

export { Input };
