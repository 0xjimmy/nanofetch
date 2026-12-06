import type { FeedPolicy } from "../types.ts";
import { parseProof, publicFields, type ProofEnvelope } from "../protocol/statement.ts";
export { PROFILE_ID, ZK_EVIDENCE } from "../protocol/statement.ts";
export type { ProofEnvelope } from "../protocol/statement.ts";
export const ZK_MAX_AGE_MS = 360_000;
export const ZK_UPSTREAM_TIMEOUT_MS = 360_000;
type Verify = (
  request: {
    evidence: ProofEnvelope;
    policy: FeedPolicy;
    caHash: string;
    challenge: string;
    historical?: boolean;
    customCa?: boolean;
  },
  signal?: AbortSignal,
) => Promise<void>;
export type VerifierHealth = { ok: boolean; error?: string };
type HealthCheck = (signal?: AbortSignal) => Promise<VerifierHealth>;
export class ProofRejected extends Error {}
export class VerifierUnavailable extends Error {}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export class Proofs {
  readonly parse = parseProof;
  readonly verify: Verify;
  readonly health: HealthCheck;
  constructor(verify: Verify, health: HealthCheck = async () => ({ ok: true })) {
    this.verify = verify;
    this.health = health;
  }
}
export function httpProofs(config: { url: string; token: string; allowLoopback?: boolean }): Proofs {
  const base = new URL(config.url);
  const local = config.allowLoopback && ["127.0.0.1", "[::1]", "localhost"].includes(base.hostname);
  if (
    (base.protocol !== "https:" && !(local && base.protocol === "http:")) ||
    base.username ||
    base.password ||
    base.hash ||
    base.search ||
    !config.token.trim()
  ) {
    throw new Error(
      "Configure an authenticated HTTPS proof verifier, or a loopback verifier for local development.",
    );
  }
  const basePath = base.pathname.replace(/\/+$/, "");
  const verifyEndpoint = new URL(base);
  verifyEndpoint.pathname = basePath + "/verify";
  const healthEndpoint = new URL(base);
  healthEndpoint.pathname = basePath + "/health";

  const checkHealth: HealthCheck = async (signal) => {
    const deadline = AbortSignal.timeout(5_000);
    try {
      const response = await fetch(healthEndpoint, {
        method: "GET",
        headers: { Authorization: `Bearer ${config.token}`, Accept: "application/json" },
        signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
        redirect: "manual",
      });
      if (!response.ok) {
        await response.body?.cancel();
        return { ok: false, error: `The native proof verifier returned HTTP ${response.status}.` };
      }
      const result: unknown = await response.json();
      if (!record(result) || result["ok"] !== true) {
        return { ok: false, error: "The native proof verifier reported unhealthy status." };
      }
      return { ok: true };
    } catch {
      return { ok: false, error: "The native proof verifier is unavailable." };
    }
  };

  return new Proofs(async (request, signal) => {
    const deadline = AbortSignal.timeout(25_000);
    let response: Response;
    try {
      response = await fetch(verifyEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.token}` },
        body: JSON.stringify(request),
        signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
        redirect: "manual",
      });
    } catch (error) {
      throw new VerifierUnavailable("The native proof verifier is unavailable.", { cause: error });
    }
    if (response.status === 422) {
      await response.body?.cancel();
      throw new ProofRejected("The native verifier rejected the ZK observation.");
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new VerifierUnavailable("The native proof verifier is unavailable.");
    }
    let result: unknown;
    try {
      result = await response.json();
    } catch (error) {
      throw new VerifierUnavailable("The native proof verifier returned an invalid response.", {
        cause: error,
      });
    }
    if (
      !record(result) ||
      result["verified"] !== true ||
      result["observedAtMs"] !== publicFields(request.evidence).timestampMs
    ) {
      throw new ProofRejected("The native verifier did not authenticate the observation.");
    }
  }, checkHealth);
}
