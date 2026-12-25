import { Badge } from "@/components/ui/badge";
import { TableCell, TableRow } from "@/components/ui/table";
import type { HealthResponse } from "@nanofetch/sdk";
import { DataTable, Panel, type browserClient, usePublicData } from "@/layout";

type Snapshot = { health: HealthResponse; count: number; latency?: number };

async function loadHealth(api: ReturnType<typeof browserClient>): Promise<Snapshot> {
  const start = performance.now();
  const [health, feeds] = await Promise.all([api.getHealth(), api.getFeeds()]);
  return { health, count: feeds.length, latency: Math.round(performance.now() - start) };
}

export default function Status(initial: Snapshot) {
  const { data, failed } = usePublicData(initial, loadHealth);
  const { health, count, latency } = data.value;
  const { bindings } = health;
  return <section class="section" id="status">
    <div class="actions"><h1>Service status</h1>
      <Badge variant="secondary">{failed.value ? "Unavailable" : health.ready && health.ok ? "Ready" : "Not ready"}</Badge>
    </div>
    <p class="muted"><code>{health.deployment}</code> · {count} feeds · {failed.value ? "Last known" : latency === undefined ? "Checking…" : latency + " ms"}</p>
    <div class="split">
      <Panel id="services" title="Cloudflare services">
        <DataTable headings={["Service", "Binding", "State"]}>
          {[
            ["D1", "SERVICE_DB", bindings.d1], ["R2", "EVIDENCE_BUCKET", bindings.r2],
            ["Durable Object", "POOL_COORDINATOR", bindings.poolCoordinator], ["Cron Trigger", "Every minute", bindings.cron],
          ].map(([name, binding, state]) => <TableRow key={name}>
            <TableCell>{name}</TableCell><TableCell><code>{binding}</code></TableCell><TableCell>{state}</TableCell>
          </TableRow>)}
        </DataTable>
      </Panel>
      <Panel id="collector" title="Collector">
        <Badge variant="outline">{health.collector}</Badge>
        <p>AWS: {health.awsConnected ? "connected" : "disconnected"}</p>
        <p>TEE: {health.teeConnected ? "connected" : "disconnected"}</p>
        <p class="muted">Refreshes every 10s.</p>
      </Panel>
    </div>
  </section>;
}
