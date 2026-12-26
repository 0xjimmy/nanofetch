import { decodeAbi } from "./abi.ts";
import type { DecodedPayload, LiveLimits, ObservationResult, Policy, PublicFeedValue, SessionRecord, VerificationOutcome } from "./index.ts";

// Policy allows safe integers only. Sort object keys and preserve array order.
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
      : item,
  );
}

export async function hashPolicy(policy: Policy): Promise<string> {
  const bytes = new TextEncoder().encode("nanofetch:policy:v1" + canonicalJson(policy));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return "0x" + Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

export const mockKeyHash = "0x" + "ab".repeat(32);
export const mockDeploymentId = "0x" + "cd".repeat(32);
export const mockPublicKey = "0x" + "00".repeat(256);

// A transparent echo of the mock inputs. It provides no cryptographic authentication.
export function mockSignature(policyHash: string, result: PublicFeedValue & { startedAtMs: number }) {
  const time = (ms: number) => ms.toString(16).padStart(16, "0");
  return policyHash + time(result.startedAtMs) + time(result.observedAtMs) + result.payload.slice(2) + "00".repeat(16);
}

export function decodePayload(payload: string): DecodedPayload {
  const { price, tradeTimeMs: time } = decodeAbi([
    { name: "price", solType: "uint128" }, { name: "tradeTimeMs", solType: "uint64" },
  ], payload);
  if (typeof price !== "bigint" || typeof time !== "bigint") throw new Error("Invalid price payload.");
  const tradeTimeMs = Number(time);
  if (!Number.isSafeInteger(tradeTimeMs) || tradeTimeMs < 1) throw new Error("Invalid trade time.");
  const digits = price.toString().padStart(9, "0");
  return { price, priceUsd: "$" + digits.slice(0, -8) + "." + digits.slice(-8), tradeTimeMs };
}

function verify<T>(
  result: ObservationResult, session: SessionRecord, policyHash: string, decode: (payload: string) => T,
  maxRequestDurationMs: number, limits?: LiveLimits,
): VerificationOutcome<T> {
  const mock = session.mock === true && session.keyHash === mockKeyHash &&
    session.deploymentId === mockDeploymentId && session.publicKey === mockPublicKey;
  const fail = (error: string): VerificationOutcome<T> => ({ ok: false, mock, error });
  if (!mock) return fail(session.registrationProof ? "REGISTRATION_VERIFIER_UNAVAILABLE" : "MISSING_REGISTRATION_PROOF");

  const { startedAtMs, observedAtMs } = result;
  const { issuedAtMs, expiresAtMs } = session;
  if (![startedAtMs, observedAtMs, issuedAtMs, expiresAtMs].every(t => Number.isSafeInteger(t) && t > 0) ||
      startedAtMs < issuedAtMs || observedAtMs < startedAtMs || observedAtMs >= expiresAtMs ||
      observedAtMs - startedAtMs > maxRequestDurationMs) return fail("INVALID_TIMES");
  if (limits) {
    const { observedAfterMs, nowMs = Date.now(), maxLiveAgeMs = 60_000, maxFutureSkewMs = 1_000 } = limits;
    if (!Number.isSafeInteger(observedAfterMs) || observedAfterMs < 1 || observedAtMs <= observedAfterMs) {
      return fail("INVALID_CUTOFF");
    }
    if (![nowMs, maxLiveAgeMs, maxFutureSkewMs].every(t => Number.isSafeInteger(t) && t >= 0) ||
        nowMs < issuedAtMs || nowMs >= expiresAtMs ||
        observedAtMs - nowMs > maxFutureSkewMs || nowMs - observedAtMs > maxLiveAgeMs) return fail("NOT_LIVE");
  }
  let values: T;
  try {
    values = decode(result.payload);
  } catch {
    return fail("INVALID_PAYLOAD");
  }
  if (result.keyHash !== mockKeyHash || !/^0x[0-9a-f]{64}$/.test(policyHash) ||
      result.signature !== mockSignature(policyHash, result)) return fail("INVALID_MOCK_RECEIPT");
  return { ok: true, mock: true, mode: limits ? "live" : "history", values };
}

// Bind the schema and duration to the same policy snapshot used for the receipt hash.
export async function createPolicyVerifier(expected: Policy) {
  const policy = structuredClone(expected);
  const policyHash = await hashPolicy(policy);
  const decode = (payload: string) => decodeAbi(policy.program.outputs, payload);
  return {
    policyHash,
    verifyLive(result: ObservationResult, session: SessionRecord, limits: LiveLimits) {
      if (!limits) throw new Error("Live verification requires a cutoff.");
      return verify(result, session, policyHash, decode, policy.time.maxRequestDurationMs, limits);
    },
    verifyHistory(result: ObservationResult, session: SessionRecord) {
      return verify(result, session, policyHash, decode, policy.time.maxRequestDurationMs);
    },
  };
}

// Keep the original price example available to hash-only callers.
export function verifyLive(result: ObservationResult, session: SessionRecord, policyHash: string, limits: LiveLimits) {
  if (!limits) throw new Error("Live verification requires a cutoff.");
  return verify(result, session, policyHash, decodePayload, 10_000, limits);
}

export function verifyHistory(result: ObservationResult, session: SessionRecord, policyHash: string) {
  return verify(result, session, policyHash, decodePayload, 10_000);
}
