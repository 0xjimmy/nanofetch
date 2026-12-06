import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { BUNDLED_MEASUREMENTS } from "../src/protocol/catalog.generated.ts";
import {
  AWS_NITRO_ROOT_PEM,
  BB_EVIDENCE_KIND,
  BB_PROFILE_ID,
  buildExpectedBbStatement,
  bytesToHex,
  certStateHash,
  decodeCanonicalPayload,
  encodeObservationPayload,
  findFeedByName,
  leafBindingHash,
  PATH_LEN_UNLIMITED,
  resultHash,
  unifiedPolicyHash,
  verifyNitroProofAttestation,
} from "../src/protocol/index.ts";
import type { ProverObserveEnvelope } from "../src/types.ts";
import { PINNED_CHAIN_VK, PINNED_OBSERVATION_VK } from "../web/src/lib/verification/trust.generated.ts";
import { verifyObservationLocally, verifyProofWithBarretenberg } from "../web/src/lib/verification/verify-core.ts";

const rawFixture = JSON.parse(
  readFileSync(new URL("../../tee/verify/testdata/nitro-v2.json", import.meta.url), "utf8"),
) as { evidenceKind: "raw-nitro-v2"; canonicalPayload: string; attestationDoc: string };

async function buildRealStatementEnvelope(): Promise<{
  policy: NonNullable<Awaited<ReturnType<typeof findFeedByName>>>["policy"];
  evidence: ProverObserveEnvelope;
  challenge: string;
  policyHash: string;
  caHash: string;
}> {
  const entry = await findFeedByName("hyperliquid-perp-btc-mark");
  if (!entry) throw new Error("Missing catalog feed.");
  const decoded = await decodeCanonicalPayload(rawFixture.canonicalPayload, entry.policy.output);
  const expectedPcrs: readonly [string, string, string] = [
    BUNDLED_MEASUREMENTS.Measurements.PCR0,
    BUNDLED_MEASUREMENTS.Measurements.PCR1,
    BUNDLED_MEASUREMENTS.Measurements.PCR2,
  ];
  const { attestation, rootHash, certificates } = await verifyNitroProofAttestation(rawFixture.attestationDoc, {
    trustedRootPem: AWS_NITRO_ROOT_PEM,
    expectedPcrs,
    expectedUserDataHex: decoded.observationDigest,
  });

  const root = certificates[0]!;
  let issuer = {
    rootHash,
    key: root.key,
    subject: root.subject,
    validFromMs: root.notBeforeMs,
    validUntilMs: root.notAfterMs,
    maxRemainingCAs: root.pathLength ?? PATH_LEN_UNLIMITED,
  };
  let inHash = bytesToHex(await certStateHash(issuer));
  const chainLinks = [];
  let leafBindingHex = "";
  for (let i = 1; i < certificates.length; i++) {
    const cert = certificates[i]!;
    const vFrom = Math.max(issuer.validFromMs, cert.notBeforeMs);
    const vUntil = Math.min(issuer.validUntilMs, cert.notAfterMs);
    if (i === certificates.length - 1) {
      leafBindingHex = bytesToHex(await leafBindingHash(rootHash, cert.key));
      chainLinks.push({
        inStateHash: inHash,
        outStateHash: leafBindingHex,
        isLeaf: true,
        validFromMs: vFrom,
        validUntilMs: vUntil,
        cached: false,
        proof: "AAAA",
      });
      break;
    }
    const budget = issuer.maxRemainingCAs === PATH_LEN_UNLIMITED ? PATH_LEN_UNLIMITED : issuer.maxRemainingCAs - 1;
    const nextIssuer = {
      rootHash,
      key: cert.key,
      subject: cert.subject,
      validFromMs: vFrom,
      validUntilMs: vUntil,
      maxRemainingCAs: Math.min(budget, cert.pathLength ?? PATH_LEN_UNLIMITED),
    };
    const outHash = bytesToHex(await certStateHash(nextIssuer));
    chainLinks.push({
      inStateHash: inHash,
      outStateHash: outHash,
      isLeaf: false,
      validFromMs: 0,
      validUntilMs: 0,
      cached: false,
      proof: "AAAA",
    });
    issuer = nextIssuer;
    inHash = outHash;
  }

  const canonicalBytes = Uint8Array.from(atob(rawFixture.canonicalPayload), (c) => c.charCodeAt(0));
  const obsPayloadBytes = encodeObservationPayload(attestation.timestampMs, canonicalBytes);
  let obsPayloadStr = "";
  for (const byte of obsPayloadBytes) obsPayloadStr += String.fromCharCode(byte);

  const evidence: ProverObserveEnvelope = {
    evidenceKind: BB_EVIDENCE_KIND,
    profileId: BB_PROFILE_ID,
    protocolVersion: 2,
    observationVkSha256: PINNED_OBSERVATION_VK.sha256,
    chainVkSha256: PINNED_CHAIN_VK.sha256,
    policyHash: bytesToHex(await unifiedPolicyHash(2, rootHash, expectedPcrs, decoded.header.caBundleHash, entry.policyHash, entry.requestHash)),
    resultHash: bytesToHex(await resultHash(obsPayloadBytes)),
    leafBindingHash: leafBindingHex,
    observedAtMs: attestation.timestampMs,
    validFromMs: attestation.validFromMs,
    validUntilMs: attestation.validUntilMs,
    observationPayload: btoa(obsPayloadStr),
    observationProof: "AAAA",
    chainLinks,
    rawEvidence: rawFixture,
    observation: {},
  };

  return {
    policy: entry.policy,
    evidence,
    challenge: decoded.header.challenge,
    policyHash: entry.policyHash,
    caHash: decoded.header.caBundleHash,
  };
}

describe("browser-side Barretenberg ZK verification", () => {
  it("authenticates the real AWS Nitro attestation chain and derives all public inputs", async () => {
    const { policy, evidence, challenge, policyHash, caHash } = await buildRealStatementEnvelope();
    const statement = await buildExpectedBbStatement({
      evidence,
      policy,
      expectedChallenge: challenge,
      expectedPolicyHash: policyHash,
      expectedCaHash: caHash,
    });
    expect(statement.checks.map((c) => c.name)).toEqual(["request_commitments", "nitro_attestation"]);
    expect(statement.observationPublicInputs).toHaveLength(7);
    expect(statement.chainLinks).toHaveLength(4);
    expect(statement.chainLinks[3]?.isLeaf).toBe(true);
    expect(statement.chainLinks[3]?.outStateHash).toBe(statement.leafBindingHash);
    expect(statement.decoded.values["markPrice"]).toBe("4407800000000");

    // Wrong challenge, tampered result hash, or cached chain link must fail before proof verification.
    await expect(buildExpectedBbStatement({
      evidence, policy, expectedChallenge: "f".repeat(64),
    })).rejects.toThrow(/Payload commitments/);

    await expect(buildExpectedBbStatement({
      evidence: { ...evidence, resultHash: "0".repeat(64) }, policy, expectedChallenge: challenge,
    })).rejects.toThrow(/Proof public statement hashes/);

    const cachedLinks = (evidence["chainLinks"] as Array<Record<string, unknown>>).map((link, idx) =>
      idx === 0 ? { ...link, cached: true, proof: undefined } : link,
    );
    await expect(buildExpectedBbStatement({
      evidence: { ...evidence, chainLinks: cachedLinks }, policy, expectedChallenge: challenge,
    })).rejects.toThrow(/marked cached/);
  });

  it("verifies pinned VKs, all 4 chain proofs, and the observation proof locally without gateway calls", async () => {
    const { policy, evidence, challenge, policyHash, caHash } = await buildRealStatementEnvelope();
    const mockVerifier = vi.fn(async () => true);

    const ok = await verifyObservationLocally({
      policy,
      evidence,
      expectedChallenge: challenge,
      expectedPolicyHash: policyHash,
      expectedCaHash: caHash,
      challengeSource: "client",
    }, mockVerifier);
    expect(ok.ok, ok.error).toBe(true);
    expect(ok.verifiedIn).toBe("browser-wasm");
    expect(ok.challengeSource).toBe("client");
    expect(ok.checks.map((c) => [c.name, c.ok])).toEqual([
      ["request_commitments", true],
      ["nitro_attestation", true],
      ["vk_pins", true],
      ["chain_proofs", true],
      ["observation_proof", true],
    ]);
    // 4 chain proofs + 1 observation proof
    expect(mockVerifier).toHaveBeenCalledTimes(5);

    // VK pin mismatch must fail cleanly.
    const wrongVk = await verifyObservationLocally({
      policy,
      evidence: { ...evidence, observationVkSha256: "1".repeat(64) },
      expectedChallenge: challenge,
    }, mockVerifier);
    expect(wrongVk.ok).toBe(false);
    expect(wrongVk.checks.find((c) => c.name === "vk_pins")?.ok).toBe(false);

    // Rejected chain link proof fails with chain_proofs=false.
    const failChain = vi.fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const rejectedChain = await verifyObservationLocally({
      policy, evidence, expectedChallenge: challenge,
    }, failChain);
    expect(rejectedChain.ok).toBe(false);
    expect(rejectedChain.checks.find((c) => c.name === "chain_proofs")?.ok).toBe(false);

    // Rejected observation proof fails with observation_proof=false.
    const failObs = vi.fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const rejectedObs = await verifyObservationLocally({
      policy, evidence, expectedChallenge: challenge,
    }, failObs);
    expect(rejectedObs.ok).toBe(false);
    expect(rejectedObs.checks.find((c) => c.name === "observation_proof")?.ok).toBe(false);
  });

  it("initializes Barretenberg 6.0.0 WASM offline with the pinned 192-byte SRS and rejects a forged proof", async () => {
    const { policy, evidence, challenge } = await buildRealStatementEnvelope();
    const res = await verifyObservationLocally({
      policy,
      evidence,
      expectedChallenge: challenge,
    }, verifyProofWithBarretenberg);
    expect(res.ok).toBe(false);
    expect(res.verifiedIn).toBe("browser-wasm");
    expect(res.checks.find((c) => c.name === "vk_pins")?.ok).toBe(true);
  }, 30_000);
});
