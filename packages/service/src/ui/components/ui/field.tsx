import type { JSX } from "preact";
import { cn } from "../../lib/utils";

export function FieldSet({ class: classProp, className, ...props }: JSX.IntrinsicElements["fieldset"]) {
  return <fieldset data-slot="field-set" className={cn("flex flex-col gap-4", classProp, className)} {...props} />;
}

export function FieldLegend({ class: classProp, className, variant = "legend", ...props }: JSX.IntrinsicElements["legend"] & { variant?: "legend" | "label" }) {
  return <legend data-slot="field-legend" data-variant={variant} className={cn("mb-2 font-medium data-[variant=label]:text-sm data-[variant=legend]:text-base", classProp, className)} {...props} />;
}

export function FieldGroup({ class: classProp, className, ...props }: JSX.IntrinsicElements["div"]) {
  return <div data-slot="field-group" className={cn("flex w-full flex-col gap-4", classProp, className)} {...props} />;
}

export function Field({ class: classProp, className, orientation = "vertical", ...props }: JSX.IntrinsicElements["div"] & { orientation?: "vertical" | "horizontal" }) {
  return <div data-slot="field" data-orientation={orientation} role="group" className={cn("flex w-full gap-1.5", orientation === "horizontal" ? "flex-row items-center" : "flex-col", classProp, className)} {...props} />;
}

export function FieldLabel({ class: classProp, className, ...props }: JSX.IntrinsicElements["label"]) {
  return <label data-slot="field-label" className={cn("gap-2 text-sm font-medium leading-none has-[:is([data-slot=input],textarea,select)]:grid", classProp, className)} {...props} />;
}

export function FieldTitle({ class: classProp, className, ...props }: JSX.IntrinsicElements["div"]) {
  return <div data-slot="field-title" className={cn("text-sm font-medium", classProp, className)} {...props} />;
}

export function FieldContent({ class: classProp, className, ...props }: JSX.IntrinsicElements["div"]) {
  return <div data-slot="field-content" className={cn("flex min-w-0 flex-1 flex-col gap-1.5", classProp, className)} {...props} />;
}

export function FieldDescription({ class: classProp, className, ...props }: JSX.IntrinsicElements["p"]) {
  return <p data-slot="field-description" className={cn("text-sm text-muted-foreground", classProp, className)} {...props} />;
}

export function FieldError({ class: classProp, className, children, ...props }: JSX.IntrinsicElements["div"]) {
  if (children === undefined || children === null || children === false) return null;
  return <div role="alert" data-slot="field-error" className={cn("text-sm text-destructive", classProp, className)} {...props}>{children}</div>;
}
