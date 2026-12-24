import policy from "../../../../docs/examples/policy.json";
import observation from "../../../../docs/examples/observation.json";
import registration from "../../../../docs/examples/registration.json";
import {
  hashPolicy, mockDeploymentId, mockKeyHash, mockPublicKey, mockSignature, parsePolicy,
  type HealthResponse, type HistoryPage, type ObservationResult, type Policy, type SessionRecord, type TrackedFeed,
} from "@nanofetch/sdk";

export { observation as exampleObservation, registration as exampleRegistration };
export const examplePolicy = parsePolicy(policy);

export const mockSession = {
  keyHash: mockKeyHash, deploymentId: mockDeploymentId, publicKey: mockPublicKey,
  issuedAtMs: 1, expiresAtMs: Number.MAX_SAFE_INTEGER, mock: true,
} as const;

const seeds = [
  ["BTC", "BTC/USD", "Crypto", 97_512.24, 10],
  ["ETH", "ETH/USD", "Crypto", 3_624.50, 10],
  ["SOL", "SOL/USD", "Crypto", 174.13, 10],
  ["EUR", "EUR/USD", "FX", 1.0842, 30],
  ["AAPL", "AAPL/USD", "Stocks", 213.58, 60],
  ["XAU", "XAU/USD", "Commodities", 2_656.11, 60],
  ["NYC", "NYC Temp", "Weather", 21.5, 300],
  ["GITHUB", "GitHub Stars", "Other", 12_458, 600],
] as const;

export function seededFeeds() {
  return Promise.all(seeds.map(async ([symbol, label, category, price, intervalSeconds]) => {
    const url = examplePolicy.transport.url.replace("asset=BTC", "asset=" + symbol);
    const policy = { ...examplePolicy, transport: { ...examplePolicy.transport, url } };
    const feed: TrackedFeed = {
      policyHash: await hashPolicy(policy), label, category, source: new URL(url).hostname,
      schema: policy.program.outputs.map(({ name, solType }) => ({ name, solType })),
      intervalSeconds,
    };
    return { feed, policy, price };
  }));
}

function mockObservation(policyHash: string, observedAtMs: number, price: number) {
  const word = (value: number) => value.toString(16).padStart(64, "0");
  const startedAtMs = observedAtMs - 300;
  const payload = "0x" + word(Math.round(price * 1e8)) + word(observedAtMs - 400);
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

type Purchase = { terms: string; item: ObservationResult | HistoryPage };

export interface GatewayStore {
  health: HealthResponse;
  feeds: TrackedFeed[];
  policy(hash: string): Policy | undefined;
  session(hash: string): SessionRecord | undefined;
  latest(hash: string): ObservationResult | undefined;
  history(query: PageRequest): HistoryPage | undefined;
  observe(hash: string, policy: Policy, cutoff: number): ObservationResult | undefined;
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
  const sessions = new Map<string, SessionRecord>([mockSession, registration.session].map(s => [s.keyHash, s]));
  const purchases = new Map<string, Purchase>();
  const cursors = new Map<string, { terms: string; snapshot: number; offset: number }>();
  const archive = new Map<string, { seq: number; result: ObservationResult }[]>();
  let sequence = 0;

  function archiveValue(hash: string, time: number, price: number) {
    const result = mockObservation(hash, time, price);
    const rows = archive.get(hash) ?? [];
    // Each series has strictly increasing times. Its index stays in descending order.
    rows.unshift({ seq: ++sequence, result });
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
