import { isHash, keccak256, sha256, stringToHex } from "viem";
import { verifySignature } from "./crypto.ts";
import { allowed, assertTrust, digest, sessionId, u64, type VerifierTrust } from "./sessions.ts";
import { abiSignature, createAbiDecoder } from "./abi.ts";
import { preparePolicy, serializeRequest } from "./policy.ts";
import type { DecodedPayload, Hash, Hex, LiveLimits, ObservationResult, Policy, SessionRecord, VerificationOutcome } from "./index.ts";

export { canonicalJson, hashPolicy } from "./policy.ts";

const priceFields = [
  { name: "price", type: "uint128" }, { name: "tradeTimeMs", type: "uint64" },
] as const;
const decodePrice = createAbiDecoder(priceFields);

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
  maxRequestDurationMs: number, limits: LiveLimits | undefined, trust: VerifierTrust | undefined, feedId: Hash | undefined,
): VerificationOutcome<T> {
  const fail = (error: string): VerificationOutcome<T> => ({ ok: false, error });
  result = { ...result };
  session = { ...session };
  if (result.keyHash !== session.keyHash) return fail("INVALID_KEY");
  const { startedAtMs, observedAtMs } = result;
  const { issuedAtMs, expiresAtMs } = session;
  if (![startedAtMs, observedAtMs, issuedAtMs, expiresAtMs].every(t => Number.isSafeInteger(t) && t > 0) ||
      startedAtMs < issuedAtMs || observedAtMs < startedAtMs || observedAtMs >= expiresAtMs ||
      observedAtMs - startedAtMs > maxRequestDurationMs) return fail("INVALID_TIMES");
  let liveTime;
  if (limits) {
    const { observedAfterMs, nowMs = Date.now(), maxLiveAgeMs = 60_000, maxFutureSkewMs = 1_000 } = limits;
    liveTime = nowMs;
    if (!Number.isSafeInteger(observedAfterMs) || observedAfterMs < 1 || observedAtMs <= observedAfterMs) {
      return fail("INVALID_CUTOFF");
    }
    if (![nowMs, maxLiveAgeMs, maxFutureSkewMs].every(t => Number.isSafeInteger(t) && t >= 0) ||
        nowMs < issuedAtMs || nowMs >= expiresAtMs ||
        observedAtMs - nowMs > maxFutureSkewMs || nowMs - observedAtMs > maxLiveAgeMs) return fail("NOT_LIVE");
  }
  let values;
  try {
    values = decode(result.payload);
  } catch {
    return fail("INVALID_PAYLOAD");
  }
  if (!trust || !feedId) return fail(session.registrationProof ? "VERIFIER_UNAVAILABLE" : "MISSING_REGISTRATION_PROOF");
  assertTrust(trust);
  const { manifest } = trust;
  if (![issuedAtMs, startedAtMs, observedAtMs].every(t => allowed(manifest, session.keyHash, t))) return fail("UNTRUSTED");
  if (liveTime === undefined) {
    const history = manifest.activation.historicalIntervals;
    if (!history?.some(i => i.fromMs <= issuedAtMs && observedAtMs < i.toMs)) return fail("UNKNOWN_TRUST_HISTORY");
  } else if (!allowed(manifest, session.keyHash, liveTime)) return fail("UNTRUSTED");
  if (!trust.verifyRegistration(session)) {
    return fail(session.registrationProof ? "INVALID_REGISTRATION_PROOF" : "MISSING_REGISTRATION_PROOF");
  }
  if (keccak256(session.publicKey) !== result.keyHash) return fail("INVALID_KEY");
  const message = digest("receipt", sessionId(session), feedId, u64(startedAtMs), u64(observedAtMs), keccak256(result.payload));
  if (!verifySignature(session.publicKey, message, result.signature)) return fail("INVALID_SIGNATURE");
  return { ok: true, mode: limits ? "live" : "history", values };
}

function feed(trust: VerifierTrust, signature: string, policyHash: Hash, requestHash: Hash) {
  if (!isHash(policyHash) || !isHash(requestHash)) throw new Error("Invalid policy or request hash.");
  const spec = digest("spec", keccak256(stringToHex(signature)), policyHash, requestHash);
  return digest("feed", trust.manifest.collector.deploymentId, spec);
}

// Snapshot all three inputs to the feed ID before returning control to the caller.
export async function createPolicyVerifier(expected: Policy, trust?: VerifierTrust) {
  const { policy, canonical } = preparePolicy(expected);
  const { maxRequestDurationMs } = policy.time;
  const decode = createAbiDecoder(policy.program.outputs);
  const policyHash = sha256(stringToHex("nanofetch:policy:v1" + canonical));
  const feedId = trust && feed(trust, abiSignature(policy.program.outputs), policyHash, sha256(serializeRequest(policy.transport)));
  return {
    policyHash, feedId,
    verifyLive(result: ObservationResult, session: SessionRecord, limits: LiveLimits) {
      if (!limits) throw new Error("Live verification requires a cutoff.");
      return verify(result, session, decode, maxRequestDurationMs, limits, trust, feedId);
    },
    verifyHistory(result: ObservationResult, session: SessionRecord) {
      return verify(result, session, decode, maxRequestDurationMs, undefined, trust, feedId);
    },
  };
}

// The price example fixes the schema and duration. The request hash is an independent input to specId.
export interface PriceVerification { trust: VerifierTrust; requestHash: Hash }

export function verifyLive(result: ObservationResult, session: SessionRecord, policyHash: Hash, limits: LiveLimits, pins?: PriceVerification) {
  if (!limits) throw new Error("Live verification requires a cutoff.");
  return verify(result, session, decodePayload, 10_000, limits, pins?.trust,
    pins && feed(pins.trust, abiSignature(priceFields), policyHash, pins.requestHash));
}

export function verifyHistory(result: ObservationResult, session: SessionRecord, policyHash: Hash, pins?: PriceVerification) {
  return verify(result, session, decodePayload, 10_000, undefined, pins?.trust,
    pins && feed(pins.trust, abiSignature(priceFields), policyHash, pins.requestHash));
}
