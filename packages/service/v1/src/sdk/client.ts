import { hashPolicy } from "./policy.ts";
import { verifyHistory, verifyLive } from "./verify.ts";
import type {
  ErrorResponse, HealthResponse, HistoryPage, HistoryQuery, ObservationResult,
  ObserveRequest, PolicyV1, PublicFeedValue, SessionRecord, TrackedFeed,
} from "./types.ts";

export class NanoFetchError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function query(params: HistoryQuery) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  return search;
}

function hashPath(hash: string) {
  if (!/^0x[0-9a-f]{64}$/.test(hash)) throw new Error("Expected a 32-byte hash.");
  return hash;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${label}.`);
  return value as Record<string, unknown>;
}

function asString(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(`Invalid ${label}.`);
  return value;
}

function asBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`Invalid ${label}.`);
  return value;
}

function asPositiveInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid ${label}.`);
  return value;
}

function asHex(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^0x[0-9a-f]*$/.test(value)) throw new Error(`Invalid ${label}.`);
  return value;
}

function asHash(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/.test(value)) throw new Error(`Invalid ${label}.`);
  return value;
}

function parseHealth(value: unknown): HealthResponse {
  const obj = asRecord(value, "health response");
  const bindings = asRecord(obj.bindings, "health bindings");
  return {
    ok: asBoolean(obj.ok, "health.ok"),
    ready: asBoolean(obj.ready, "health.ready"),
    mode: asString(obj.mode, "health.mode"),
    deployment: asString(obj.deployment, "health.deployment"),
    bindings: {
      d1: asString(bindings.d1, "bindings.d1"),
      r2: asString(bindings.r2, "bindings.r2"),
      poolCoordinator: asString(bindings.poolCoordinator, "bindings.poolCoordinator"),
      cron: asString(bindings.cron, "bindings.cron"),
    },
    collector: asString(obj.collector, "health.collector"),
    awsConnected: asBoolean(obj.awsConnected, "health.awsConnected"),
    teeConnected: asBoolean(obj.teeConnected, "health.teeConnected"),
  };
}

const categories = new Set<TrackedFeed["category"]>(["Crypto", "FX", "Stocks", "Commodities", "Weather", "Other"]);

function parseTrackedFeed(value: unknown): TrackedFeed {
  const obj = asRecord(value, "tracked feed");
  const category = asString(obj.category, "feed.category") as TrackedFeed["category"];
  if (!categories.has(category)) throw new Error("Invalid feed.category.");
  if (!Array.isArray(obj.schema)) throw new Error("Invalid feed.schema.");
  return {
    policyHash: asHash(obj.policyHash, "feed.policyHash"),
    label: asString(obj.label, "feed.label"),
    category,
    source: asString(obj.source, "feed.source"),
    schema: obj.schema.map(item => {
      const col = asRecord(item, "feed.schema item");
      return { name: asString(col.name, "schema.name"), solType: col.solType as TrackedFeed["schema"][number]["solType"] };
    }),
    intervalSeconds: asPositiveInt(obj.intervalSeconds, "feed.intervalSeconds"),
  };
}

function parseFeeds(value: unknown): TrackedFeed[] {
  if (!Array.isArray(value)) throw new Error("Invalid feeds response.");
  return value.map(parseTrackedFeed);
}

function parsePublicValue(value: unknown): PublicFeedValue {
  const obj = asRecord(value, "public value");
  return {
    payload: asHex(obj.payload, "payload"),
    observedAtMs: asPositiveInt(obj.observedAtMs, "observedAtMs"),
  };
}

function parseObservation(value: unknown): ObservationResult {
  const obj = asRecord(value, "observation result");
  return {
    payload: asHex(obj.payload, "result.payload"),
    keyHash: asHash(obj.keyHash, "result.keyHash"),
    startedAtMs: asPositiveInt(obj.startedAtMs, "result.startedAtMs"),
    observedAtMs: asPositiveInt(obj.observedAtMs, "result.observedAtMs"),
    signature: asHex(obj.signature, "result.signature"),
  };
}

function parseSession(value: unknown): SessionRecord {
  const obj = asRecord(value, "session record");
  const registrationProof = obj.registrationProof === undefined ? undefined : asString(obj.registrationProof, "session.registrationProof");
  if (obj.mock !== undefined && obj.mock !== true) throw new Error("Invalid session.mock.");
  return {
    deploymentId: asHash(obj.deploymentId, "session.deploymentId"),
    keyHash: asHash(obj.keyHash, "session.keyHash"),
    publicKey: asHex(obj.publicKey, "session.publicKey"),
    issuedAtMs: asPositiveInt(obj.issuedAtMs, "session.issuedAtMs"),
    expiresAtMs: asPositiveInt(obj.expiresAtMs, "session.expiresAtMs"),
    ...(registrationProof !== undefined && { registrationProof }),
    ...(obj.mock === true && { mock: true as const }),
  };
}

function parsePolicy(value: unknown): PolicyV1 {
  const obj = asRecord(value, "policy");
  const transport = asRecord(obj.transport, "policy.transport");
  const program = asRecord(obj.program, "policy.program");
  const time = asRecord(obj.time, "policy.time");
  if (obj.version !== 1 || program.dslVersion !== 1 || !Array.isArray(program.outputs) || !Array.isArray(program.requires)) {
    throw new Error("Invalid policy.");
  }
  asString(transport.url, "policy.transport.url");
  asPositiveInt(time.maxRequestDurationMs, "policy.time.maxRequestDurationMs");
  return obj as unknown as PolicyV1;
}

function parseHistoryPage<T>(value: unknown, parseItem: (item: unknown) => T): HistoryPage<T> {
  const obj = asRecord(value, "history page");
  if (!Array.isArray(obj.items)) throw new Error("Invalid history page items.");
  if (obj.nextCursor !== null && typeof obj.nextCursor !== "string") throw new Error("Invalid history page nextCursor.");
  return { items: obj.items.map(parseItem), nextCursor: obj.nextCursor };
}

export function createNanoFetchClient({ baseUrl, apiKey, requestFetch = fetch }: {
  baseUrl: string;
  apiKey?: string;
  requestFetch?: (url: URL, init: RequestInit) => Promise<Response>;
}) {
  async function request<T>(path: string, parse: (value: unknown) => T, paid = false, body?: ObserveRequest): Promise<T> {
    const headers = new Headers();
    if (paid) {
      headers.set("Idempotency-Key", crypto.randomUUID());
      if (apiKey) headers.set("X-API-Key", apiKey);
    }
    if (body) headers.set("Content-Type", "application/json");
    const response = await requestFetch(new URL("/v1/" + path, baseUrl), {
      headers, redirect: "error", ...(body && { method: "POST", body: JSON.stringify(body) }),
    });
    const raw: unknown = await response.json();
    if (!response.ok) {
      const error = asRecord(asRecord(raw, "error response").error, "error payload") as ErrorResponse["error"];
      throw new NanoFetchError(response.status, asString(error.code, "error.code"), asString(error.message, "error.message"));
    }
    return parse(raw);
  }

  const getSession = (keyHash: string) => request("sessions/" + hashPath(keyHash), parseSession);
  return {
    getHealth: () => request("health", parseHealth),
    getFeeds: () => request("feeds", parseFeeds),
    getFeedLatest: (hash: string) => request(`feeds/${hashPath(hash)}/latest`, parsePublicValue),
    getFeedHistory: (hash: string, range: HistoryQuery) =>
      request(`feeds/${hashPath(hash)}/history?${query(range)}`, value => parseHistoryPage(value, parsePublicValue)),
    getPolicy: (hash: string) => request("policies/" + hashPath(hash), parsePolicy),
    getSession,
    async observe(input: ObserveRequest) {
      const { observedAfterMs } = input;
      const policyHash = input.policyHash ?? await hashPolicy(input.policy);
      const result = await request("observe", parseObservation, true, input);
      const verification = verifyLive(result, await getSession(result.keyHash), policyHash, { observedAfterMs });
      if (!verification.ok) throw new Error(verification.error);
      return result;
    },
    async getHistory(params: HistoryQuery & { policyHash: string }) {
      const { policyHash } = params;
      const page = await request("history?" + query(params), value => parseHistoryPage(value, parseObservation), true);
      const sessions = new Map<string, SessionRecord>();
      for (const result of page.items) {
        const session = sessions.get(result.keyHash) ?? await getSession(result.keyHash);
        const verification = verifyHistory(result, session, policyHash);
        if (!verification.ok) throw new Error(verification.error);
        sessions.set(result.keyHash, session);
      }
      return page;
    },
  };
}
