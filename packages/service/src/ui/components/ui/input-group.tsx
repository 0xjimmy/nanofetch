import type { JSX } from "preact";
import { cn } from "../../lib/utils";
import { Button, type ButtonProps } from "./button";

type DivProps = JSX.IntrinsicElements["div"];

export function InputGroup({ class: classAttribute, className, ...props }: DivProps) {
  return <div {...props} data-slot="input-group" role="group" class={cn(
    "relative flex h-9 w-full min-w-0 items-center rounded-md border border-input bg-transparent shadow-xs transition-[color,box-shadow] has-[>textarea]:h-auto dark:bg-input/30",
    "has-[>[data-slot=input-group-control]:focus-visible]:border-ring has-[>[data-slot=input-group-control]:focus-visible]:ring-[3px] has-[>[data-slot=input-group-control]:focus-visible]:ring-ring/50",
    "has-[>[data-slot=input-group-control][aria-invalid=true]]:border-destructive has-[>[data-slot=input-group-control][aria-invalid=true]]:ring-destructive/20 dark:has-[>[data-slot=input-group-control][aria-invalid=true]]:ring-destructive/40",
    "has-[>[data-slot=input-group-control]:disabled]:cursor-not-allowed [&>[data-slot=input-group-control]:disabled]:opacity-50",
    "has-[>[data-align=block-start]]:h-auto has-[>[data-align=block-start]]:flex-col has-[>[data-align=block-end]]:h-auto has-[>[data-align=block-end]]:flex-col",
    "has-[>[data-align=inline-start]]:[&>input]:ps-1.5 has-[>[data-align=inline-end]]:[&>input]:pe-1.5",
    classAttribute, className,
  )} />;
}

const addonClasses = {
  "inline-start": "order-first ps-3",
  "inline-end": "order-last pe-3",
  "block-start": "order-first w-full justify-start px-3 pt-2 [&.border-b]:pb-2",
  "block-end": "order-last w-full justify-start px-3 pb-2 [&.border-t]:pt-2",
};

export type InputGroupAddonProps = DivProps & { align?: keyof typeof addonClasses };

export function InputGroupAddon({ class: classAttribute, className, align = "inline-start", onClick, ...props }: InputGroupAddonProps) {
  return <div {...props} data-slot="input-group-addon" data-align={align} class={cn("flex shrink-0 cursor-text items-center gap-2 text-sm font-medium text-muted-foreground select-none [&>svg:not([class*='size-'])]:size-4", addonClasses[align], classAttribute, className)} onClick={(event) => {
    onClick?.(event);
    const target = event.target;
    if (event.defaultPrevented || (target instanceof Element && target.closest("button, a, input, label, select, textarea, [tabindex], [contenteditable]"))) return;
    event.currentTarget.parentElement?.querySelector<HTMLElement>(":scope > [data-slot=input-group-control]")?.focus();
  }} />;
}

export type InputGroupButtonProps = Omit<ButtonProps, "size"> & { size?: "xs" | "sm" | "icon-xs" | "icon-sm" };

export function InputGroupButton({ class: classAttribute, className, type = "button", variant = "ghost", size = "xs", ...props }: InputGroupButtonProps) {
  return <Button {...props} type={type} data-slot="input-group-button" variant={variant} size={size} className={cn("shadow-none", classAttribute, className)} />;
}

export function InputGroupText({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["span"]) {
  return <span {...props} data-slot="input-group-text" class={cn("flex items-center gap-2 text-sm text-muted-foreground [&_svg]:pointer-events-none [&_svg]:size-4", classAttribute, className)} />;
}

const controlClasses = "min-w-0 w-full flex-1 bg-transparent px-3 text-base outline-none selection:bg-primary selection:text-primary-foreground placeholder:text-muted-foreground disabled:cursor-not-allowed md:text-sm";

export function InputGroupInput({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["input"]) {
  return <input {...props} data-slot="input-group-control" class={cn(controlClasses, "self-stretch py-1", classAttribute, className)} />;
}

export function InputGroupTextarea({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["textarea"]) {
  return <textarea {...props} data-slot="input-group-control" class={cn(controlClasses, "min-h-[calc(4rem-2px)] resize-none py-2", classAttribute, className)} />;
}
