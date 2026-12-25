import type { JSX } from "preact";
import { cn } from "../../lib/utils";

export function Kbd({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["kbd"]) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        "pointer-events-none inline-flex h-5 w-fit min-w-5 items-center justify-center gap-1 rounded-sm bg-muted px-1 font-sans text-xs font-medium text-foreground/65 dark:text-muted-foreground select-none [&_svg:not([class*='size-'])]:size-3",
        "[[data-slot=tooltip-content]_&]:bg-primary-foreground/20 [[data-slot=tooltip-content]_&]:text-primary-foreground",
        classAttribute,
        className,
      )}
      {...props}
    />
  );
}

export function KbdGroup({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["kbd"]) {
  return <kbd data-slot="kbd-group" className={cn("inline-flex items-center gap-1", classAttribute, className)} {...props} />;
}
