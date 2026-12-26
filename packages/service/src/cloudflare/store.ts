import { catalog, catalogFeeds } from "../catalog";
import { feedScale, reading } from "../feed-meta";
import policy from "../../../../docs/examples/policy.json";
import observation from "../../../../docs/examples/observation.json";
import registration from "../../../../docs/examples/registration.json";
import {
  mockDeploymentId, mockKeyHash, mockPublicKey, mockSignature, parsePolicy,
  type HealthResponse, type HistoryPage, type ObservationResult, type Policy, type SessionRecord, type TrackedFeed,
} from "@nanofetch/sdk";

export { observation as exampleObservation, registration as exampleRegistration };
export const examplePolicy = parsePolicy(policy);

export const mockSession = {
  keyHash: mockKeyHash, deploymentId: mockDeploymentId, publicKey: mockPublicKey,
  issuedAtMs: 1, expiresAtMs: Number.MAX_SAFE_INTEGER, mock: true,
} as const;

export async function seededFeeds() {
  const feeds = await catalogFeeds();
  return catalog.map(({ policy, example }, index) => {
    const feed = feeds[index]!;
    const path = policy.program.outputs[0]!.expr.match(/\$(?:\.\w+|\[\d+\])+/)?.[0];
    let value = example;
    for (const key of path?.match(/\w+/g) ?? []) {
      if (!value || typeof value !== "object") throw new Error("Invalid catalog example.");
      value = Reflect.get(value, key);
    }
    const price = Number(value);
    if (!Number.isFinite(price)) throw new Error("Missing catalog value.");
    return { feed, policy, price };
  });
}

function mockObservation(policyHash: string, observedAtMs: number, price: number, feed?: TrackedFeed) {
  const word = (value: number) => value.toString(16).padStart(64, "0");
  const startedAtMs = observedAtMs - 300;
  const payload = feed?.schema.length === 1
    ? "0x" + BigInt.asUintN(256, BigInt(Math.round(price * feedScale(feed.category)))).toString(16).padStart(64, "0")
    : "0x" + word(Math.round(price * 1e8)) + word(observedAtMs - 400);
  const result = { payload, observedAtMs, startedAtMs, keyHash: mockSession.keyHash };
  return { ...result, signature: mockSignature(policyHash, result) };
}

export interface PageRequest {
  route: "public" | "paid";
  policyHash: string;
  from: number;
  to: number;
  limit: number;
  cursor: string | null;
}

type Candle = { time: number; open: number; high: number; low: number; close: number };
type Purchase = { terms: string; item: ObservationResult | HistoryPage };

export interface GatewayStore {
  health: HealthResponse;
  feeds: TrackedFeed[];
  policy(hash: string): Policy | undefined;
  session(hash: string): SessionRecord | undefined;
  latest(hash: string): ObservationResult | undefined;
  recent(hash: string): ObservationResult[];
  series(feed: TrackedFeed, from: number, to: number, bucket: number): Candle[];
  history(query: PageRequest): HistoryPage | undefined;
  observe(hash: string, policy: Policy, cutoff: number): ObservationResult | undefined;
  purchase(id: string): Purchase | undefined;
  savePurchase(id: string, purchase: Purchase): void;
  tick(): void;
}

export const poolStatus = {
  collector: "mock-local", awsConnected: false, teeConnected: false, keyHash: mockSession.keyHash,
} as const;

export async function createMemoryGatewayStore(clock = Date.now, source = seededFeeds()): Promise<GatewayStore> {
  const seeds = await source;
  const feeds = seeds.map(({ feed }) => feed);
  const policies = new Map(seeds.map(({ feed, policy }) => [feed.policyHash, policy]));
  const sessions = new Map<string, SessionRecord>([mockSession, registration.session].map(s => [s.keyHash, s]));
  const purchases = new Map<string, Purchase>();
  const cursors = new Map<string, { terms: string; snapshot: number; offset: number }>();
  const archive = new Map<string, { seq: number; result: ObservationResult }[]>();
  let sequence = 0;

  function archiveValue(hash: string, time: number, price: number) {
    const result = mockObservation(hash, time, price, feeds.find(feed => feed.policyHash === hash));
    const rows = archive.get(hash) ?? [];
    // Each series has strictly increasing times. Its index stays in descending order.
    rows.unshift({ seq: ++sequence, result });
    archive.set(hash, rows);
    return result;
  }

  const now = clock();
  for (const { feed, price } of seeds) {
    for (let i = 47; i >= 0; i--) {
      const value = feed.category === "Other" ? Math.max(0, price - Math.floor(i / 4)) : price * (1 + Math.sin(i * 0.7) / 100);
      archiveValue(feed.policyHash, now - i * feed.intervalSeconds * 1000, value);
    }
  }

  function latest(hash: string) {
    return archive.get(hash)?.[0]?.result;
  }

  function collect(hash: string, time: number) {
    const seed = seeds.find(({ feed }) => feed.policyHash === hash);
    return archiveValue(hash, time, seed?.price ?? 4.000001);
  }

  return {
    feeds,
    health: {
      ok: true, ready: true, mode: "mock-local", deployment: "nitro-local-mock",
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
    // Summary reads do not allocate history cursors.
    recent: hash => (archive.get(hash) ?? []).slice(0, 48).map(row => row.result),
    series(feed, from, to, bucket) {
      const candles: Candle[] = [];
      const rows = archive.get(feed.policyHash) ?? [];
      for (let i = rows.length - 1; i >= 0; i--) {
        const { observedAtMs, payload } = rows[i]!.result;
        if (observedAtMs < from || observedAtMs >= to) continue;
        const time = Math.floor(observedAtMs / bucket) * bucket;
        const { value } = reading(payload, feed);
        const last = candles.at(-1);
        if (last && last.time === time) {
          last.high = Math.max(last.high, value);
          last.low = Math.min(last.low, value);
          last.close = value;
        } else candles.push({ time, open: value, high: value, low: value, close: value });
      }
      return candles;
    },
    history({ cursor, route, policyHash, from, to, limit }) {
      const terms = JSON.stringify([route, policyHash, from, to, limit]);
      const page = cursor === null ? { terms, snapshot: sequence, offset: 0 } : cursors.get(cursor);
      if (!page || page.terms !== terms) return;
      const rows = (archive.get(policyHash) ?? [])
        .filter(row => row.seq <= page.snapshot)
        .map(row => row.result)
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
