import { createContext } from "preact";
import { type JSX } from "preact";
import { useContext, useId } from "preact/hooks";
import { cn } from "../../lib/utils";
import { ChevronDown } from "../../lib/icons";

type AccordionContextValue = { name: string | undefined; disabled: boolean; collapsible: boolean; defaultValue: string | readonly string[] | undefined };

const AccordionContext = createContext<AccordionContextValue>({ name: undefined, disabled: false, collapsible: true, defaultValue: undefined });

export type AccordionProps = JSX.IntrinsicElements["div"] & {
  type?: "single" | "multiple";
  collapsible?: boolean;
  defaultValue?: string | readonly string[];
};

/**
 * Native `<details>` accordion. Single mode uses the HTML `name` attribute so
 * the browser enforces one open item, with no JavaScript state.
 */
export function Accordion({ className, type = "single", collapsible = true, defaultValue, ...props }: AccordionProps) {
  const name = useId();
  return (
    <AccordionContext.Provider value={{ name: type === "single" ? name : undefined, disabled: false, collapsible, defaultValue }}>
      <div data-slot="accordion" className={cn("w-full", className)} {...props} />
    </AccordionContext.Provider>
  );
}

export type AccordionItemProps = Omit<JSX.IntrinsicElements["details"], "open" | "value"> & {
  value?: string;
  disabled?: boolean;
  open?: boolean;
};

export function AccordionItem({ className, disabled = false, value, open, ...props }: AccordionItemProps) {
  const context = useContext(AccordionContext);
  const initialOpen = open ?? (typeof context.defaultValue === "string" ? context.defaultValue === value : context.defaultValue?.includes(value ?? "") ?? false);
  return <AccordionContext.Provider value={{ ...context, disabled }}><details data-slot="accordion-item" name={context.name} open={initialOpen} data-value={value} data-disabled={disabled ? "" : undefined} className={cn("group border-b last:border-b-0", disabled && "opacity-50", className)} {...props} /></AccordionContext.Provider>;
}

export function AccordionTrigger({ className, children, disabled: disabledProp, onClick, onKeyDown, ...props }: JSX.IntrinsicElements["summary"] & { disabled?: boolean }) {
  const context = useContext(AccordionContext);
  const disabled = disabledProp ?? context.disabled;
  return (
    <summary
      data-slot="accordion-trigger"
      aria-disabled={disabled || undefined}
      className={cn(
        "flex flex-1 list-none items-start justify-between gap-4 rounded-lg border border-transparent py-2.5 text-start text-sm font-medium transition-all outline-none hover:underline focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden",
        disabled && "pointer-events-none opacity-50",
        className,
      )}
      onClick={(event) => { if (disabled || (!context.collapsible && event.currentTarget.parentElement instanceof HTMLDetailsElement && event.currentTarget.parentElement.open)) event.preventDefault(); if (typeof onClick === "function") onClick(event); }}
      onKeyDown={(event) => { if (disabled && (event.key === "Enter" || event.key === " ")) event.preventDefault(); if (typeof onKeyDown === "function") onKeyDown(event); }}
      {...props}
    >
      {children}
      <ChevronDown className="pointer-events-none mt-0.5 size-4 shrink-0 text-muted-foreground motion-safe:transition-transform motion-safe:duration-[var(--motion-expand-duration,360ms)] motion-safe:ease-in-out group-open:rotate-180" />
    </summary>
  );
}

export function AccordionContent({ class: classes, className, ...props }: JSX.IntrinsicElements["div"]) {
  return <div data-slot="accordion-content" class={cn("pb-3 text-sm", classes, className)} {...props} />;
}
