import type { JSX } from "preact";
import { cn } from "../../lib/utils";

export function Spinner({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["svg"]) {
  return (
    <svg
      data-slot="spinner"
      role="status"
      aria-label="Loading"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      className={cn("size-4 motion-safe:animate-spin", classAttribute, className)}
      {...props}
    >
      <path d="M21 12a9 9 0 1 1-6.2-8.6" strokeLinecap="round" />
    </svg>
  );
}
