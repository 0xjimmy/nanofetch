import type { JSX } from "preact";
import { cn } from "../../lib/utils";
import { Button } from "./button";

export function NavigationBar({ class: classes, className, ...props }: JSX.IntrinsicElements["nav"]) {
  return <nav data-slot="navigation-bar" class={cn("flex items-center gap-0", classes, className)} {...props} />;
}

export function NavigationBarLink({ class: classes, className, children, ...props }: JSX.IntrinsicElements["a"]) {
  return <Button asChild variant="ghost" size="sm" class={cn(
    "h-8 shrink-0 gap-1.5 rounded-md px-2.5 text-sm font-medium transition-colors dark:hover:bg-accent/50", classes, className,
  )}>
    <a data-slot="navigation-bar-link" {...props}>{children}</a>
  </Button>;
}
