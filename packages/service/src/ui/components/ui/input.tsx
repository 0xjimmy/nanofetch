import type { JSX } from "preact";
import { cn } from "../../lib/utils";

// Omit size from each union member to preserve Preact's ARIA role constraints.
export type ControlProps<T> = T extends unknown ? Omit<T, "size"> & { size?: "default" | "sm" | "xs" } : never;
export type InputProps = ControlProps<JSX.IntrinsicElements["input"]>;

export function Input({ size = "default", class: classProp, className, ...props }: InputProps) {
  return (
    <input
      data-slot="input"
      data-size={size}
      className={cn(
        "w-full min-w-0 rounded-md border border-input bg-transparent shadow-xs transition-[color,box-shadow] outline-none selection:bg-primary selection:text-primary-foreground file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/30",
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
