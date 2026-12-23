import { canonicalJson } from "../sdk/policy.ts";
import { examplePolicy } from "./fixtures.ts";
import type { PolicyV1 } from "../sdk/index.ts";

export class InvalidRequest extends Error {}
export class PayloadTooLarge extends Error {}

const MAX_OBSERVE_BODY_BYTES = 66_560;

export function hash(value: unknown): string {
  if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/.test(value)) {
    throw new InvalidRequest("Expected a lower-case 32-byte hash.");
  }
  return value;
}

export function timestamp(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new InvalidRequest("Expected a positive Unix time in milliseconds.");
  }
  return value;
}

export function integer(value: string | null) {
  if (!value || !/^[1-9][0-9]*$/.test(value)) throw new InvalidRequest("Expected a positive integer.");
  return timestamp(Number(value));
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// JSON.parse checks syntax but discards duplicate keys. Inspect the original tokens as well.
function checkTokens(text: string) {
  const stack: Set<string>[] = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}[\]]|-?[0-9][0-9.eE+-]*/g)) {
    if (token === "{" || token === "[") {
      if (stack.length >= 34) throw new InvalidRequest("Request is too deep.");
      stack.push(new Set());
    } else if (token === "}" || token === "]") {
      stack.pop();
    } else if (token.endsWith(":")) {
      const key: string = JSON.parse(token.slice(0, -1));
      const keys = stack.at(-1)!;
      if (keys.has(key)) throw new InvalidRequest("Duplicate field.");
      keys.add(key);
    } else if (!token.startsWith('"') && /[.eE+-]/.test(token)) {
      throw new InvalidRequest("Expected an unsigned integer.");
    }
  }
}

// The local collector only simulates the example program on synthetic asset URLs.
function inlinePolicy(value: unknown): PolicyV1 {
  if (record(value) && record(value.transport) && typeof value.transport.url === "string") {
    const url = value.transport.url;
    const candidate = { ...examplePolicy, transport: { ...examplePolicy.transport, url } };
    if (/^https:\/\/oracle\.example\/price\?asset=[A-Za-z0-9_-]{1,64}$/.test(url) &&
        canonicalJson(value) === canonicalJson(candidate)) return candidate;
  }
  throw new InvalidRequest("Expected the mock price policy for an oracle.example asset.");
}

async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const lengthHeader = request.headers.get("Content-Length");
  if (lengthHeader && /^\d+$/.test(lengthHeader.trim()) && Number(lengthHeader.trim()) > maxBytes) {
    void request.body?.cancel().catch(() => {});
    throw new PayloadTooLarge("Request exceeds the size limit.");
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new PayloadTooLarge("Request exceeds the size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function readObservation(request: Request) {
  const bytes = await readBoundedBytes(request, MAX_OBSERVE_BODY_BYTES);
  let body: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    body = JSON.parse(text);
    checkTokens(text);
  } catch {
    throw new InvalidRequest("Expected valid JSON with unique fields and integer timestamps.");
  }
  if (!record(body) || Object.keys(body).length !== 2 || !Object.hasOwn(body, "observedAfterMs")) {
    throw new InvalidRequest("Supply observedAfterMs and either policyHash or policy.");
  }
  const observedAfterMs = timestamp(body.observedAfterMs);
  return Object.hasOwn(body, "policyHash")
    ? { observedAfterMs, policyHash: hash(body.policyHash) }
    : { observedAfterMs, policy: inlinePolicy(body.policy) };
}

// The playground must hash the same policy that the mock collector accepts.
export function parseMockPolicy(text: string) {
  const value: unknown = JSON.parse(text);
  checkTokens(text);
  return inlinePolicy(value);
}
