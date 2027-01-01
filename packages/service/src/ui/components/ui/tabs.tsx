import { computed, useSignal, type ReadonlySignal } from "@preact/signals";
import { createContext, type JSX } from "preact";
import { useContext, useId, useMemo } from "preact/hooks";
import { isWritableSignal } from "../../lib/writable-signal";
import { cn } from "../../lib/utils";

type TabsContextValue = {
  selected: string | ReadonlySignal<string>;
  setValue: (value: string) => void;
  baseId: string;
  orientation: "horizontal" | "vertical";
};

const TabsContext = createContext<TabsContextValue | null>(null);

function useTabs(): TabsContextValue {
  const context = useContext(TabsContext);
  if (context === null) throw new Error("Tabs parts must be used inside Tabs");
  return context;
}

export type TabsProps = Omit<JSX.IntrinsicElements["div"], "onChange"> & {
  value?: string | ReadonlySignal<string>;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  orientation?: "horizontal" | "vertical";
};

export function Tabs({ class: classAttribute, className, value, defaultValue = "", onValueChange, orientation = "horizontal", ...props }: TabsProps) {
  const internal = useSignal(defaultValue);
  const selected = value ?? internal;
  const baseId = useId();
  return (
    <TabsContext.Provider
      value={{
        selected,
        setValue: (next) => {
          if (isWritableSignal(selected)) selected.value = next;
          onValueChange?.(next);
        },
        baseId,
        orientation,
      }}
    >
      <div data-slot="tabs" data-orientation={orientation} className={cn("group/tabs flex flex-col gap-2", classAttribute, className)} {...props} />
    </TabsContext.Provider>
  );
}

export type TabsListProps = JSX.IntrinsicElements["div"] & {
  variant?: "default" | "line";
  activateOnFocus?: boolean;
};

export function TabsList({ class: classAttribute, className, variant = "default", activateOnFocus = false, ...props }: TabsListProps) {
  const { orientation } = useTabs();
  return (
    <div
      role="tablist"
      aria-orientation={orientation}
      data-slot="tabs-list"
      data-variant={variant}
      data-activate-on-focus={activateOnFocus}
      className={cn(
        "group/tabs-list inline-flex w-fit items-center justify-center text-muted-foreground",
        variant === "line" ? "gap-1 bg-transparent" : "rounded-lg bg-muted p-[3px]",
        orientation === "horizontal" ? "h-9 flex-row" : "h-fit flex-col",
        classAttribute,
        className,
      )}
      {...props}
    />
  );
}

export type TabsTriggerProps = JSX.IntrinsicElements["button"] & { value: string };

export function TabsTrigger({ class: classAttribute, className, value, onClick, onKeyDown, ...props }: TabsTriggerProps) {
  const context = useTabs();
  const { selected } = context;
  const { active, state, tabIndex } = useMemo(() => {
    const active = computed(() => (typeof selected === "string" ? selected : selected.value) === value);
    return {
      active,
      state: computed(() => active.value ? "active" : "inactive"),
      tabIndex: computed(() => active.value ? 0 : -1),
    };
  }, [selected, value]);
  return (
    <button
      type="button"
      role="tab"
      id={`${context.baseId}-tab-${value}`}
      aria-selected={active}
      aria-controls={`${context.baseId}-panel-${value}`}
      data-slot="tabs-trigger"
      data-state={state}
      tabIndex={tabIndex}
      className={cn(
        "relative inline-flex h-[calc(100%-1px)] flex-1 items-center justify-center gap-1.5 rounded-md border border-transparent px-2 py-1 text-sm font-medium whitespace-nowrap text-foreground/60 transition-all hover:text-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-1 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50 data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-sm dark:text-muted-foreground dark:hover:text-foreground",
        "group-data-[variant=line]/tabs-list:data-[state=active]:border-transparent group-data-[variant=line]/tabs-list:data-[state=active]:bg-transparent group-data-[variant=line]/tabs-list:data-[state=active]:shadow-none",
        "group-data-[variant=line]/tabs-list:after:absolute group-data-[variant=line]/tabs-list:after:bg-foreground group-data-[variant=line]/tabs-list:after:opacity-0 group-data-[variant=line]/tabs-list:data-[state=active]:after:opacity-100",
        "group-data-[variant=line]/tabs-list:group-data-[orientation=horizontal]/tabs:after:inset-x-0 group-data-[variant=line]/tabs-list:group-data-[orientation=horizontal]/tabs:after:bottom-0 group-data-[variant=line]/tabs-list:group-data-[orientation=horizontal]/tabs:after:h-0.5 group-data-[variant=line]/tabs-list:group-data-[orientation=vertical]/tabs:after:inset-y-0 group-data-[variant=line]/tabs-list:group-data-[orientation=vertical]/tabs:after:end-0 group-data-[variant=line]/tabs-list:group-data-[orientation=vertical]/tabs:after:w-0.5",
        classAttribute,
        className,
      )}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented && !event.currentTarget.disabled) context.setValue(value);
      }}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.defaultPrevented) return;
        const rtl = context.orientation === "horizontal" && getComputedStyle(event.currentTarget).direction === "rtl";
        const keys = context.orientation === "horizontal" ? (rtl ? ["ArrowRight", "ArrowLeft"] : ["ArrowLeft", "ArrowRight"]) : ["ArrowUp", "ArrowDown"];
        if ([...keys, "Home", "End"].includes(event.key)) {
          event.preventDefault();
          const list = event.currentTarget.closest<HTMLElement>('[role="tablist"]');
          const tabs = Array.from(list?.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)') ?? []);
          if (tabs.length === 0) return;
          const index = tabs.indexOf(event.currentTarget);
          const target = event.key === "Home" ? tabs[0] : event.key === "End" ? tabs.at(-1) : tabs[(index + (event.key === keys[1] ? 1 : -1) + tabs.length) % tabs.length];
          if (target !== undefined) {
            target.focus();
            if (list?.dataset["activateOnFocus"] === "true") target.click();
          }
        }
      }}
      {...props}
    />
  );
}

export type TabsContentProps = JSX.IntrinsicElements["div"] & { value: string };

export function TabsContent({ class: classAttribute, className, value, ...props }: TabsContentProps) {
  const { selected, baseId } = useTabs();
  const { hidden, tabIndex } = useMemo(() => {
    const hidden = computed(() => (typeof selected === "string" ? selected : selected.value) !== value);
    return { hidden, tabIndex: computed(() => hidden.value ? undefined : 0) };
  }, [selected, value]);
  return (
    <div
      role="tabpanel"
      id={`${baseId}-panel-${value}`}
      aria-labelledby={`${baseId}-tab-${value}`}
      hidden={hidden}
      tabindex={tabIndex}
      data-slot="tabs-content"
      className={cn("flex-1 outline-none", classAttribute, className)}
      {...props}
    />
  );
}
