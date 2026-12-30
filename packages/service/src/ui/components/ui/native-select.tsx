import type { JSX } from "preact";
import { cn } from "../../lib/utils";
import type { ControlProps } from "./input";

export type NativeSelectProps = ControlProps<JSX.IntrinsicElements["select"]>;

export function NativeSelect({ size = "default", class: classProp, className, ...props }: NativeSelectProps) {
  return (
    <select
      data-slot="native-select"
      data-size={size}
      className={cn(
        "w-full min-w-0 rounded-md border border-input bg-transparent shadow-xs transition-[color,box-shadow] outline-none disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/30",
        size === "default" && "h-9 px-3 py-1 text-base md:text-sm",
        size === "sm" && "h-8 px-2.5 text-xs",
        size === "xs" && "h-6 px-2 text-xs",
        "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50",
        "aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40",
        classProp,
        className,
      )}
      {...props}
    />
  );
}
