import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { takeProofSweep } from "../lib/proof-progress.ts";
import type { Run } from "../lib/proof-progress.ts";

export function Spinner() {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className="size-4 shrink-0 motion-safe:animate-spin">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2" opacity=".25" />
      <path d="M12 3a9 9 0 0 1 9 9" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function LoadingStatus({ children }: { children: ReactNode }) {
  return <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner />{children}</p>;
}

export function DrawnCheck() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
      aria-hidden="true" className="size-4 shrink-0">
      <path d="m5 12 4 4L19 6" pathLength="1" strokeDasharray="1" className="motion-safe:animate-[draw-check_350ms_ease-out_both]" />
    </svg>
  );
}

export function ProofSweep({ run, visible }: { run: Run; visible: boolean }) {
  const seen = useRef(new Set<string>());
  const [active, setActive] = useState<string>();

  useEffect(() => {
    const enabled = visible && !document.hidden && !matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (takeProofSweep(run, seen.current, enabled) && run.kind === "completed") setActive(run.jobId);
    else if (!visible || run.kind !== "completed") setActive(undefined);
  }, [run, visible]);

  if (!visible || !active || run.kind !== "completed" || run.jobId !== active) return null;
  return <div key={active} aria-hidden="true" className="proof-sweep" onAnimationEnd={() => setActive(undefined)} />;
}
