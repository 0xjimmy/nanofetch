import { useState } from "react";
import type { ReactNode } from "react";
import { jsonText } from "../lib/api.ts";

export function Badge({ children, tone = "neutral" }: {
  children: ReactNode;
  tone?: "neutral" | "good" | "progress" | "bad";
}) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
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
    <div className="snippet">
      <div className="row split">
        <span className="field-label">{label}</span>
        <button className="button button-small" type="button" onClick={() => void copy()}>
          {copiedValue === value ? "Copied" : "Copy"}
        </button>
      </div>
      {failed && <p className="muted" role="status">Select the command text to copy it.</p>}
      <CodeBlock value={value} raw />
    </div>
  );
}

export function formatDate(value: number | null | undefined) {
  if (value === undefined || value === null) return "Not recorded";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Not recorded" : date.toISOString();
}
