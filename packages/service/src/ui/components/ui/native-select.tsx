import type { JSX } from "preact";
import { cn } from "../../lib/utils";
import { ChevronDown } from "../../lib/icons";

export function NativeSelect({ class: classProp, className, ...props }: JSX.IntrinsicElements["select"]) {
  return (
    <span data-slot="native-select" dir={props.dir} className="relative block min-w-0">
      <select
        data-slot="native-select-control"
        className={cn(
          "h-9 w-full min-w-0 appearance-none rounded-md border border-input bg-transparent px-3 py-1 pe-8 text-base shadow-xs transition-[color,box-shadow] outline-none disabled:cursor-not-allowed disabled:opacity-50 md:text-sm dark:bg-input/30",
          "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50",
          "aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40",
          classProp, className,
        )}
        {...props}
      />
      <ChevronDown className="pointer-events-none absolute end-3 top-1/2 size-4 -translate-y-1/2 opacity-50" />
    </span>
  );
}

export function NativeSelectOption(props: JSX.IntrinsicElements["option"]) {
  return <option data-slot="native-select-option" {...props} />;
}

export function NativeSelectOptGroup(props: JSX.IntrinsicElements["optgroup"]) {
  return <optgroup data-slot="native-select-optgroup" {...props} />;
}
