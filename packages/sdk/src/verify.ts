import { createAbiDecoder } from "./abi.ts";
import { hashPolicy } from "./policy.ts";
import type { DecodedPayload, Hash, Hex, LiveLimits, ObservationResult, Policy, SessionRecord, VerificationOutcome } from "./index.ts";

export { canonicalJson, hashPolicy } from "./policy.ts";

const decodePrice = createAbiDecoder([
  { name: "price", type: "uint128" }, { name: "tradeTimeMs", type: "uint64" },
]);

export function decodePayload(payload: Hex): DecodedPayload {
  const { price, tradeTimeMs: time } = decodePrice(payload);
  if (typeof price !== "bigint" || typeof time !== "bigint") throw new Error("Invalid price payload.");
  const tradeTimeMs = Number(time);
  if (!Number.isSafeInteger(tradeTimeMs) || tradeTimeMs < 1) throw new Error("Invalid trade time.");
  const digits = price.toString().padStart(9, "0");
  return { price, priceUsd: "$" + digits.slice(0, -8) + "." + digits.slice(-8), tradeTimeMs };
}

function verify<T>(
  result: ObservationResult, session: SessionRecord, decode: (payload: Hex) => T,
  maxRequestDurationMs: number, limits?: LiveLimits,
): VerificationOutcome<T> {
  const fail = (error: string): VerificationOutcome<T> => ({ ok: false, error });
  if (result.keyHash !== session.keyHash) return fail("INVALID_KEY");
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
  try {
    decode(result.payload);
  } catch {
    return fail("INVALID_PAYLOAD");
  }
  if (!session.registrationProof) return fail("MISSING_REGISTRATION_PROOF");
  // Both Groth16 registration and BLS12-381 receipt verification are pending.
  return fail("VERIFIER_UNAVAILABLE");
}

// Bind the schema and duration to the same policy snapshot used for the receipt hash.
export async function createPolicyVerifier(expected: Policy) {
  const { maxRequestDurationMs } = expected.time;
  if (!Number.isSafeInteger(maxRequestDurationMs) || maxRequestDurationMs < 1 || maxRequestDurationMs > 30_000) {
    throw new Error("Invalid maxRequestDurationMs.");
  }
  const decode = createAbiDecoder(expected.program.outputs);
  const policyHash = await hashPolicy(expected);
  return {
    policyHash,
    verifyLive(result: ObservationResult, session: SessionRecord, limits: LiveLimits) {
      if (!limits) throw new Error("Live verification requires a cutoff.");
      return verify(result, session, decode, maxRequestDurationMs, limits);
    },
    verifyHistory(result: ObservationResult, session: SessionRecord) {
      return verify(result, session, decode, maxRequestDurationMs);
    },
  };
}

// Keep the original price example available to hash-only callers.
export function verifyLive(result: ObservationResult, session: SessionRecord, _policyHash: Hash, limits: LiveLimits) {
  if (!limits) throw new Error("Live verification requires a cutoff.");
  return verify(result, session, decodePayload, 10_000, limits);
}

export function verifyHistory(result: ObservationResult, session: SessionRecord, _policyHash: Hash) {
  return verify(result, session, decodePayload, 10_000);
}
