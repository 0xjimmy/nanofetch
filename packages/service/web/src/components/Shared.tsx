import { useState } from "react";
import { Button } from "./ui/button.tsx";
import type { ReactNode } from "react";
import { jsonText } from "../lib/api.ts";
import { Badge as UiBadge } from "./ui/badge.tsx";

const badgeTones = {
  neutral: "text-muted-foreground",
  good: "border-positive/25 bg-positive/10 text-positive",
  progress: "border-warning/25 bg-warning/10 text-warning",
  bad: "border-destructive/25 bg-destructive/10 text-destructive",
} as const;

export function Badge({ children, tone = "neutral" }: {
  children: ReactNode;
  tone?: "neutral" | "good" | "progress" | "bad";
}) {
  return <UiBadge variant="outline" className={badgeTones[tone]}>{children}</UiBadge>;
}

export function CodeBlock({ value, raw = false }: { value: unknown; raw?: boolean }) {
  return <pre><code>{raw && typeof value === "string" ? value : jsonText(value)}</code></pre>;
}

export function CopyBlock({ label, value }: { label: string; value: string }) {
  const [copiedValue, setCopiedValue] = useState("");
  const [failed, setFailed] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedValue(value);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }

  return (
    <div className="grid min-w-0 gap-2 [&_pre]:max-h-60">
      <div className="flex min-w-0 items-center gap-2 justify-between">
        <span className="text-sm font-medium">{label}</span>
        <Button variant="outline" size="sm" type="button" onClick={() => void copy()}>
          {copiedValue === value ? "Copied" : "Copy"}
        </Button>
      </div>
      {failed && <p className="wrap-anywhere text-sm text-muted-foreground" role="status">Select the command text to copy it.</p>}
      <CodeBlock value={value} raw />
    </div>
  );
}

export function formatDate(value: number | null | undefined) {
  if (value === undefined || value === null) return "Not recorded";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Not recorded" : date.toISOString();
}
