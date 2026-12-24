import type { JSX } from "preact";
import { cn } from "../../lib/utils";
import { ChevronRight, Ellipsis } from "../../lib/icons";

export function Breadcrumb({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["nav"]) {
  return <nav data-slot="breadcrumb" aria-label="breadcrumb" className={cn(classAttribute, className)} {...props} />;
}

export function BreadcrumbList({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["ol"]) {
  return <ol data-slot="breadcrumb-list" className={cn("flex flex-wrap items-center gap-1.5 text-sm break-words text-muted-foreground sm:gap-2.5", classAttribute, className)} {...props} />;
}

export function BreadcrumbItem({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["li"]) {
  return <li data-slot="breadcrumb-item" className={cn("inline-flex items-center gap-1.5", classAttribute, className)} {...props} />;
}

export function BreadcrumbLink({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["a"]) {
  return <a data-slot="breadcrumb-link" className={cn("transition-colors hover:text-foreground", classAttribute, className)} {...props} />;
}

export function BreadcrumbPage({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["span"]) {
  return <span data-slot="breadcrumb-page" role="link" aria-disabled="true" aria-current="page" className={cn("font-normal text-foreground", classAttribute, className)} {...props} />;
}

export function BreadcrumbSeparator({ children, class: classAttribute, className, ...props }: JSX.IntrinsicElements["li"]) {
  return (
      <li data-slot="breadcrumb-separator" role="presentation" aria-hidden="true" className={cn("[&>svg]:size-3.5", classAttribute, className)} {...props}>
      {children ?? <ChevronRight className="rtl:rotate-180" />}
    </li>
  );
}

export function BreadcrumbEllipsis({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["span"]) {
  return (
    <span data-slot="breadcrumb-ellipsis" role="presentation" aria-hidden="true" className={cn("flex size-9 items-center justify-center", classAttribute, className)} {...props}>
      <Ellipsis className="size-4" />
    </span>
  );
}
