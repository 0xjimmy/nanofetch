import { GlassButton } from "@/components/liquid-glass/glass-button";
import { GlassTabs } from "@/components/liquid-glass/glass-tabs";
import { useState } from "react";
import type { ServiceHealthResponse } from "../../../src/types.ts";
import { RefreshIcon } from "./Icons.tsx";
import { Badge, formatDate } from "./Shared.tsx";
import { Alert, AlertDescription } from "./ui/alert.tsx";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "./ui/card.tsx";

export function StatusStrip({ onRefresh, health, loading, error, checkedAt }: {
  onRefresh: () => void;
  health: ServiceHealthResponse | undefined;
  loading: boolean;
  error: string | undefined;
  checkedAt: number | undefined;
}) {
  const [view, setView] = useState<"subsystems" | "measurements">("subsystems");
  const prover = health?.prover;
  const verifier = health?.verifier;
  const fleet = prover?.fleetState;
  const sandbox = health?.sandbox === true;
  const archiveReady = health?.storage.d1Ready && health.storage.r2Ready;
  const proverStatus = sandbox ? "Simulated" : fleet === "starting" ? "Starting" : fleet === "stopping" ? "Stopping"
    : fleet === "stopped" ? "Standby" : prover?.reachable ? "Reachable"
      : prover ? (prover.configured ? "Unreachable" : "Not configured") : "Unknown";

  const rows: Array<{
    name: string;
    value: string;
    detail: string;
    tone?: "good" | "bad" | "progress" | "neutral";
  }> = [
    {
      name: "Gateway",
      value: loading && !health ? "Connecting" : error ? "Unavailable" : health?.ok ? "Live" : health ? "Degraded" : "Unknown",
      tone: error || health?.ok === false ? "bad" : health?.ok ? "good" : "neutral",
      detail: health?.runtime === "cloudflare-worker" ? "Cloudflare Worker" : health?.runtime === "node-dev" ? "Local Node gateway" : "Gateway runtime",
    },
    {
      name: "Nitro prover",
      value: proverStatus,
      tone: sandbox ? "neutral" : fleet === "starting" || fleet === "stopping" ? "progress" : prover?.reachable ? "good" : proverStatus === "Unreachable" ? "bad" : "neutral",
      detail: sandbox ? "No EC2 host" : prover?.activeJobs !== undefined ? `${prover.activeJobs} active jobs` : "Active job count unavailable",
    },
    {
      name: "Native verifier",
      value: sandbox ? "Simulated" : verifier?.reachable ? "Reachable" : verifier ? "Unreachable" : "Unknown",
      tone: sandbox ? "neutral" : verifier?.reachable ? "good" : verifier ? "bad" : "neutral",
      detail: sandbox ? "Sandbox adapter" : verifier?.error ?? "Checks completed evidence",
    },
    {
      name: "Proof archive",
      value: health?.storage.kind === "memory" ? "Local memory" : archiveReady ? "Ready" : health ? "Not ready" : "Unknown",
      tone: archiveReady && !sandbox ? "good" : health && !archiveReady ? "bad" : "neutral",
      detail: "Public historical evidence",
    },
    {
      name: "Certificate proof cache",
      value: health ? String(health.cacheAdapter.activeEntries) : "Unknown",
      detail: health ? "Active cache entries" : "Cache count unavailable",
    },
    {
      name: "Proof profile",
      value: sandbox ? "Sandbox fixtures" : prover?.zkEnabled ? "Barretenberg ZK" : "Not reported",
      detail: sandbox ? "Placeholder proofs" : prover?.profileId ?? "Gateway prover capabilities",
    },
  ];

  return (
    <div className="grid gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          {health?.measurements ? (
            <GlassTabs
              aria-label="Status views"
              size="md"
              value={view}
              onValueChange={setView}
              options={[
                { value: "subsystems", label: "Subsystems" },
                { value: "measurements", label: "Enclave PCRs" },
              ]}
            />
          ) : null}
          <p className="text-sm text-muted-foreground">
            Last checked <span className="font-mono text-xs">{formatDate(checkedAt)}</span>
          </p>
        </div>
        <GlassButton size="md" material="clear" icon={<RefreshIcon />} onClick={onRefresh} disabled={loading}>
          {loading ? "Checking…" : "Refresh status"}
        </GlassButton>
      </div>

      {error && (
        <Alert variant="destructive" role="status">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {sandbox && (
        <Alert>
          <AlertDescription>The local sandbox does not contact AWS Nitro or the native verifier.</AlertDescription>
        </Alert>
      )}

      {view === "subsystems" || !health?.measurements ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {rows.map(({ name, value, detail, tone }) => (
            <Card key={name} className="gap-3 bg-card/85 py-4 backdrop-blur-sm">
              <CardHeader className="flex flex-row items-center justify-between gap-2 px-5">
                <CardTitle className="text-sm font-medium text-muted-foreground">{name}</CardTitle>
                <Badge tone={tone}>{value}</Badge>
              </CardHeader>
              <CardContent className="px-5">
                <p className="wrap-anywhere text-sm font-medium">{detail}</p>
              </CardContent>
            </Card>
          ))}
        </div>
      ) : (
        <Card className="bg-card/85 py-0 backdrop-blur-sm">
          <CardHeader className="border-b border-border/60 px-6 py-5">
            <CardTitle className="font-display text-xl">Enclave measurements</CardTitle>
            <CardDescription>Pinned AWS Nitro PCR0–PCR2 digests ({health.measurements.HashAlgorithm}).</CardDescription>
          </CardHeader>
          <CardContent className="px-6 py-5">
            <dl className="grid min-w-0 gap-4 text-sm sm:grid-cols-[9rem_minmax(0,1fr)]">
              <dt className="text-muted-foreground">Hash algorithm</dt>
              <dd className="font-mono text-xs">{health.measurements.HashAlgorithm}</dd>
              <dt className="text-muted-foreground">PCR0</dt>
              <dd><code>{health.measurements.PCR0}</code></dd>
              <dt className="text-muted-foreground">PCR1</dt>
              <dd><code>{health.measurements.PCR1}</code></dd>
              <dt className="text-muted-foreground">PCR2</dt>
              <dd><code>{health.measurements.PCR2}</code></dd>
            </dl>
          </CardContent>
          <CardFooter className="justify-end border-t border-border/60 px-6 py-4">
            <GlassButton type="button" size="md" material="clear" onClick={() => setView("subsystems")}>
              Back to subsystems
            </GlassButton>
          </CardFooter>
        </Card>
      )}
    </div>
  );
}
