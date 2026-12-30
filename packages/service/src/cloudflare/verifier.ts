import { decodeAbi, hashPolicy, type Hash, type ObservationResult, type Policy, type SessionRecord } from "@nanofetch/sdk";

export async function verifyCollectedObservation({ policy, policyHash, result, session }: {
  policy: Policy; policyHash: Hash; result: ObservationResult; session: SessionRecord;
}): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  if (await hashPolicy(policy) !== policyHash) {
    return { ok: false, code: "INVALID_POLICY", message: "The policy hash does not match." };
  }
  try {
    decodeAbi(policy.program.outputs, result.payload);
  } catch {
    return { ok: false, code: "INVALID_PAYLOAD", message: "The payload does not match the policy schema." };
  }
  const { startedAtMs, observedAtMs } = result;
  const { issuedAtMs, expiresAtMs } = session;
  if (![issuedAtMs, startedAtMs, observedAtMs, expiresAtMs].every(t => Number.isSafeInteger(t) && t > 0) ||
      startedAtMs < issuedAtMs || observedAtMs < startedAtMs || observedAtMs >= expiresAtMs ||
      observedAtMs - startedAtMs > policy.time.maxRequestDurationMs) {
    return { ok: false, code: "INVALID_TIMES", message: "The observation times are invalid." };
  }
  if (result.keyHash !== session.keyHash) {
    return { ok: false, code: "INVALID_KEY", message: "The signing key does not match the session." };
  }
  if (!session.registrationProof) {
    return { ok: false, code: "MISSING_REGISTRATION_PROOF", message: "The session has no registration proof." };
  }
  return { ok: false, code: "VERIFIER_UNAVAILABLE", message: "Cryptographic session and receipt verification is not yet enabled." };
}
