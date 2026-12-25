import type { JSX } from "preact";
import { cn } from "../../lib/utils";
import { buttonVariants } from "./button";
import { ChevronLeft, ChevronRight, Ellipsis } from "../../lib/icons";

export function Pagination({ class: classes, className, ...props }: JSX.IntrinsicElements["nav"]) {
  return <nav data-slot="pagination" aria-label="pagination" className={cn("mx-auto flex w-full justify-center", classes, className)} {...props} />;
}

export function PaginationContent({ class: classes, className, ...props }: JSX.IntrinsicElements["ul"]) {
  return <ul data-slot="pagination-content" className={cn("flex flex-wrap items-center justify-center gap-1", classes, className)} {...props} />;
}

export function PaginationItem(props: JSX.IntrinsicElements["li"]) {
  return <li data-slot="pagination-item" {...props} />;
}

type PaginationLinkProps = JSX.IntrinsicElements["a"] & {
  isActive?: boolean;
  size?: "default" | "sm" | "lg" | "icon";
};

export function PaginationLink({ class: classes, className, isActive, size = "icon", ...props }: PaginationLinkProps) {
  return (
    <a
      data-slot="pagination-link"
      data-active={isActive}
      aria-current={isActive ? "page" : undefined}
      className={cn(buttonVariants({ variant: isActive ? "outline" : "ghost", size }), classes, className)}
      {...props}
    />
  );
}

export function PaginationPrevious({ class: classes, className, ...props }: PaginationLinkProps) {
  return <PaginationLink aria-label="Go to previous page" size="default" className={cn("gap-1 px-2.5", classes, className)} {...props}><ChevronLeft className="rtl:rotate-180" /><span className="hidden sm:block">Previous</span></PaginationLink>;
}

export function PaginationNext({ class: classes, className, ...props }: PaginationLinkProps) {
  return <PaginationLink aria-label="Go to next page" size="default" className={cn("gap-1 px-2.5", classes, className)} {...props}><span className="hidden sm:block">Next</span><ChevronRight className="rtl:rotate-180" /></PaginationLink>;
}

export function PaginationEllipsis({ class: classes, className, ...props }: JSX.IntrinsicElements["span"]) {
  return <span data-slot="pagination-ellipsis" aria-hidden="true" className={cn("flex size-9 items-center justify-center", classes, className)} {...props}><Ellipsis className="size-4" /></span>;
}
