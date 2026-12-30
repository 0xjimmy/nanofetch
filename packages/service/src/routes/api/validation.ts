import { isHash, type Hash } from "viem";
import { parsePolicy, parseStrictJson, PolicyError, type ObserveRequest } from "@nanofetch/sdk";

export class InvalidRequest extends Error {}
export class PayloadTooLarge extends Error {}

const MAX_OBSERVE_BODY_BYTES = 66_560;

export function hash(value: unknown): Hash {
  if (typeof value !== "string" || !isHash(value) || value !== value.toLowerCase()) {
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

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export async function readJson(request: Request, limit: number) {
  const bytes = await readBoundedBytes(request, limit);
  try {
    return parseStrictJson(bytes);
  } catch {
    throw new InvalidRequest("Expected UTF-8 JSON with unique fields.");
  }
}

export async function readBoundedBytes(request: Request | Response, maxBytes: number): Promise<Uint8Array> {
  const lengthHeader = request.headers.get("Content-Length");
  if (lengthHeader && /^\d+$/.test(lengthHeader.trim()) && Number(lengthHeader.trim()) > maxBytes) {
    void request.body?.cancel().catch(() => {});
    throw new PayloadTooLarge("Request exceeds the size limit.");
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.byteLength > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new PayloadTooLarge("Request exceeds the size limit.");
      }
      bytes.set(value, total);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return bytes.subarray(0, total);
}

export async function readObservation(request: Request): Promise<ObserveRequest> {
  const bytes = await readBoundedBytes(request, MAX_OBSERVE_BODY_BYTES);
  let body: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    body = parseStrictJson(text);
    // The policy and cutoff also forbid fractions and exponents that round to integers.
    for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|-?[0-9][0-9.eE+-]*/g)) {
      if (!token.startsWith('"') && /[.eE+-]/.test(token)) throw new InvalidRequest();
    }
  } catch {
    throw new InvalidRequest("Expected valid JSON with unique fields and integer timestamps.");
  }
  if (!record(body) || Object.keys(body).length !== 2 || !Object.hasOwn(body, "observedAfterMs")) {
    throw new InvalidRequest("Supply observedAfterMs and either policyHash or policy.");
  }
  const observedAfterMs = timestamp(body.observedAfterMs);
  if (Object.hasOwn(body, "policyHash")) return { observedAfterMs, policyHash: hash(body.policyHash) };
  if (!record(body.policy)) throw new InvalidRequest("Supply a policy object.");
  try {
    return { observedAfterMs, policy: parsePolicy(body.policy) };
  } catch (error) {
    if (error instanceof PolicyError) throw new InvalidRequest(error.message);
    throw error;
  }
}

export function error(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status });
}
