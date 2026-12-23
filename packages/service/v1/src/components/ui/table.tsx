import type { JSX } from "preact";
import { cn } from "../../lib/utils";

export function Table({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["table"]) {
  return (
    <div data-slot="table-container" className="relative w-full overflow-x-auto">
      <table data-slot="table" className={cn("w-full caption-bottom text-sm", classAttribute, className)} {...props} />
    </div>
  );
}

export function TableHeader({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["thead"]) {
  return <thead data-slot="table-header" className={cn("[&_tr]:border-b", classAttribute, className)} {...props} />;
}

export function TableBody({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["tbody"]) {
  return <tbody data-slot="table-body" className={cn("[&_tr:last-child]:border-0", classAttribute, className)} {...props} />;
}

export function TableFooter({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["tfoot"]) {
  return <tfoot data-slot="table-footer" className={cn("border-t bg-muted/50 font-medium [&>tr]:last:border-b-0", classAttribute, className)} {...props} />;
}

export function TableRow({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["tr"]) {
  return <tr data-slot="table-row" className={cn("border-b transition-colors hover:bg-muted/50 data-[state=selected]:bg-muted", classAttribute, className)} {...props} />;
}

export function TableHead({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["th"]) {
  return <th data-slot="table-head" className={cn("h-10 px-2 text-start align-middle font-medium whitespace-nowrap text-foreground", classAttribute, className)} {...props} />;
}

export function TableCell({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["td"]) {
  return <td data-slot="table-cell" className={cn("p-2 align-middle whitespace-nowrap", classAttribute, className)} {...props} />;
}

export function TableCaption({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["caption"]) {
  return <caption data-slot="table-caption" className={cn("mt-4 text-sm text-muted-foreground", classAttribute, className)} {...props} />;
}
