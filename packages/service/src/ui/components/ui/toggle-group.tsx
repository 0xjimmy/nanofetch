import { computed, useSignal, type ReadonlySignal } from "@preact/signals";
import { createContext, type JSX } from "preact";
import { useContext, useMemo } from "preact/hooks";
import { isWritableSignal } from "../../lib/writable-signal";
import { cn } from "../../lib/utils";
import { Toggle, type ToggleProps } from "./toggle";

type Selection = string | readonly string[];

type ToggleGroupContextValue = {
  value: Selection | ReadonlySignal<Selection>;
  toggle: (value: string) => void;
  variant: ToggleProps["variant"];
  size: ToggleProps["size"];
  disabled: boolean;
};

const ToggleGroupContext = createContext<ToggleGroupContextValue | null>(null);

export type ToggleGroupProps = Omit<JSX.IntrinsicElements["div"], "onChange"> & {
  type?: "single" | "multiple";
  value?: Selection | ReadonlySignal<Selection>;
  defaultValue?: Selection;
  onValueChange?: (value: string | string[]) => void;
  variant?: ToggleProps["variant"];
  size?: ToggleProps["size"];
  disabled?: boolean;
  orientation?: "horizontal" | "vertical";
  spacing?: number;
};

function selectedItems(source: Selection | ReadonlySignal<Selection>) {
  const value = typeof source === "object" && "value" in source ? source.value : source;
  return typeof value === "string" ? [value] : value;
}

export function ToggleGroup({
  class: classAttribute, className, type = "single", value, defaultValue, onValueChange, variant, size, disabled = false,
  orientation = "horizontal", spacing = 0, children, onKeyDown, style, ...props
}: ToggleGroupProps) {
  const internal = useSignal<Selection>(defaultValue ?? []);
  const selection = value ?? internal;
  function toggle(item: string) {
    const current = selectedItems(selection);
    const active = current.includes(item);
    let items: string[];
    if (type === "single") items = active ? [] : [item];
    else items = active ? current.filter(entry => entry !== item) : [...current, item];
    const next = type === "single" ? items[0] ?? "" : items;
    if (value === undefined) internal.value = items;
    else if (isWritableSignal(value)) value.value = next;
    onValueChange?.(next);
  }
  const joined = orientation === "horizontal"
    ? "[&>[data-slot]:not(:last-child)]:rounded-e-none [&>[data-slot]:not(:first-child)]:rounded-s-none [&>[data-slot]:not(:first-child)]:border-s-0"
    : "[&>[data-slot]:not(:last-child)]:rounded-b-none [&>[data-slot]:not(:first-child)]:rounded-t-none [&>[data-slot]:not(:first-child)]:border-t-0";

  return (
    <ToggleGroupContext.Provider value={{ value: selection, toggle, variant, size, disabled }}>
      <div {...props} role="group" aria-disabled={disabled || undefined} data-slot="toggle-group" data-orientation={orientation}
        class={cn("inline-flex items-stretch rounded-md", orientation === "vertical" && "flex-col", spacing === 0 && joined, classAttribute, className)}
        style={typeof style === "string" ? `gap:${spacing * 4}px;${style}` : { gap: `${spacing * 4}px`, ...style }}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          if (event.defaultPrevented) return;
          const forward = orientation === "vertical" ? "ArrowDown" : "ArrowRight";
          const backward = orientation === "vertical" ? "ArrowUp" : "ArrowLeft";
          if (![forward, backward, "Home", "End"].includes(event.key)) return;
          const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(':scope > [data-slot="toggle-group-item"]:not(:disabled)'));
          if (buttons.length === 0 || !(event.target instanceof HTMLButtonElement)) return;
          const current = buttons.indexOf(event.target);
          if (current < 0) return;
          const rtl = orientation === "horizontal" && getComputedStyle(event.currentTarget).direction === "rtl";
          const movement = (event.key === forward ? 1 : -1) * (rtl ? -1 : 1);
          const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (current + movement + buttons.length) % buttons.length;
          event.preventDefault();
          buttons[next]?.focus();
        }}>
        {children}
      </div>
    </ToggleGroupContext.Provider>
  );
}

export function ToggleGroupItem({
  class: classAttribute, className, value = "", pressed, variant, size, disabled, onClick, ...props
}: ToggleProps & { value?: string }) {
  const context = useContext(ToggleGroupContext);
  if (context === null) throw new Error("Use ToggleGroupItem inside ToggleGroup.");
  const selection = context.value;
  const active = useMemo(() => pressed ?? computed(() => selectedItems(selection).includes(value)), [pressed, selection, value]);
  return <Toggle {...props} data-slot="toggle-group-item" pressed={active}
    variant={variant ?? context.variant} size={size ?? context.size} disabled={disabled ?? context.disabled}
    className={cn("w-auto px-2", classAttribute, className)}
    onClick={(event) => {
      onClick?.(event);
      if (!event.defaultPrevented) context.toggle(value);
    }} />;
}
