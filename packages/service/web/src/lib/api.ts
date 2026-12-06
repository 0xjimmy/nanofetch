import type {
  CacheEntryMeta,
  JobRecord,
  ObservationDetail,
  ObservationSummary,
  ObserveFailure,
  ObserveGatewayRequest,
  ObserveGatewayResponse,
  PolicyCatalogEntry,
  ServiceHealthResponse,
  VerifyRequest,
  VerifyResponse,
} from "../../../src/types.ts";

const headersToRead = [
  "WWW-Authenticate",
  "Payment-Receipt",
  "PAYMENT-REQUIRED",
  "PAYMENT-RESPONSE",
  "X-NanoFetch-Job-Id",
  "X-RateLimit-Remaining",
  "X-RateLimit-Limit",
  "Location",
  "Retry-After",
];

export interface RawObserveResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export type GatewayFailure = ObserveFailure & { charged: boolean | null };
type PublicCacheEntry = Pick<CacheEntryMeta, "cacheKey" | "profileId" | "validUntilMs">;
type Query = Record<string, string | number | undefined>;
type Reader<T> = (value: unknown) => value is T;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasStrings(value: Record<string, unknown>, keys: string[]) {
  return keys.every((key) => typeof value[key] === "string");
}

function isJob(value: unknown): value is JobRecord {
  return isRecord(value) && typeof value.jobId === "string"
    && ["running", "completed", "failed"].some((status) => status === value.status)
    && Array.isArray(value.steps);
}

function isPolicy(value: unknown): value is PolicyCatalogEntry {
  return isRecord(value) && hasStrings(value, ["name", "venue", "market", "pair", "priceType", "policyHash"])
    && (value.timeMode === "fetch" || value.timeMode === "event")
    && isRecord(value.policy) && Array.isArray(value.output);
}

function isHealth(value: unknown): value is ServiceHealthResponse {
  return isRecord(value) && value.service === "nanofetch-service" && typeof value.ok === "boolean"
    && isRecord(value.storage) && isRecord(value.prover) && isRecord(value.cacheAdapter)
    && (value.verifier === undefined || isRecord(value.verifier))
    && Array.isArray(value.prover.supportedEvidenceKinds) && isRecord(value.measurements)
    && isRecord(value.pricing);
}

function isSummary(value: unknown): value is ObservationSummary {
  return isRecord(value)
    && hasStrings(value, ["observationId", "evidenceKind", "feedId", "policyHash", "requestHash", "caBundleHash"])
    && typeof value.observedAtMs === "number" && isRecord(value.decoded);
}

function isDetail(value: unknown): value is ObservationDetail {
  return isSummary(value) && "evidence" in value && isRecord(value.evidence);
}

function isVerify(value: unknown): value is VerifyResponse {
  return isRecord(value) && typeof value.ok === "boolean" && Array.isArray(value.checks);
}

function isCacheEntry(value: unknown): value is PublicCacheEntry {
  return isRecord(value) && hasStrings(value, ["profileId", "cacheKey"]) && typeof value.validUntilMs === "number";
}

export function isObservation(value: unknown): value is ObserveGatewayResponse {
  return isRecord(value) && hasStrings(value, ["jobId", "observationId", "evidenceKind"])
    && isRecord(value.header) && typeof value.header.startedAtMs === "number"
    && isRecord(value.evidence) && isRecord(value.commitments)
    && isRecord(value.decoded) && isRecord(value.formatted) && Array.isArray(value.steps);
}

export function createJobId(): string {
  // Unlike randomUUID, getRandomValues also works over HTTP on a LAN.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const view = new DataView(bytes.buffer);
  view.setUint8(6, (view.getUint8(6) & 0x0f) | 0x40);
  view.setUint8(8, (view.getUint8(8) & 0x3f) | 0x80);
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `job_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createChallenge(): string {
  const bytes = new Uint8Array(32);
  do {
    crypto.getRandomValues(bytes);
  } while (bytes.every((byte) => byte === 0));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function gatewayUrl(baseUrl: string, path: string) {
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (!base) return path;
  const url = new URL(base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Enter an HTTP or HTTPS gateway URL without credentials, a query, or a fragment.");
  }
  return base + path;
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "The request failed.";
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function getFailure(status: number, body: unknown): GatewayFailure {
  const root = isRecord(body) ? body : {};
  const error = isRecord(root.error) ? root.error : root;
  const charged = error.charged ?? root.charged;
  // A lost response does not tell the caller whether a payment settled.
  const rejectedBeforeSettlement = [400, 401, 402, 403, 404, 422, 429, 501].includes(status);
  return {
    stage: typeof error.stage === "string" ? error.stage : "gateway",
    code: typeof error.code === "string" ? error.code : `http_${status}`,
    message: typeof error.message === "string" ? error.message
      : typeof root.error === "string" ? root.error
      : typeof root.detail === "string" ? root.detail
      : typeof root.title === "string" ? root.title : `The gateway returned HTTP ${status}.`,
    charged: typeof charged === "boolean" ? charged : rejectedBeforeSettlement ? false : null,
  };
}

export class GatewayError extends Error {
  constructor(readonly status: number, readonly failure: GatewayFailure) {
    super(`HTTP ${status} · ${failure.message}`);
  }
}

async function request(baseUrl: string, path: string, init?: RequestInit) {
  const response = await fetch(gatewayUrl(baseUrl, path), { cache: "no-store", ...init });
  const body = await readBody(response);
  if (!response.ok) throw new GatewayError(response.status, getFailure(response.status, body));
  return body;
}

function read<T>(body: unknown, validate: Reader<T>, resource: string): T {
  if (!validate(body)) throw new Error(`The gateway returned an invalid ${resource} response.`);
  return body;
}

function list<T>(body: unknown, keys: string[], validate: Reader<T>, resource: string): T[] {
  const values: unknown = Array.isArray(body) ? body
    : isRecord(body) ? keys.map((key) => body[key]).find(Array.isArray) : undefined;
  return read(values, (value): value is T[] => Array.isArray(value) && value.every(validate), resource);
}

export async function getHealth(baseUrl: string, signal?: AbortSignal) {
  return read(await request(baseUrl, "/v1/health", { signal }), isHealth, "health");
}

export async function getPolicies(baseUrl: string) {
  return list(await request(baseUrl, "/v1/policies"), ["policies", "feeds"], isPolicy, "policy catalog");
}

export async function getCache(baseUrl: string) {
  return list(await request(baseUrl, "/v1/cache"), ["entries", "cache"], isCacheEntry, "cache");
}

export async function getArchive(baseUrl: string, query: Query = {}, signal?: AbortSignal) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const path = search.size ? `/v1/archive?${search}` : "/v1/archive";
  return list(await request(baseUrl, path, { signal }), ["observations", "items"], isSummary, "archive");
}

export async function getArchiveDetail(baseUrl: string, id: string, signal?: AbortSignal) {
  const body = await request(baseUrl, `/v1/archive/${encodeURIComponent(id)}`, { signal });
  return read(isRecord(body) && "observation" in body ? body.observation : body, isDetail, "observation detail");
}

export async function getJob(baseUrl: string, jobId: string, signal?: AbortSignal) {
  const body = await request(baseUrl, `/v1/jobs/${encodeURIComponent(jobId)}`, { signal });
  return read(isRecord(body) && "job" in body ? body.job : body, isJob, "job");
}

export async function postVerify(baseUrl: string, body: VerifyRequest) {
  const response = await fetch(gatewayUrl(baseUrl, "/v1/verify"), observeInit(body));
  const result = await readBody(response);
  // Keep the check rows when the gateway uses a non-2xx status for a failed check.
  if (isVerify(result)) return result;
  if (!response.ok) throw new GatewayError(response.status, getFailure(response.status, result));
  return read(result, isVerify, "verification");
}

export async function getOpenApi(baseUrl: string) {
  const body = await request(baseUrl, "/openapi.json");
  if (!isRecord(body)) throw new Error("The gateway returned an invalid OpenAPI document.");
  return body;
}

export async function getLlmsTxt(baseUrl: string) {
  const response = await fetch(gatewayUrl(baseUrl, "/llms.txt"), { cache: "no-store" });
  if (!response.ok) throw new GatewayError(response.status, getFailure(response.status, await readBody(response)));
  return response.text();
}

export function observeInit(body: ObserveGatewayRequest | VerifyRequest, headers?: HeadersInit): RequestInit {
  const requestHeaders = new Headers(headers);
  requestHeaders.set("Content-Type", "application/json");
  return { method: "POST", headers: requestHeaders, body: JSON.stringify(body), redirect: "error" };
}

export async function readObserveResponse(response: Response): Promise<RawObserveResponse> {
  const headers: Record<string, string> = {};
  for (const name of headersToRead) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return { status: response.status, headers, body: await readBody(response) };
}

export function observeUrl(baseUrl: string, jobId?: string) {
  return gatewayUrl(baseUrl, jobId ? `/v1/observe?jobId=${encodeURIComponent(jobId)}` : "/v1/observe");
}

export async function postObserveRaw(baseUrl: string, body: ObserveGatewayRequest, headers?: HeadersInit, jobId?: string) {
  const response = await fetch(observeUrl(baseUrl, jobId), observeInit(body, headers));
  return readObserveResponse(response);
}

export function decodeBase64Json(value: string): unknown {
  const base64 = value.trim().replace(/-/g, "+").replace(/_/g, "/");
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

export function parsePaymentAuthenticate(value: string) {
  const payment = /(?:^|,)\s*Payment\s+/gi;
  const authParam = /\s*([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))\s*(?:,|$)/y;
  const challenges: Record<string, unknown>[] = [];
  for (let start = payment.exec(value); start; start = payment.exec(value)) {
    let offset = payment.lastIndex;
    const params: Array<[string, unknown]> = [];
    while (offset < value.length) {
      authParam.lastIndex = offset;
      const match = authParam.exec(value);
      const name = match?.[1];
      if (!match || !name) break;
      const raw = match[2]?.replace(/\\(.)/g, "$1") ?? match[3] ?? "";
      let term: unknown = raw;
      if (name === "request" || name === "opaque") {
        try { term = decodeBase64Json(raw); } catch { /* Keep the raw value. */ }
      }
      params.push([name, term]);
      offset = authParam.lastIndex;
    }
    if (params.length) challenges.push(Object.fromEntries(params));
    // The last parameter consumes its comma. Keep it available to match the next scheme.
    payment.lastIndex = Math.max(payment.lastIndex, offset - 1);
  }
  if (!challenges.length) throw new Error("No MPP payment challenge found.");
  return challenges;
}

export function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? "";
}
