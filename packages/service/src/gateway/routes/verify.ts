import type { Hono } from "hono";

import { checkObservationTime, decodeCanonicalPayload, verifyNitroAttestationDoc } from "../../protocol/index.ts";
import { BUNDLED_MEASUREMENTS } from "../../protocol/catalog.generated.ts";
import type { VerifyCheck, VerifyResponse } from "../../types.ts";
import { isHash, isObject, readJsonBody } from "../app.ts";
import type { GatewayDependencies } from "../app.ts";
import { resolvePolicy } from "./observe.ts";

export function registerVerifyRoute(app: Hono, deps?: GatewayDependencies): void {
  app.post("/v1/verify", async (c) => {
    const checks: VerifyCheck[] = [];
    try {
      const { value } = await readJsonBody(c.req.raw, { integerTokensOnly: true });
      if (!isObject(value) || typeof value["canonicalPayload"] !== "string" || !value["canonicalPayload"]) {
        throw new Error("Provide a base64 canonical payload.");
      }
      if (value["attestationDoc"] !== undefined && (typeof value["attestationDoc"] !== "string" || !value["attestationDoc"])) {
        throw new Error("attestationDoc must be a non-empty base64 string.");
      }
      for (const key of ["expectedPolicyHash", "expectedCaHash", "expectedChallenge"] as const) {
        if (value[key] !== undefined && !isHash(value[key])) {
          throw new Error(`${key} must contain 64 lowercase hexadecimal characters.`);
        }
      }
      const { policy, policyHash, requestHash } = await resolvePolicy(value);
      const decoded = await decodeCanonicalPayload(value["canonicalPayload"], policy.output);
      checks.push({ name: "payload_decoded", ok: true, detail: "The payload decodes with the policy output schema." });
      const verify = (name: string, actual: string, expected: unknown) => {
        const ok = actual === expected;
        checks.push({ name, ok, detail: ok ? actual : `Expected ${expected}, got ${actual}.` });
      };
      verify("feed_id", decoded.header.feedId, policy.feedId);
      verify("policy_hash", decoded.header.policyHash, policyHash);
      verify("request_hash", decoded.header.requestHash, requestHash);
      if (value["expectedPolicyHash"] !== undefined) {
        verify("expected_policy_hash", decoded.header.policyHash, value["expectedPolicyHash"]);
      }
      if (value["expectedCaHash"] !== undefined) {
        verify("ca_bundle_hash", decoded.header.caBundleHash, value["expectedCaHash"]);
      }
      const trustedCaHashes = deps?.nitroTrust?.trustedCaHashes;
      if (trustedCaHashes && trustedCaHashes.length > 0) {
        const ok = trustedCaHashes.includes(decoded.header.caBundleHash);
        checks.push({
          name: "trusted_ca_bundle",
          ok,
          detail: ok ? decoded.header.caBundleHash : `Untrusted HTTPS CA digest ${decoded.header.caBundleHash}.`,
        });
      }
      if (value["expectedChallenge"] !== undefined) {
        verify("challenge", decoded.header.challenge, value["expectedChallenge"]);
      }
      if (typeof value["attestationDoc"] === "string") {
        const expectedPcrs = deps?.nitroTrust?.expectedPcrs ?? [
          BUNDLED_MEASUREMENTS.Measurements.PCR0,
          BUNDLED_MEASUREMENTS.Measurements.PCR1,
          BUNDLED_MEASUREMENTS.Measurements.PCR2,
        ];
        try {
          const att = await verifyNitroAttestationDoc(value["attestationDoc"], {
            ...(deps?.nitroTrust?.rootPem === undefined ? {} : { trustedRootPem: deps.nitroTrust.rootPem }),
            expectedPcrs,
            expectedUserDataHex: decoded.observationDigest,
          });
          checks.push({
            name: "nitro_attestation",
            ok: true,
            detail: `COSE_Sign1 ES384 + P-384 chain + PCRs verified (observedAtMs=${att.timestampMs}).`,
          });
          try {
            checkObservationTime(policy, decoded.header, att.timestampMs);
            checks.push({ name: "observation_time", ok: true, detail: `Observed in ${att.timestampMs - decoded.header.startedAtMs} ms.` });
          } catch (error) {
            checks.push({
              name: "observation_time",
              ok: false,
              detail: error instanceof Error ? error.message : "Invalid observation interval.",
            });
          }
        } catch (error) {
          checks.push({
            name: "nitro_attestation",
            ok: false,
            detail: error instanceof Error ? error.message : "Nitro attestation verification failed.",
          });
        }
      }
      const response: VerifyResponse = { ok: checks.every((check) => check.ok), checks, decoded };
      return c.json(response);
    } catch (error) {
      const response: VerifyResponse = {
        ok: false, checks, error: error instanceof Error ? error.message : "The payload is invalid.",
      };
      return c.json(response, 400);
    }
  });
}
