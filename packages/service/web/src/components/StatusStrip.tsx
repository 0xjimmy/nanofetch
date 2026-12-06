import type { ServiceHealthResponse } from "../../../src/types.ts";
import { Badge } from "./Shared.tsx";

export function StatusStrip({
  onRefresh,
  health,
  loading,
  error,
  cacheEntries,
}: {
  onRefresh: () => void;
  health: ServiceHealthResponse | undefined;
  loading: boolean;
  error: string | undefined;
  cacheEntries: number | undefined;
}) {
  const prover = health?.prover;
  const verifier = health?.verifier;
  const fleetState = prover?.fleetState;
  const zk = prover?.supportedEvidenceKinds.includes("zk-nitro-v2") === true;
  const archiveReady = health?.storage.d1Ready && health.storage.r2Ready;
  const localStorage = health?.storage.kind === "memory";
  const activeEntries = cacheEntries ?? health?.cacheAdapter.activeEntries;
  const measurements = health?.measurements;
  const verifierDown = verifier?.reachable === false;
  const gatewayState = loading ? "Connecting" : verifierDown ? "Degraded" : health ? "Live" : error ? "Unavailable" : "Unknown";

  return (
    <section className="status-panel" aria-label="Gateway status">
      <div className="row">
        <button className="button" type="button" disabled={loading} onClick={onRefresh}>Refresh status</button>
      </div>
      {error && <div className="status-error" role="status">{error}</div>}
      {!error && verifierDown && <div className="status-error" role="status">{verifier.error ?? "The gateway proof verifier is unavailable."}</div>}
      <div className="status-grid">
        <div className="status-cell">
          <span className="field-label">Cloudflare Gateway</span>
          <div><Badge tone={loading ? "progress" : verifierDown ? "bad" : health ? "good" : error ? "bad" : "neutral"}>{gatewayState}</Badge></div>
          <span className="muted">{verifierDown ? "Native verifier unreachable" : health?.runtime === "node-dev" ? "Local Node gateway" : health?.runtime === "cloudflare-worker" ? "Cloudflare Worker" : "Gateway runtime"}</span>
        </div>
        <div className="status-cell">
          <span className="field-label">AWS Nitro EC2 Prover</span>
          <div><Badge tone={prover?.reachable ? "good" : fleetState === "starting" || fleetState === "stopping" ? "progress"
            : fleetState === "stopped" || fleetState === "unknown" || !prover ? "neutral" : "bad"}>
            {prover?.reachable ? "Reachable" : fleetState === "stopped" ? "Stopped"
              : fleetState === "starting" ? "Starting" : fleetState === "stopping" ? "Stopping"
                : fleetState === "unknown" ? "State unknown"
                : prover ? prover.configured ? "Unreachable" : "Not configured" : "Unknown"}
          </Badge></div>
          <span className="muted">Version {prover?.version ?? "—"} · Active jobs {prover?.activeJobs ?? "—"}</span>
        </div>
        <div className="status-cell">
          <span className="field-label">Observation proof</span>
          <div><Badge tone={zk ? "good" : "neutral"}>{zk ? "Barretenberg ZK"
            : fleetState === "stopped" ? "Starts on request" : fleetState === "starting" ? "Waiting for Nitro"
              : "ZK prover unavailable"}</Badge></div>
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
