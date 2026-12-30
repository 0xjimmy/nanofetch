import { createContext, type ComponentChildren, type JSX } from "preact";
import { useContext, useEffect, useId, useRef } from "preact/hooks";
import { useSignal, type Signal } from "@preact/signals";
import { cn } from "../../lib/utils";
import { useAnchoredLayer } from "../../lib/anchored-layer";
import { useControllable } from "../../lib/use-controllable";
import type { Reactive } from "../../lib/reactive";
import { Check, ChevronDown } from "../../lib/icons";
import type { ControlProps } from "./input";

type SelectItemData = { value: string; label: string; disabled: boolean };

type SelectContextValue = {
  value: string;
  setValue: (value: string) => void;
  open: boolean;
  setOpen: (open: boolean) => void;
  items: Signal<SelectItemData[]>;
  triggerId: string;
  contentId: string;
  disabled: boolean;
};

const SelectContext = createContext<SelectContextValue | null>(null);

function useSelect(): SelectContextValue {
  const context = useContext(SelectContext);
  if (context === null) throw new Error("Select parts must be used inside Select");
  return context;
}

export type SelectProps = {
  value?: Reactive<string>;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  open?: Reactive<boolean>;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  disabled?: boolean;
  name?: string;
  required?: boolean;
  children?: ComponentChildren;
};

/** Accessible listbox select with signal state and no positioning dependency. */
export function Select({ value, defaultValue = "", onValueChange, open, defaultOpen = false, onOpenChange, disabled = false, name, required, children }: SelectProps) {
  const [current, setCurrent] = useControllable(value, defaultValue);
  const [isOpen, setOpen] = useControllable(open, defaultOpen);
  const items = useSignal<SelectItemData[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerId = useId();
  const contentId = useId();

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [isOpen]);

  return (
    <SelectContext.Provider
      value={{
        value: current,
        setValue: (next) => {
          setCurrent(next);
          onValueChange?.(next);
        },
        open: isOpen,
        setOpen: (next) => {
          if (disabled) return;
          setOpen(next);
          onOpenChange?.(next);
        },
        items,
        triggerId,
        contentId,
        disabled,
      }}
    >
      <div ref={rootRef} data-slot="select" className="relative min-w-0" onKeyDown={(event) => {
        if (!isOpen || event.defaultPrevented) return;
        if (event.key === "Escape" || event.key === "Tab") {
          if (event.key === "Escape") event.preventDefault();
          setOpen(false);
          onOpenChange?.(false);
          if (event.key === "Escape") document.getElementById(triggerId)?.focus({ preventScroll: true });
        }
      }}>
        {children}
        {name !== undefined && <input type="hidden" name={name} value={current} required={required} />}
      </div>
    </SelectContext.Provider>
  );
}

export type SelectTriggerProps = ControlProps<JSX.IntrinsicElements["button"]>;

export function SelectTrigger({ size = "default", class: classProp, className, children, onClick, onKeyDown, ...props }: SelectTriggerProps) {
  const context = useSelect();
  return (
    <button
      type="button"
      id={context.triggerId}
      role="combobox"
      aria-expanded={context.open}
      aria-controls={context.contentId}
      aria-haspopup="listbox"
      disabled={context.disabled}
      data-slot="select-trigger"
      data-size={size}
      className={cn(
        "flex w-full max-w-full items-center justify-between gap-2 rounded-md border border-input bg-transparent whitespace-nowrap shadow-xs transition-[color,box-shadow] outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive dark:bg-input/30 [&_svg]:size-4 [&_svg]:shrink-0",
        size === "default" && "h-9 px-3 py-2 text-sm",
        size === "sm" && "h-8 px-2.5 text-xs",
        size === "xs" && "h-6 px-2 text-xs",
        classProp, className,
      )}
      onClick={(event) => {
        context.setOpen(!context.open);
        if (typeof onClick === "function") onClick(event);
      }}
      onKeyDown={(event) => {
        if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) {
          event.preventDefault();
          context.setOpen(true);
          queueMicrotask(() => {
            const content = document.getElementById(context.contentId);
            const options = content?.querySelectorAll<HTMLElement>('[role="option"]:not([disabled])') ?? [];
            const list = Array.from(options);
            const selectedIndex = list.findIndex((option) => option.getAttribute("aria-selected") === "true");
            const selected = list[selectedIndex];
            (selected ?? (event.key === "ArrowUp" ? list[list.length - 1] : list[0]))?.focus();
          });
        }
        if (typeof onKeyDown === "function") onKeyDown(event);
      }}
      {...props}
    >
      {children}
      <ChevronDown className="opacity-50" />
    </button>
  );
}

export function SelectValue({ class: classProp, className, placeholder = "Select an option", ...props }: JSX.IntrinsicElements["span"] & { placeholder?: string }) {
  const context = useSelect();
  const selected = context.items.value.find((item) => item.value === context.value);
  return (
    <span data-slot="select-value" className={cn("min-w-0 truncate", !selected && "text-muted-foreground", classProp, className)} {...props}>
      {selected?.label ?? placeholder}
    </span>
  );
}

export type SelectContentProps = JSX.IntrinsicElements["div"] & { alignItemWithTrigger?: boolean };

export function SelectContent({ class: classProp, className, children, alignItemWithTrigger = false, ...props }: SelectContentProps) {
  const context = useSelect();
  const panel = useRef<HTMLDivElement>(null);
  useAnchoredLayer(panel, () => document.getElementById(context.triggerId), context.open, {
    side: "bottom", align: "start", offset: 4, matchWidth: true, selectAlignment: alignItemWithTrigger,
  });
  return (
    <div
      id={context.contentId}
      role="listbox"
      aria-labelledby={context.triggerId}
      ref={panel}
      popover="manual"
      inert={!context.open}
      data-slot="select-content"
      data-anchored-layer=""
      className={cn("fixed inset-auto m-0 max-h-[min(18rem,calc(100dvh-1rem))] min-w-32 max-w-[calc(100vw-1rem)] overflow-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md", classProp, className)}
      onKeyDown={(event) => {
        const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)'));
        const active = options.findIndex((option) => option === document.activeElement);
        const move = (index: number) => options[(index + options.length) % options.length]?.focus();
        if (event.key === "ArrowDown") { event.preventDefault(); move(active < 0 ? 0 : active + 1); }
        else if (event.key === "ArrowUp") { event.preventDefault(); move(active < 0 ? options.length - 1 : active - 1); }
        else if (event.key === "Home") { event.preventDefault(); options[0]?.focus(); }
        else if (event.key === "End") { event.preventDefault(); options[options.length - 1]?.focus(); }
      }}
      {...props}
    >
      {children}
    </div>
  );
}

export type SelectItemProps = Omit<JSX.IntrinsicElements["button"], "value" | "disabled"> & { value: string; disabled?: boolean };

export function SelectItem({ class: classProp, className, value, disabled = false, children, onClick, ...props }: SelectItemProps) {
  const context = useSelect();
  const label = typeof children === "string" || typeof children === "number" ? String(children) : value;
  useEffect(() => {
    const list = context.items;
    list.value = [...list.value.filter((item) => item.value !== value), { value, label, disabled }];
    return () => {
      list.value = list.value.filter((item) => item.value !== value);
    };
  }, [context.items, value, label, disabled]);
  const selected = context.value === value;
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      disabled={disabled}
      data-slot="select-item"
      className={cn(
        "relative flex w-full cursor-default items-center gap-2 rounded-sm py-1.5 ps-2 pe-8 text-start text-sm outline-none select-none hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground disabled:pointer-events-none disabled:opacity-50",
        classProp, className,
      )}
      tabIndex={-1}
      onClick={(event) => {
        context.setValue(value);
        context.setOpen(false);
        document.getElementById(context.triggerId)?.focus();
        if (typeof onClick === "function") onClick(event);
      }}
      {...props}
    >
      <span className="absolute end-2 flex size-3.5 items-center justify-center">{selected ? <Check className="size-4" /> : null}</span>
      {children}
    </button>
  );
}

export function SelectGroup(props: JSX.IntrinsicElements["div"]) {
  return <div role="group" data-slot="select-group" {...props} />;
}

export function SelectLabel({ class: classProp, className, ...props }: JSX.IntrinsicElements["div"]) {
  return <div data-slot="select-label" className={cn("px-2 py-1.5 text-xs text-muted-foreground", classProp, className)} {...props} />;
}

export function SelectSeparator({ class: classProp, className, ...props }: JSX.IntrinsicElements["div"]) {
  return <div role="separator" data-slot="select-separator" className={cn("-mx-1 my-1 h-px bg-border", classProp, className)} {...props} />;
}

export function SelectScrollUpButton() {
  return null;
}

export function SelectScrollDownButton() {
  return null;
}
