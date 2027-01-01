import type { JSX } from "preact";
import { isWritableSignal } from "../../lib/writable-signal";
import { cn } from "../../lib/utils";
import { variants, type VariantProps } from "../../lib/variants";
import { computed, useSignal, type ReadonlySignal } from "@preact/signals";
import { useMemo } from "preact/hooks";

export const toggleVariants = variants(
  "inline-flex items-center justify-center gap-2 rounded-md text-sm font-medium whitespace-nowrap transition-[color,box-shadow] outline-none hover:bg-muted hover:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 aria-pressed:bg-accent aria-pressed:text-accent-foreground dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-transparent",
        outline: "border border-input bg-transparent shadow-xs hover:bg-accent hover:text-accent-foreground",
      },
      size: {
        default: "h-9 min-w-9 px-2",
        sm: "h-8 min-w-8 px-1.5",
        lg: "h-10 min-w-10 px-2.5",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

export type ToggleProps = Omit<JSX.IntrinsicElements["button"], "onChange"> &
  VariantProps<typeof toggleVariants> & {
    pressed?: boolean | ReadonlySignal<boolean>;
    defaultPressed?: boolean;
    onPressedChange?: (pressed: boolean) => void;
  };

export function Toggle({ class: classAttribute, className, variant, size, pressed, defaultPressed = false, onPressedChange, onClick, ...props }: ToggleProps) {
  const internal = useSignal(defaultPressed);
  const active = pressed ?? internal;
  // Keep data-state for existing callers. Styling only needs aria-pressed.
  const state = useMemo(() => computed(() => active.valueOf() ? "on" : "off"), [active]);
  return (
    <button
      type="button"
      data-slot="toggle"
      data-state={state}
      aria-pressed={active}
      className={cn(toggleVariants({ variant, size }), classAttribute, className)}
      onClick={(event) => {
        const next = !active.valueOf();
        if (isWritableSignal(active)) active.value = next;
        onPressedChange?.(next);
        if (typeof onClick === "function") onClick(event);
      }}
      {...props}
    />
  );
}
