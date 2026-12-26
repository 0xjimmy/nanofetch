import { parseFeedSchema, parsePolicy } from "./policy.ts";
import { maxPolicyBytes, PolicyError } from "./policy-json.ts";
import { createPolicyVerifier } from "./verify.ts";
import type {
  HealthResponse, HistoryPage, HistoryQuery, ObservationResult,
  ObserveRequest, PublicFeedValue, SessionRecord, TrackedFeed,
} from "./index.ts";

export { parsePolicy };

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

function asRecord(value: unknown, label: string, fields?: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${label}.`);
  if (fields && Object.keys(value).some(key => !fields.includes(key))) throw new Error(`Invalid ${label} field.`);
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

function asPositiveInt(value: unknown, label: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`Invalid ${label}.`);
  return value;
}

function asHex(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^0x(?:[0-9a-f]{2})+$/.test(value)) throw new Error(`Invalid ${label}.`);
  return value;
}

function asHash(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/.test(value)) throw new Error(`Invalid ${label}.`);
  return value;
}

function parseHealth(value: unknown): HealthResponse {
  const obj = asRecord(value, "health response", [
    "ok", "ready", "mode", "deployment", "bindings", "collector", "awsConnected", "teeConnected",
  ]);
  const bindings = asRecord(obj.bindings, "health bindings", ["d1", "r2", "poolCoordinator", "cron"]);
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

const categories = ["Crypto", "FX", "Stocks", "Commodities", "Weather", "Other"] as const;

function parseTrackedFeed(value: unknown): TrackedFeed {
  const obj = asRecord(value, "tracked feed", ["policyHash", "label", "category", "source", "schema", "intervalSeconds"]);
  const category = categories.find(name => name === obj.category);
  if (!category) throw new Error("Invalid feed.category.");
  return {
    policyHash: asHash(obj.policyHash, "feed.policyHash"),
    label: asString(obj.label, "feed.label"),
    category,
    source: asString(obj.source, "feed.source"),
    schema: parseFeedSchema(obj.schema),
    intervalSeconds: asPositiveInt(obj.intervalSeconds, "feed.intervalSeconds"),
  };
}

function parseFeeds(value: unknown): TrackedFeed[] {
  if (!Array.isArray(value)) throw new Error("Invalid feeds response.");
  return value.map(parseTrackedFeed);
}

function parsePublicValue(value: unknown): PublicFeedValue {
  const obj = asRecord(value, "public value", ["payload", "observedAtMs"]);
  return {
    payload: asHex(obj.payload, "payload"),
    observedAtMs: asPositiveInt(obj.observedAtMs, "observedAtMs"),
  };
}

export function parseObservation(value: unknown): ObservationResult {
  const obj = asRecord(value, "observation result", ["payload", "observedAtMs", "startedAtMs", "keyHash", "signature"]);
  return {
    payload: asHex(obj.payload, "result.payload"),
    keyHash: asHash(obj.keyHash, "result.keyHash"),
    startedAtMs: asPositiveInt(obj.startedAtMs, "result.startedAtMs"),
    observedAtMs: asPositiveInt(obj.observedAtMs, "result.observedAtMs"),
    signature: asHex(obj.signature, "result.signature"),
  };
}

function parseSession(value: unknown): SessionRecord {
  const obj = asRecord(value, "session record", [
    "deploymentId", "keyHash", "publicKey", "issuedAtMs", "expiresAtMs", "registrationProof", "mock",
  ]);
  const registrationProof = obj.registrationProof === undefined ? undefined : asHex(obj.registrationProof, "session.registrationProof");
  if (obj.mock !== undefined && obj.mock !== true) throw new Error("Invalid session.mock.");
  const issuedAtMs = asPositiveInt(obj.issuedAtMs, "session.issuedAtMs");
  const expiresAtMs = asPositiveInt(obj.expiresAtMs, "session.expiresAtMs");
  const publicKey = asHex(obj.publicKey, "session.publicKey");
  if (issuedAtMs >= expiresAtMs || publicKey.length !== 514) throw new Error("Invalid session record.");
  return {
    deploymentId: asHash(obj.deploymentId, "session.deploymentId"),
    keyHash: asHash(obj.keyHash, "session.keyHash"),
    publicKey, issuedAtMs, expiresAtMs,
    ...(registrationProof !== undefined && { registrationProof }),
    ...(obj.mock === true && { mock: true as const }),
  };
}

export function parseHistoryPage<T>(value: unknown, parseItem: (item: unknown) => T): HistoryPage<T> {
  const obj = asRecord(value, "history page", ["items", "nextCursor"]);
  if (!Array.isArray(obj.items) || obj.items.length > 100) throw new Error("Invalid history page items.");
  if (obj.nextCursor !== null && (typeof obj.nextCursor !== "string" || !obj.nextCursor)) throw new Error("Invalid history page nextCursor.");
  return { items: obj.items.map(parseItem), nextCursor: obj.nextCursor };
}

export async function readApiResponse(response: Response): Promise<unknown> {
  const raw: unknown = await response.json();
  if (response.ok) return raw;
  const obj = asRecord(raw, "error response", ["error"]);
  const error = asRecord(obj.error, "error payload", ["code", "message"]);
  throw new NanoFetchError(response.status, asString(error.code, "error.code"), asString(error.message, "error.message"));
}

async function readPolicy(response: Response) {
  if (!response.ok) await readApiResponse(response);
  const reader = response.body?.getReader();
  if (!reader) throw new PolicyError("policy", "Missing response body.");
  const bytes = new Uint8Array(maxPolicyBytes);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > maxPolicyBytes) {
        await reader.cancel();
        throw new PolicyError("policy", "Response exceeds 65,536 bytes.");
      }
      bytes.set(value, size);
      size += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  return parsePolicy(bytes.subarray(0, size));
}

export function createNanoFetchClient({ baseUrl, apiKey, requestFetch = fetch }: {
  baseUrl: string;
  apiKey?: string;
  requestFetch?: (url: URL, init: RequestInit) => Promise<Response>;
}) {
  async function send(path: string, paid = false, body?: ObserveRequest) {
    const headers = new Headers();
    if (paid) {
      headers.set("Idempotency-Key", crypto.randomUUID());
      if (apiKey) headers.set("X-API-Key", apiKey);
    }
    if (body) headers.set("Content-Type", "application/json");
    return requestFetch(new URL("/api/" + path, baseUrl), {
      headers, redirect: "error", ...(body && { method: "POST", body: JSON.stringify(body) }),
    });
  }

  async function request<T>(path: string, parse: (value: unknown) => T, paid = false, body?: ObserveRequest): Promise<T> {
    const response = await send(path, paid, body);
    return parse(await readApiResponse(response));
  }

  async function getSession(keyHash: string) {
    const session = await request("sessions/" + hashPath(keyHash), parseSession);
    if (session.keyHash !== keyHash) throw new Error("Session key hash mismatch.");
    return session;
  }

  async function resolvePolicy(hash: string) {
    const policy = await readPolicy(await send("policies/" + hashPath(hash)));
    const verifier = await createPolicyVerifier(policy);
    if (verifier.policyHash !== hash) throw new Error("Policy hash mismatch.");
    return { policy, verifier };
  }

  return {
    getHealth: () => request("health", parseHealth),
    getFeeds: () => request("feeds", parseFeeds),
    getFeedSummaries: () => request("feeds/summary", value => {
      if (!Array.isArray(value)) throw new Error("Invalid feed summaries.");
      return value.map(item => {
        const summary = asRecord(item, "feed summary", ["feed", "items"]);
        if (!Array.isArray(summary.items) || summary.items.length > 48) throw new Error("Invalid summary values.");
        return { feed: parseTrackedFeed(summary.feed), items: summary.items.map(parsePublicValue) };
      });
    }),
    getFeedLatest: (hash: string) => request(`feeds/${hashPath(hash)}/latest`, parsePublicValue),
    getFeedHistory: (hash: string, range: HistoryQuery) =>
      request(`feeds/${hashPath(hash)}/history?${query(range)}`, value => parseHistoryPage(value, parsePublicValue)),
    getPolicy: async (hash: string) => (await resolvePolicy(hash)).policy,
    getSession,
    async observe(input: ObserveRequest) {
      const observedAfterMs = asPositiveInt(input.observedAfterMs, "observedAfterMs");
      const { policyHash } = input;
      if ((input.policy !== undefined) === (policyHash !== undefined)) {
        throw new Error("Provide exactly one of policy or policyHash.");
      }
      const body: ObserveRequest = policyHash === undefined
        ? { policy: parsePolicy(input.policy), observedAfterMs }
        : { policyHash, observedAfterMs };
      const verifier = body.policyHash === undefined
        ? await createPolicyVerifier(body.policy)
        : (await resolvePolicy(body.policyHash)).verifier;
      const result = await request("observe", parseObservation, true, body);
      const verification = verifier.verifyLive(result, await getSession(result.keyHash), { observedAfterMs });
      if (!verification.ok) throw new Error(verification.error);
      return result;
    },
    async getHistory(params: HistoryQuery & { policyHash: string }) {
      const policyHash = hashPath(params.policyHash);
      const page = await request("history?" + query(params), value => parseHistoryPage(value, parseObservation), true);
      if (!page.items.length) return page;
      const { verifier } = await resolvePolicy(policyHash);
      const sessions = new Map<string, SessionRecord>();
      for (const result of page.items) {
        const session = sessions.get(result.keyHash) ?? await getSession(result.keyHash);
        const verification = verifier.verifyHistory(result, session);
        if (!verification.ok) throw new Error(verification.error);
        sessions.set(result.keyHash, session);
      }
      return page;
    },
  };
}
