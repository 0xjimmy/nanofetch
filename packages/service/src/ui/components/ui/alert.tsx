import type { JSX } from "preact";
import { cn } from "../../lib/utils";
import { variants, type VariantProps } from "../../lib/variants";

export const alertVariants = variants("group/alert relative grid w-full gap-0.5 rounded-lg border px-2.5 py-2 text-start text-sm has-data-[slot=alert-action]:relative has-data-[slot=alert-action]:pe-18 has-[>svg]:grid-cols-[auto_1fr] has-[>svg]:gap-x-2 *:[svg]:row-span-2 *:[svg]:translate-y-0.5 *:[svg]:text-current *:[svg:not([class*='size-'])]:size-4", {
  variants: {
    variant: {
      default: "bg-card text-card-foreground",
      destructive: "bg-card text-destructive *:data-[slot=alert-description]:text-destructive *:[svg]:text-current",
    },
  },
  defaultVariants: { variant: "default" },
});

type AlertDivProps = JSX.IntrinsicElements["div"] & { class?: string; className?: string };

export function Alert({ class: classAttribute, className, variant, ...props }: AlertDivProps & VariantProps<typeof alertVariants>) {
  return <div data-slot="alert" data-variant={variant ?? "default"} role="alert" className={cn(alertVariants({ variant }), classAttribute, className)} {...props} />;
}

export function AlertTitle({ class: classAttribute, className, ...props }: AlertDivProps) {
  return <div data-slot="alert-title" className={cn("font-medium group-has-[>svg]/alert:col-start-2 [&_a]:underline [&_a]:underline-offset-3 [&_a]:hover:text-foreground", classAttribute, className)} {...props} />;
}

export function AlertDescription({ class: classAttribute, className, ...props }: AlertDivProps) {
  return <div data-slot="alert-description" className={cn("text-sm text-balance text-muted-foreground md:text-pretty group-has-[>svg]/alert:col-start-2 [&_a]:underline [&_a]:underline-offset-3 [&_a]:hover:text-foreground [&_p:not(:last-child)]:mb-4", classAttribute, className)} {...props} />;
}

export function AlertAction({ class: classAttribute, className, ...props }: AlertDivProps) {
  return <div data-slot="alert-action" className={cn("absolute end-2 top-2", classAttribute, className)} {...props} />;
}
