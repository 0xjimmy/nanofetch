import type { HealthResponse, HistoryPage, ObservationResult, PolicyV1, SessionRecord, TrackedFeed } from "../sdk/index.ts";
import { exampleRegistration, mockObservation, mockSession, seededFeeds } from "./fixtures.ts";

export interface PageRequest {
  route: "public" | "paid";
  policyHash: string;
  from: number;
  to: number;
  limit: number;
  cursor: string | null;
}

type Purchase = { terms: string; item: ObservationResult | HistoryPage };

export interface GatewayStore {
  health: HealthResponse;
  feeds: TrackedFeed[];
  policy(hash: string): PolicyV1 | undefined;
  session(hash: string): SessionRecord | undefined;
  latest(hash: string): ObservationResult | undefined;
  history(query: PageRequest): HistoryPage | undefined;
  observe(hash: string, policy: PolicyV1, cutoff: number): ObservationResult | undefined;
  purchase(id: string): Purchase | undefined;
  savePurchase(id: string, purchase: Purchase): void;
  tick(): void;
}

export const poolStatus = {
  collector: "mock-local", awsConnected: false, teeConnected: false, keyHash: mockSession.keyHash,
} as const;

export async function createMemoryGatewayStore(clock = Date.now): Promise<GatewayStore> {
  const seeds = await seededFeeds();
  const feeds = seeds.map(({ feed }) => feed);
  const policies = new Map(seeds.map(({ feed, policy }) => [feed.policyHash, policy]));
  const sessions = new Map<string, SessionRecord>([mockSession, exampleRegistration.session].map(s => [s.keyHash, s]));
  const purchases = new Map<string, Purchase>();
  const cursors = new Map<string, { terms: string; snapshot: number; offset: number }>();
  const archive = new Map<string, { seq: number; object: string }[]>();
  const objects = new Map<string, ObservationResult>();
  let sequence = 0;

  function archiveValue(hash: string, time: number, price: number) {
    const result = mockObservation(hash, time, price);
    const object = `results/${hash}/${time}`;
    objects.set(object, result);
    const rows = archive.get(hash) ?? [];
    // Each series has strictly increasing times. Its index stays in descending order.
    rows.unshift({ seq: ++sequence, object });
    archive.set(hash, rows);
    return result;
  }

  const now = clock();
  for (const { feed, price } of seeds) {
    for (let i = 47; i >= 0; i--) {
      const value = feed.category === "Other" ? price - i : price * (1 + Math.sin(i * 0.7) / 100);
      archiveValue(feed.policyHash, now - i * feed.intervalSeconds * 1000, value);
    }
  }

  function latest(hash: string) {
    const row = archive.get(hash)?.[0];
    return row && objects.get(row.object);
  }

  function collect(hash: string, time: number) {
    const seed = seeds.find(({ feed }) => feed.policyHash === hash);
    return archiveValue(hash, time, seed?.price ?? 4.000001);
  }

  return {
    feeds,
    health: {
      ok: true, ready: true, mode: "mock-local", deployment: "nitro-v1-local-mock",
      bindings: { d1: "mock", r2: "mock", poolCoordinator: "mock", cron: "mock" },
      collector: poolStatus.collector, awsConnected: poolStatus.awsConnected, teeConnected: poolStatus.teeConnected,
    },
    policy: hash => policies.get(hash),
    session: hash => sessions.get(hash),
    purchase: id => purchases.get(id),
    savePurchase: (id, purchase) => purchases.set(id, purchase),
    latest,
    observe(hash, policy, cutoff) {
      const time = clock();
      const cached = latest(hash);
      if (cached && cached.observedAtMs > cutoff && time - cached.observedAtMs <= 60_000) return cached;
      // Simulate a clock tick when the caller just read the latest value.
      if (cutoff >= time + 1000) return;
      policies.set(hash, policy);
      return collect(hash, Math.max(time, cutoff + 1));
    },
    history({ cursor, route, policyHash, from, to, limit }) {
      const terms = JSON.stringify([route, policyHash, from, to, limit]);
      const page = cursor === null ? { terms, snapshot: sequence, offset: 0 } : cursors.get(cursor);
      if (!page || page.terms !== terms) return;
      const rows = (archive.get(policyHash) ?? [])
        .filter(row => row.seq <= page.snapshot)
        .map(row => objects.get(row.object)!)
        .filter(row => row.observedAtMs >= from && row.observedAtMs < to);
      const offset = page.offset + limit;
      const nextCursor = offset < rows.length ? crypto.randomUUID() : null;
      if (nextCursor) cursors.set(nextCursor, { ...page, offset });
      return { items: rows.slice(page.offset, offset), nextCursor };
    },
    tick() {
      const time = clock();
      for (const { policyHash, intervalSeconds } of feeds) {
        if (time - latest(policyHash)!.observedAtMs >= intervalSeconds * 1000) collect(policyHash, time);
      }
    },
  };
}
