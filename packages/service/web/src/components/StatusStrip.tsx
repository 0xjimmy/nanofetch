import type { FormEvent } from "react";
import type { ServiceHealthResponse } from "../../../src/types.ts";
import { Badge } from "./Shared.tsx";

export function StatusStrip({
  url,
  onUrlChange,
  onRefresh,
  health,
  loading,
  error,
  cacheEntries,
}: {
  url: string;
  onUrlChange: (url: string) => void;
  onRefresh: () => void;
  health: ServiceHealthResponse | undefined;
  loading: boolean;
  error: string | undefined;
  cacheEntries: number | undefined;
}) {
  function refresh(event: FormEvent) {
    event.preventDefault();
    onRefresh();
  }
  const prover = health?.prover;
  const kinds = prover?.supportedEvidenceKinds ?? [];
  const zk = kinds.includes("zk") || prover?.zkEnabled === true;
  const archiveReady = health?.storage.d1Ready && health.storage.r2Ready;
  const localStorage = health?.storage.kind === "memory";
  const activeEntries = cacheEntries ?? health?.cacheAdapter.activeEntries;
  const measurements = health?.measurements;
  const gatewayState = loading ? "Connecting" : health ? "Live" : error ? "Unavailable" : "Unknown";

  return (
    <section className="status-panel" aria-label="Gateway status">
      <form className="gateway-form" onSubmit={refresh}>
        <label htmlFor="gateway-url">Gateway API URL</label>
        <input id="gateway-url" type="text" value={url} onChange={(event) => onUrlChange(event.target.value)}
          placeholder="Same origin" spellCheck={false} autoCapitalize="off" />
        <button className="button" type="submit" disabled={loading}>Refresh</button>
      </form>
      {error && <div className="status-error" role="status">{error}</div>}
      <div className="status-grid">
        <div className="status-cell">
          <span className="field-label">Cloudflare Gateway</span>
          <div><Badge tone={loading ? "progress" : health ? "good" : error ? "bad" : "neutral"}>{gatewayState}</Badge></div>
          <span className="muted">{health?.runtime === "node-dev" ? "Local Node gateway" : health?.runtime === "cloudflare-worker" ? "Cloudflare Worker" : "Gateway runtime"}</span>
        </div>
        <div className="status-cell">
          <span className="field-label">AWS Nitro EC2 Prover</span>
          <div><Badge tone={prover?.reachable ? "good" : prover ? "bad" : "neutral"}>
            {prover?.reachable ? "Reachable" : prover ? prover.configured ? "Unreachable" : "Not configured" : "Unknown"}
          </Badge></div>
          <span className="muted">Version {prover?.version ?? "—"} · Active jobs {prover?.activeJobs ?? "—"}</span>
        </div>
        <div className="status-cell">
          <span className="field-label">Evidence Modes</span>
          <div className="row wrap">
            <Badge tone={kinds.includes("raw-nitro-v2") ? "good" : "neutral"}>raw-nitro-v2</Badge>
            {kinds.filter((kind) => kind !== "raw-nitro-v2" && kind !== "zk").map((kind) => <Badge key={kind} tone="good">{kind}</Badge>)}
            <Badge tone={zk ? "good" : "neutral"}>zk{zk ? "" : prover ? " unavailable" : " · unknown"}</Badge>
          </div>
          <span className="muted">{prover?.profileId ?? "Parent capability report"}</span>
        </div>
        <div className="status-cell">
          <span className="field-label">D1 + R2 Archive</span>
          <div><Badge tone={archiveReady ? "good" : health && !localStorage ? "bad" : "neutral"}>
            {localStorage ? "Local memory" : archiveReady ? "Ready" : health ? "Not ready" : "Unknown"}
          </Badge></div>
          <span className="muted">Replay saved evidence</span>
        </div>
        <div className="status-cell">
          <span className="field-label">Sub-Proof Cache</span>
          <div><Badge tone={activeEntries !== undefined ? "good" : "neutral"}>{activeEntries ?? "—"} active</Badge></div>
          <span className="muted">{health?.cacheAdapter.name ?? "Gateway cache"}</span>
        </div>
      </div>
      <details className="measurement-drawer">
        <summary>Enclave PCR0–2</summary>
        {measurements ? (
          <dl className="measurements">
            <dt>Hash algorithm</dt><dd>{measurements.HashAlgorithm}</dd>
            <dt>PCR0</dt><dd><code>{measurements.PCR0}</code></dd>
            <dt>PCR1</dt><dd><code>{measurements.PCR1}</code></dd>
            <dt>PCR2</dt><dd><code>{measurements.PCR2}</code></dd>
          </dl>
        ) : <p className="muted">Connect a gateway to read the enclave measurements.</p>}
      </details>
    </section>
  );
}
