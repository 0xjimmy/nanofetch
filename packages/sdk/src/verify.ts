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
  if (typeof payload !== "string" || !/^0x0{32}[0-9a-f]{32}0{48}[0-9a-f]{16}$/.test(payload)) {
    throw new Error("Expected a canonical (uint128,uint64) payload.");
  }
  const price = BigInt(payload.slice(0, 66));
  const tradeTimeMs = Number(BigInt("0x" + payload.slice(66)));
  if (!Number.isSafeInteger(tradeTimeMs) || tradeTimeMs < 1) throw new Error("Invalid trade time.");
  const digits = price.toString().padStart(9, "0");
  return { price, priceUsd: "$" + digits.slice(0, -8) + "." + digits.slice(-8), tradeTimeMs };
}

function verify(
  result: ObservationResult, session: SessionRecord, policyHash: string, limits?: LiveLimits,
): VerificationOutcome {
  const mock = session.mock === true && session.keyHash === mockKeyHash &&
    session.deploymentId === mockDeploymentId && session.publicKey === mockPublicKey;
  const fail = (error: string): VerificationOutcome => ({ ok: false, mock, error });
  if (!mock) return fail(session.registrationProof ? "REGISTRATION_VERIFIER_UNAVAILABLE" : "MISSING_REGISTRATION_PROOF");

  const { startedAtMs, observedAtMs } = result;
  const { issuedAtMs, expiresAtMs } = session;
  if (![startedAtMs, observedAtMs, issuedAtMs, expiresAtMs].every(t => Number.isSafeInteger(t) && t > 0) ||
      startedAtMs < issuedAtMs || observedAtMs < startedAtMs || observedAtMs >= expiresAtMs ||
      observedAtMs - startedAtMs > 10_000) return fail("INVALID_TIMES");
  if (limits) {
    const { observedAfterMs, nowMs = Date.now(), maxLiveAgeMs = 60_000, maxFutureSkewMs = 1_000 } = limits;
    if (!Number.isSafeInteger(observedAfterMs) || observedAfterMs < 1 || observedAtMs <= observedAfterMs) {
      return fail("INVALID_CUTOFF");
    }
    if (![nowMs, maxLiveAgeMs, maxFutureSkewMs].every(t => Number.isSafeInteger(t) && t >= 0) ||
        nowMs < issuedAtMs || nowMs >= expiresAtMs ||
        observedAtMs - nowMs > maxFutureSkewMs || nowMs - observedAtMs > maxLiveAgeMs) return fail("NOT_LIVE");
  }
  let values: DecodedPayload;
  try {
    values = decodePayload(result.payload);
  } catch {
    return fail("INVALID_PAYLOAD");
  }
  if (result.keyHash !== mockKeyHash || !/^0x[0-9a-f]{64}$/.test(policyHash) ||
      result.signature !== mockSignature(policyHash, result)) return fail("INVALID_MOCK_RECEIPT");
  return { ok: true, mock: true, mode: limits ? "live" : "history", values };
}

export function verifyLive(result: ObservationResult, session: SessionRecord, policyHash: string, limits: LiveLimits) {
  if (!limits) throw new Error("Live verification requires a cutoff.");
  return verify(result, session, policyHash, limits);
}

export function verifyHistory(result: ObservationResult, session: SessionRecord, policyHash: string) {
  return verify(result, session, policyHash);
}
