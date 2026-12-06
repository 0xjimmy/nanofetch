import { cn } from "cn";
import { Tabs as RadixTabs } from "radix-ui";
import type { ComponentProps } from "react";

export const Tabs = RadixTabs.Root;

export function TabsList({ className, ...props }: ComponentProps<typeof RadixTabs.List>) {
  return <RadixTabs.List data-slot="tabs-list" className={cn("inline-flex w-fit max-w-full gap-1 rounded-lg bg-muted p-1 text-muted-foreground", className)} {...props} />;
}

export function TabsTrigger({ className, ...props }: ComponentProps<typeof RadixTabs.Trigger>) {
  return <RadixTabs.Trigger data-slot="tabs-trigger"
    className={cn("inline-flex min-h-8 items-center justify-center rounded-md border border-transparent px-3 py-1 text-sm font-medium hover:text-foreground data-[state=active]:border-border data-[state=active]:bg-background data-[state=active]:text-foreground disabled:opacity-50", className)}
    {...props} />;
}

export function TabsContent({ className, ...props }: ComponentProps<typeof RadixTabs.Content>) {
  return <RadixTabs.Content data-slot="tabs-content" className={cn("min-w-0 data-[state=inactive]:hidden", className)} {...props} />;
}
