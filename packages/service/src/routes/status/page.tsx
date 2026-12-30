import type { HealthResponse } from "@nanofetch/sdk";
import { Badge } from "@/components/ui/badge";
import { type browserClient, Panel, usePublicData } from "@/layout";
import { isStale } from "../feeds/data";

type Snapshot = {
  health: HealthResponse | null;
  feeds: { recent: number; stale: number; empty: number } | null;
};

export async function loadHealth(api: ReturnType<typeof browserClient>): Promise<Snapshot> {
  const [health, summaries] = await Promise.all([
    api.getHealth(), api.getFeedSummaries().catch(() => null),
  ]);
  if (!summaries) return { health, feeds: null };
  const now = Date.now();
  const feeds = { recent: 0, stale: 0, empty: 0 };
  for (const { feed, items } of summaries) {
    if (!items[0]) feeds.empty++;
    else if (isStale(feed, items[0], now)) feeds.stale++;
    else feeds.recent++;
  }
  return { health, feeds };
}

export default function Status(initial: Snapshot) {
  const { data, failed } = usePublicData(initial, loadHealth);
  const { health, feeds } = data.value;
  const unavailable = failed.value || !health?.ok;
  const readiness = unavailable ? "Gateway unavailable" : health.ready ? "Ready"
    : health.collector === "unconfigured" ? "Collector unconfigured" : "Collector unavailable";
  return <section class="section" id="status">
    <div class="actions"><h1>Service status</h1>
      <Badge role="status" variant="secondary">{readiness}</Badge>
    </div>
    {unavailable ? <p class="muted">Retrying in 10 seconds.</p> : (
      <div class="grid gap-6 md:grid-cols-2">
        <Panel title="Gateway">
          <dl class="grid grid-cols-[auto_1fr] gap-x-6 gap-y-3 text-sm wrap-anywhere">
            <dt class="muted">Collector</dt><dd>{health.collector}</dd>
          </dl>
        </Panel>
        <Panel title="Public feeds">
          <dl class="grid grid-cols-[1fr_auto] gap-3 text-sm tabular-nums">
            <dt>Tracked</dt><dd>{health.feeds}</dd>
            {feeds && <>
              <dt>Recent</dt><dd>{feeds.recent}</dd>
              <dt>Stale</dt><dd>{feeds.stale}</dd>
              <dt>No observations</dt><dd>{feeds.empty}</dd>
            </>}
          </dl>
          <p class="muted">{feeds ? "A value becomes stale after two collection intervals."
            : "Feed status unavailable. Retrying in 10 seconds."}</p>
          <a class="link" href="/feeds">Browse feeds</a>
        </Panel>
      </div>
    )}
  </section>;
}
