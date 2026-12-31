import { BLS, ML_DSA, GNARK, type SigSuiteId } from "./suites.ts";
import { SIGNATURE_SUITES, type SuiteBytes } from "./crypto.ts";
import { isHash, isHex, type Hash, type Hex } from "viem";
import { parseAccess } from "./access.ts";
import { NanoFetchError, purchase, send, type PaymentAdapter, type RequestFetch } from "./payment.ts";
import { parseFeedSchema, parsePolicy } from "./policy.ts";
import { maxPolicyBytes, parseStrictJson, PolicyError } from "./policy-json.ts";
import type { VerifierTrust } from "./sessions.ts";
import { createPolicyVerifier, selectVerification, type VerificationOptions } from "./verify.ts";
import type {
  HealthResponse, HistoryPage, HistoryQuery, ObservationResult,
  ObserveRequest, PublicFeedValue, SessionRecord, TrackedFeed,
} from "./index.ts";

export { NanoFetchError, type PaymentAdapter, type PurchaseRequest, type RequestFetch } from "./payment.ts";
export { parsePolicy };

export interface FeedSeriesQuery { from: number; to: number; bucket: number }
export interface FeedBucket { time: number; open: number; high: number; low: number; close: number }
export interface FeedSeries { items: FeedBucket[] }

function query({ from, to, limit, cursor }: HistoryQuery, policyHash?: Hash) {
  const search = new URLSearchParams();
  if (policyHash) search.set("policyHash", policyHash);
  search.set("from", String(asPositiveInt(from, "from")));
  search.set("to", String(asPositiveInt(to, "to")));
  if (from >= to) throw new Error("Invalid time range.");
  if (limit !== undefined) search.set("limit", String(asPositiveInt(limit, "limit", 100)));
  if (cursor !== undefined) {
    if (!asString(cursor, "cursor")) throw new Error("Invalid cursor.");
    search.set("cursor", cursor);
  }
  return search;
}

function parseSeries(value: unknown, { from, to, bucket }: FeedSeriesQuery): FeedSeries {
  const { items } = asRecord(value, "feed series", ["items"]);
  if (!Array.isArray(items) || items.length > 181) throw new Error("Invalid feed series.");
  let previous = from - bucket;
  return { items: items.map(item => {
    const { time, open, high, low, close } = asRecord(item, "feed bucket", ["time", "open", "high", "low", "close"]);
    if (typeof time !== "number" || !Number.isSafeInteger(time) || time % bucket || time <= previous || time >= to ||
        typeof open !== "number" || typeof high !== "number" || typeof low !== "number" || typeof close !== "number" ||
        ![open, high, low, close].every(Number.isFinite) || low > Math.min(open, close) || high < Math.max(open, close)) {
      throw new Error("Invalid feed bucket.");
    }
    previous = time;
    return { time, open, high, low, close };
  }) };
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

function asHex(value: unknown, label: string, maxBytes = 65_536): Hex {
  if (typeof value !== "string" || value.length > maxBytes * 2 + 2 ||
      !isHex(value, { even: true }) || value === "0x" || value !== value.toLowerCase()) {
    throw new Error(`Invalid ${label}.`);
  }
  return value;
}

function asHash(value: unknown, label = "32-byte hash"): Hash {
  if (typeof value !== "string" || !isHash(value) || value !== value.toLowerCase()) throw new Error(`Invalid ${label}.`);
  return value;
}

function parseHealth(value: unknown): HealthResponse {
  const { ok, ready, collector, feeds } = asRecord(value, "health response", ["ok", "ready", "collector", "feeds"]);
  if (collector !== "ready" && collector !== "unconfigured" && collector !== "unavailable") {
    throw new Error("Invalid health.collector.");
  }
  if (typeof feeds !== "number" || !Number.isSafeInteger(feeds) || feeds < 0) throw new Error("Invalid health.feeds.");
  return { ok: asBoolean(ok, "health.ok"), ready: asBoolean(ready, "health.ready"), collector, feeds };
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

function suiteMap(input: unknown, field: "publicKeyBytes" | "signatureBytes"): SuiteBytes | undefined {
  if (input === undefined) return;
  const record = asRecord(input, field, [BLS, ML_DSA]);
  if (!Object.keys(record).length) throw new Error("Empty suite map.");
  const bytes: Partial<Record<SigSuiteId, Hex>> = {};
  for (const id of [BLS, ML_DSA] as const) {
    if (!Object.hasOwn(record, id)) continue;
    const size = SIGNATURE_SUITES[id][field];
    const value = asHex(record[id], id, size);
    if (value.length !== 2 + size * 2) throw new Error("Invalid suite encoding.");
    bytes[id] = value;
  }
  return Object.freeze(bytes);
}

export function parseObservation(value: unknown): ObservationResult {
  const obj = asRecord(value, "observation result", ["payload", "observedAtMs", "startedAtMs", "keyHash", "signature", "signatures"]);
  const signatures = suiteMap(obj.signatures, "signatureBytes");
  const signature = obj.signature === undefined ? signatures?.[BLS] : asHex(obj.signature, "result.signature", 128);
  if (!signature && !signatures || signature && signatures && signature !== signatures[BLS]) throw new Error("Invalid signature mirror.");
  return {
    payload: asHex(obj.payload, "result.payload"),
    keyHash: asHash(obj.keyHash, "result.keyHash"),
    startedAtMs: asPositiveInt(obj.startedAtMs, "result.startedAtMs"),
    observedAtMs: asPositiveInt(obj.observedAtMs, "result.observedAtMs"),
    ...(signature && { signature }), ...(signatures && { signatures }),
  };
}

export function parseSession(value: unknown): SessionRecord {
  const obj = asRecord(value, "session record", [
    "deploymentId", "keyHash", "publicKey", "publicKeys", "issuedAtMs", "expiresAtMs", "registrationProof", "registrationProofs",
  ]);
  const proofs = obj.registrationProofs === undefined ? undefined : asRecord(obj.registrationProofs, "proofs", [GNARK]);
  const proof = proofs && asHex(proofs[GNARK], GNARK, 576);
  const registrationProof = obj.registrationProof === undefined ? proof : asHex(obj.registrationProof, "session.registrationProof", 576);
  if (proof && (proof !== registrationProof || proof.length !== 1154)) throw new Error("Invalid registration proof.");
  const issuedAtMs = asPositiveInt(obj.issuedAtMs, "session.issuedAtMs");
  const expiresAtMs = asPositiveInt(obj.expiresAtMs, "session.expiresAtMs");
  const publicKeys = suiteMap(obj.publicKeys, "publicKeyBytes");
  const publicKey = obj.publicKey === undefined ? publicKeys?.[BLS] : asHex(obj.publicKey, "session.publicKey", 256);
  if (issuedAtMs >= expiresAtMs || !publicKey && !publicKeys || publicKey && (publicKey.length !== 514 ||
      publicKeys && publicKeys[BLS] !== publicKey)) throw new Error("Invalid session record.");
  return {
    deploymentId: asHash(obj.deploymentId, "session.deploymentId"),
    keyHash: asHash(obj.keyHash, "session.keyHash"),
    issuedAtMs, expiresAtMs, ...(publicKey && { publicKey }), ...(publicKeys && { publicKeys }),
    ...(registrationProof && { registrationProof }), ...(proof && { registrationProofs: Object.freeze({ [GNARK]: proof }) }),
  };
}

export function parseHistoryPage<T>(value: unknown, parseItem: (item: unknown) => T): HistoryPage<T> {
  const obj = asRecord(value, "history page", ["items", "nextCursor"]);
  if (!Array.isArray(obj.items) || obj.items.length > 100) throw new Error("Invalid history page items.");
  if (obj.nextCursor !== null && (typeof obj.nextCursor !== "string" || !obj.nextCursor)) throw new Error("Invalid history page nextCursor.");
  return { items: obj.items.map(parseItem), nextCursor: obj.nextCursor };
}

function readPage<T extends PublicFeedValue>(parse: (item: unknown) => T, { from, to, limit = 100 }: HistoryQuery) {
  return (value: unknown) => {
    const page = parseHistoryPage(value, parse);
    if (page.items.length > limit || page.items.some(({ observedAtMs: time }, i, items) =>
      time < from || time >= to || (i > 0 && time > items[i - 1]!.observedAtMs))) {
      throw new Error("Invalid history page range, count or order.");
    }
    return page;
  };
}

export async function readApiResponse(response: Response, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  let raw: unknown;
  try {
    raw = parseStrictJson(await readBoundedBytes(response, maxBytes));
  } catch {
    throw new NanoFetchError(response.status, "INVALID_RESPONSE", "Invalid JSON response.");
  }
  if (response.ok) return raw;
  let code: string;
  let message: string;
  try {
    const obj = asRecord(raw, "error response", response.status === 402 ? undefined : ["error"]);
    const error = asRecord(obj.error, "error payload", ["code", "message"]);
    code = asString(error.code, "error.code");
    message = asString(error.message, "error.message");
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(code)) throw new Error();
  } catch {
    throw new NanoFetchError(response.status, "INVALID_RESPONSE", "Invalid error payload.");
  }
  throw new NanoFetchError(response.status, code, message);
}

async function readBoundedBytes(response: Response, maxBytes: number) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError("Invalid response limit.");
  const reader = response.body?.getReader();
  if (!reader) throw new PolicyError("policy", "Missing response body.");
  let bytes = new Uint8Array(0);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const end = size + value.length;
      if (end > maxBytes) {
        await reader.cancel();
        throw new PolicyError("policy", `Response exceeds ${maxBytes.toLocaleString("en-US")} bytes.`);
      }
      if (end > bytes.length) {
        const next = new Uint8Array(Math.min(maxBytes, Math.max(end, bytes.length * 2)));
        next.set(bytes);
        bytes = next;
      }
      bytes.set(value, size);
      size = end;
    }
  } finally {
    reader.releaseLock();
  }
  return bytes.subarray(0, size);
}

async function readPolicy(response: Response) {
  if (!response.ok) await readApiResponse(response, maxPolicyBytes);
  return parsePolicy(await readBoundedBytes(response, maxPolicyBytes));
}

export interface ClientOptions {
  baseUrl: string;
  trust?: VerifierTrust;
  verification?: VerificationOptions;
  historyTrust?: VerifierTrust;
  apiKey?: string;
  payment?: PaymentAdapter;
  requestFetch?: RequestFetch;
}

export function createNanoFetchClient({ baseUrl, apiKey, payment, requestFetch = fetch, trust, historyTrust = trust, verification }: ClientOptions) {
  if (apiKey !== undefined && payment) throw new Error("Select one payment method.");
  const adapter: PaymentAdapter | undefined = apiKey === undefined ? payment : { method: "api", authorize: () => apiKey };
  const endpoint = (path: string) => new URL("/api/" + path, baseUrl).href;

  async function request<T>(path: string, parse: (value: unknown) => T): Promise<T> {
    return parse(await readApiResponse(await send(requestFetch, endpoint(path))));
  }

  async function getSession(keyHash: Hash) {
    const session = await request("sessions/" + asHash(keyHash), parseSession);
    if (session.keyHash !== keyHash) throw new Error("Session key hash mismatch.");
    return session;
  }

  function selection(context: VerifierTrust | undefined) {
    if (!context) return verification;
    const selected = selectVerification(context, verification);
    if (typeof selected === "string") throw new Error(selected);
    return { sigSuite: selected.suites, proofScheme: selected.scheme };
  }

  function resolve(keyHash: Hash, context: VerifierTrust | undefined, options: VerificationOptions | undefined) {
    return context ? context.resolveSession(keyHash, getSession, options?.proofScheme) : getSession(keyHash);
  }

  async function resolvePolicy(hash: Hash, context = trust) {
    const policy = await readPolicy(await send(requestFetch, endpoint("policies/" + asHash(hash))));
    const verifier = await createPolicyVerifier(policy, context);
    if (verifier.policyHash !== hash) throw new Error("Policy hash mismatch.");
    return { policy, verifier };
  }

  function prepareObservation(input: ObserveRequest, idempotencyKey: string = crypto.randomUUID()) {
    const observedAfterMs = asPositiveInt(input.observedAfterMs, "observedAfterMs");
    const { policyHash } = input;
    if ((input.policy !== undefined) === (policyHash !== undefined)) {
      throw new Error("Provide exactly one of policy or policyHash.");
    }
    const body: ObserveRequest = policyHash === undefined
      ? { policy: parsePolicy(input.policy), observedAfterMs }
      : { policyHash: asHash(policyHash), observedAfterMs };
    const request = { idempotencyKey, url: endpoint("observe"), product: "observation", body: JSON.stringify(body) } as const;
    async function execute() {
      if (adapter && adapter.method !== "api" && !trust) throw new Error("VERIFIER_UNAVAILABLE");
      const options = selection(trust);
      const verifier = body.policyHash === undefined
        ? await createPolicyVerifier(body.policy, trust)
        : (await resolvePolicy(body.policyHash)).verifier;
      const result = parseObservation(await readApiResponse(await purchase(requestFetch, request, adapter)));
      const session = await resolve(result.keyHash, trust, options);
      if (!options) throw new Error("VERIFIER_UNAVAILABLE");
      const outcome = verifier.verifyLive(result, session, { observedAfterMs }, options);
      if (!outcome.ok) throw new Error(outcome.error);
      return result;
    }
    return { idempotencyKey, execute };
  }

  function prepareHistory(params: HistoryQuery & { policyHash: Hash }, idempotencyKey: string = crypto.randomUUID()) {
    const policyHash = asHash(params.policyHash);
    const url = endpoint("history?" + query(params, policyHash));
    const read = readPage(parseObservation, params);
    const request = { idempotencyKey, url, product: "historyPage" } as const;
    async function execute() {
      const options = selection(historyTrust);
      const page = read(await readApiResponse(await purchase(requestFetch, request, adapter)));
      if (!page.items.length) return page;
      const { verifier } = await resolvePolicy(policyHash, historyTrust);
      for (const result of page.items) {
        const session = await resolve(result.keyHash, historyTrust, options);
        if (!options) throw new Error("VERIFIER_UNAVAILABLE");
        const outcome = verifier.verifyHistory(result, session, options);
        if (!outcome.ok) throw new Error(outcome.error);
      }
      return page;
    }
    return { idempotencyKey, execute };
  }

  return {
    getAccess: () => request("access", parseAccess),
    async getFeedSeries(hash: Hash, { from, to, bucket }: FeedSeriesQuery) {
      const search = query({ from, to });
      search.set("bucket", String(asPositiveInt(bucket, "bucket")));
      if (to - from > 30 * 86_400_000 || (to - from) / bucket > 180) throw new Error("Invalid series range.");
      return request(`feeds/${asHash(hash)}/series?${search}`, value => parseSeries(value, { from, to, bucket }));
    },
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
    getFeedLatest: (hash: Hash) => request(`feeds/${asHash(hash)}/latest`, parsePublicValue),
    getFeedHistory: (hash: Hash, range: HistoryQuery) =>
      request(`feeds/${asHash(hash)}/history?${query(range)}`, readPage(parsePublicValue, range)),
    getPolicy: async (hash: Hash) => (await resolvePolicy(hash)).policy,
    getSession,
    prepareObservation,
    prepareHistory,
    async observe(input: ObserveRequest) {
      return prepareObservation(input).execute();
    },
    async getHistory(params: HistoryQuery & { policyHash: Hash }) {
      return prepareHistory(params).execute();
    },
  };
}
