import type { JSX } from "preact";
import { cn } from "../../lib/utils";

type DivProps = JSX.IntrinsicElements["div"];

export function Empty({ class: classAttribute, className, ...props }: DivProps) {
  return <div {...props} data-slot="empty" class={cn("flex w-full min-w-0 flex-1 flex-col items-center justify-center gap-4 rounded-xl border-dashed p-6 text-center text-balance", classAttribute, className)} />;
}

export function EmptyHeader({ class: classAttribute, className, ...props }: DivProps) {
  return <div {...props} data-slot="empty-header" class={cn("flex max-w-sm flex-col items-center gap-2", classAttribute, className)} />;
}

export type EmptyMediaProps = DivProps & { variant?: "default" | "icon" };

export function EmptyMedia({ class: classAttribute, className, variant = "default", ...props }: EmptyMediaProps) {
  return <div {...props} data-slot="empty-icon" data-variant={variant} class={cn("mb-2 flex shrink-0 items-center justify-center [&_svg]:pointer-events-none [&_svg]:shrink-0", variant === "icon" && "size-8 rounded-lg bg-muted text-foreground [&_svg:not([class*='size-'])]:size-4", classAttribute, className)} />;
}

type Heading = "h2" | "h3" | "h4" | "h5" | "h6";
export type EmptyTitleProps = JSX.IntrinsicElements["h3"] & { as?: Heading };

export function EmptyTitle({ as: Heading = "h3", class: classAttribute, className, ...props }: EmptyTitleProps) {
  return <Heading {...props} data-slot="empty-title" class={cn("[font-family:var(--font-heading,var(--font-sans))] text-sm font-medium tracking-tight", classAttribute, className)} />;
}

export function EmptyDescription({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["p"]) {
  return <p {...props} data-slot="empty-description" class={cn("text-sm/relaxed text-muted-foreground [&>a]:underline [&>a]:underline-offset-4 [&>a:hover]:text-primary", classAttribute, className)} />;
}

export function EmptyContent({ class: classAttribute, className, ...props }: DivProps) {
  return <div {...props} data-slot="empty-content" class={cn("flex w-full max-w-sm min-w-0 flex-col items-center gap-2.5 text-sm text-balance", classAttribute, className)} />;
}
