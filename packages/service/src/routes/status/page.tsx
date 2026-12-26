import { Badge } from "@/components/ui/badge";
import { type browserClient, usePublicData } from "@/layout";

type Snapshot = { ready: boolean; count: number; latency?: number };

async function loadHealth(api: ReturnType<typeof browserClient>): Promise<Snapshot> {
  const start = performance.now();
  const [health, feeds] = await Promise.all([api.getHealth(), api.getFeeds()]);
  return { ready: health.ready && health.ok, count: feeds.length, latency: Math.round(performance.now() - start) };
}

export default function Status(initial: Snapshot) {
  const { data, failed } = usePublicData(initial, loadHealth);
  const { ready, count, latency } = data.value;
  return <section class="section" id="status">
    <div class="actions"><h1>Service status</h1>
      <Badge variant="secondary">{failed.value ? "Unavailable" : ready ? "Ready" : "Not ready"}</Badge>
    </div>
    <p class="muted">{failed.value || !ready ? "The gateway is unavailable. Retrying in 10 seconds."
      : count + " feeds" + (latency === undefined ? "" : " · " + latency + " ms")}</p>
  </section>;
}
