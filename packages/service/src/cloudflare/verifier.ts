import * as sdk from "@nanofetch/sdk";
import type { Hash, Hex, ObservationResult, Policy, SessionRecord } from "@nanofetch/sdk";
import { readGatewayConfig, readPoolConfig, type WorkerEnv } from "./config.ts";

declare module "./config.ts" {
  interface WorkerEnv {
    NANOFETCH_VERIFIER_PARTS?: string;
    [key: `NANOFETCH_VERIFIER_PART_${number}`]: string | undefined;
  }
}

type Pins = { manifestDigest: Hash; releaseAuthority: string; compactKey: Hex };
type Lifetime = {
  activation: { activeFromMs: number; retireAtMs: number; distrustFromMs?: number };
  collector: { releaseTag: Hash };
  offline: {
    revokedKeys: readonly { keyHash: Hash; effectiveCutoffMs: number }[];
    revokedReleases: readonly { releaseTag: Hash; effectiveCutoffMs: number }[];
  };
};

// The SDK validates registration at issuance. Gate paid launches and activation at the current time too.
function active({ activation, collector, offline }: Lifetime, now: number, key?: Hash) {
  return now >= activation.activeFromMs && now < activation.retireAtMs &&
    (activation.distrustFromMs === undefined || now < activation.distrustFromMs) &&
    !offline.revokedReleases.some(r => r.releaseTag === collector.releaseTag && now >= r.effectiveCutoffMs) &&
    !offline.revokedKeys.some(r => r.keyHash === key && now >= r.effectiveCutoffMs);
}

type Verification = { ok: true } | { ok: false; code: string; message: string };

// The #52 SDK lacks the registration verifier. Never fall back to its ABI-only checks.
function sdkTrust(body: unknown, pins: Pins) {
  if (!("createVerifierTrust" in sdk) || typeof sdk.createVerifierTrust !== "function") {
    throw new Error("Registration verifier unavailable");
  }
  return sdk.createVerifierTrust(body, pins);
}

const cache = new WeakMap<WorkerEnv, ReturnType<typeof sdkTrust>>();

function resolveTrust(env: WorkerEnv) {
  const cached = cache.get(env);
  if (cached) return cached;
  const count = Number(env.NANOFETCH_VERIFIER_PARTS);
  if (!Number.isInteger(count) || count < 1 || count > 24) throw new Error("Missing verifier pins");
  const parts = [];
  for (let i = 0; i < count; ++i) {
    const part = env[`NANOFETCH_VERIFIER_PART_${i}`];
    if (!part || part.length > 4096) throw new Error("Missing verifier data");
    parts.push(part);
  }
  const bytes = Uint8Array.from(atob(parts.join("")), char => char.charCodeAt(0));
  const { body, pins } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const trust = sdkTrust(body, pins);
  if (env.NANOFETCH_POOL_CONFIG !== undefined) {
    const pool = readPoolConfig(env.NANOFETCH_POOL_CONFIG);
    const { collector } = trust.manifest;
    if (pool.manifestDigest !== trust.manifestDigest || pool.deploymentId !== collector.deploymentId ||
        pool.releaseTag !== collector.releaseTag || pool.caHash !== collector.caBundleSha256 ||
        pool.ttlSeconds > collector.maxSessionTtlSeconds) throw new Error("Pool pins do not match the approved release");
  }
  cache.set(env, trust);
  return trust;
}

export async function verifyRegistration(env: WorkerEnv, session: SessionRecord): Promise<boolean> {
  try {
    const now = Date.now();
    const trust = resolveTrust(env);
    return !!session.registrationProof && session.issuedAtMs <= now && now < session.expiresAtMs &&
      active(trust.manifest, now, session.keyHash) && trust.verifyRegistration(session) === true;
  } catch {
    return false;
  }
}

export async function verifyCollectedObservation({ env, policy, policyHash, result, session }: {
  env: WorkerEnv; policy: Policy; policyHash: Hash; result: ObservationResult; session: SessionRecord;
}): Promise<Verification> {
  try {
    const trust = resolveTrust(env);
    const config = readGatewayConfig(env.NANOFETCH_GATEWAY_CONFIG);
    // Accept the additive trust argument when the registration SDK is linked.
    const create: (policy: Policy, trust: ReturnType<typeof sdkTrust>) =>
      ReturnType<typeof sdk.createPolicyVerifier> = sdk.createPolicyVerifier;
    const verifier = await create(policy, trust);
    if (verifier.policyHash !== policyHash) {
      return { ok: false, code: "INVALID_POLICY", message: "The policy hash does not match." };
    }
    const check = verifier.verifyLive(result, session, {
      observedAfterMs: 1, nowMs: Date.now(), maxLiveAgeMs: config.maxLiveAgeSeconds * 1000,
      maxFutureSkewMs: config.maxFutureSkewMs,
    });
    // Each waiter checks its own cutoff after shared collection.
    if (check.ok && check.mode === "live") return { ok: true };
    return { ok: false, code: "INVALID_RECEIPT", message: "Receipt verification failed." };
  } catch {
    return { ok: false, code: "VERIFIER_UNAVAILABLE", message: "The pinned verifier is unavailable." };
  }
}

export function verifierReady(env: WorkerEnv, manifestDigest: Hash): boolean {
  try {
    const trust = resolveTrust(env);
    return trust.manifestDigest === manifestDigest && active(trust.manifest, Date.now());
  } catch {
    return false;
  }
}
