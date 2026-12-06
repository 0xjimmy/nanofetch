import { VARIANT_CONFIG } from "../../config/variant.generated.ts";
import type { Hono } from "hono";

import { VerifierUnavailable } from "../../prover/zk.ts";
import type { VerifyCheck, VerifyResponse } from "../../types.ts";
import { isHash, isObject, readJsonBody } from "../app.ts";
import type { GatewayDependencies } from "../app.ts";
import { decodeEvidence, resolvePolicy, verifyObservationEvidence } from "./observe.ts";

export function registerVerifyRoute(app: Hono, deps: GatewayDependencies): void {
  app.post("/v1/verify", async (c) => {
    const checks: VerifyCheck[] = [];
    try {
      const { value } = await readJsonBody(c.req.raw, { integerTokensOnly: true }, 4 << 20);
      if (!isObject(value)) throw new Error("Provide a ZK evidence bundle.");
      const evidence = deps.proofs.parse(value["evidence"]);
      const expectedChallenge = value["expectedChallenge"];
      if (!isHash(expectedChallenge) || expectedChallenge === "0".repeat(64)) {
        throw new Error("Provide the caller's nonzero challenge.");
      }
      for (const key of ["expectedPolicyHash", "expectedCaHash"] as const) {
        if (value[key] !== undefined && !isHash(value[key])) {
          throw new Error(key + " must contain 64 lowercase hexadecimal characters.");
        }
      }
      const { policy, policyHash, requestHash } = await resolvePolicy(value, deps, true);
      const ca = value["expectedCaHash"] ?? deps.nitroTrust?.trustedCaHashes?.[0] ?? VARIANT_CONFIG.trustedCaHashes[0];
      if (!isHash(ca)) throw new Error("Missing trusted HTTPS CA.");
      const decoded = await decodeEvidence(evidence, policy, ca);
      const { header } = decoded;
      if (header.feedId !== policy.feedId || header.policyHash !== policyHash || header.requestHash !== requestHash
        || header.challenge !== expectedChallenge
        || (value["expectedPolicyHash"] !== undefined && value["expectedPolicyHash"] !== header.policyHash)
        || (value["expectedCaHash"] !== undefined && value["expectedCaHash"] !== header.caBundleHash)) {
        throw new Error("The evidence does not match the caller's request.");
      }
      checks.push({ name: "request_commitments", ok: true, detail: "The feed, policy, request, CA, and challenge match." });
      await verifyObservationEvidence(evidence, policy, decoded, deps, true, c.req.raw.signal);
      checks.push({
        name: "nitro_proof", ok: true,
        detail: "The native verifier checked the observation proof.",
      });
      return c.json<VerifyResponse>({ ok: true, checks, decoded });
    } catch (error) {
      if (error instanceof VerifierUnavailable) {
        return c.json<VerifyResponse>({
          ok: false, checks, error: error.message,
        }, 503);
      }
      return c.json<VerifyResponse>({
        ok: false, checks, error: error instanceof Error ? error.message : "The evidence is invalid.",
      }, 400);
    }
  });
}
