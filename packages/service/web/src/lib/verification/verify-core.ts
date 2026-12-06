import { BackendType, Barretenberg, UltraHonkVerifierBackend } from "@aztec-foundation/bb.js";
import {
  buildExpectedBbStatement,
  decodeBase64Bytes,
  hexToBytes,
  sha256Hex,
} from "../../../../src/protocol/index.ts";
import type {
  FeedPolicy,
  ProverObserveEnvelope,
  VerifyCheck,
  VerifyResponse,
} from "../../../../src/types.ts";
import {
  BN254_G1_GENERATOR_HEX,
  BN254_IGNITION_G2_HEX,
  PINNED_CHAIN_VK,
  PINNED_OBSERVATION_VK,
} from "./trust.generated.ts";

export interface BrowserVerifyRequest {
  policy: FeedPolicy;
  evidence: ProverObserveEnvelope;
  expectedChallenge: string;
  expectedPolicyHash?: string | undefined;
  expectedCaHash?: string | undefined;
  challengeSource?: "client" | "archive" | undefined;
}

export interface BrowserVerifyResponse extends VerifyResponse {
  verifiedIn: "browser-wasm";
  durationMs: number;
  challengeSource: "client" | "archive";
}

export interface UltraHonkProofInput {
  verificationKey: Uint8Array;
  publicInputs: string[];
  proof: Uint8Array;
}

export type ProofVerifierFn = (input: UltraHonkProofInput) => Promise<boolean>;

interface CachedKeys {
  observationVk: Uint8Array<ArrayBuffer>;
  chainVk: Uint8Array<ArrayBuffer>;
}

let cachedKeysPromise: Promise<CachedKeys> | undefined;
let cachedBackendPromise: Promise<UltraHonkVerifierBackend> | undefined;

async function loadPinnedKeys(): Promise<CachedKeys> {
  if (!cachedKeysPromise) {
    cachedKeysPromise = (async () => {
      const observationVk = decodeBase64Bytes(PINNED_OBSERVATION_VK.base64, "pinned observation VK", 64 << 10);
      const chainVk = decodeBase64Bytes(PINNED_CHAIN_VK.base64, "pinned chain VK", 64 << 10);
      const [obsHash, chainHash] = await Promise.all([sha256Hex(observationVk), sha256Hex(chainVk)]);
      if (obsHash !== PINNED_OBSERVATION_VK.sha256 || chainHash !== PINNED_CHAIN_VK.sha256) {
        throw new Error("Pinned verification keys failed integrity check.");
      }
      return { observationVk, chainVk };
    })();
  }
  return cachedKeysPromise;
}

async function getBarretenbergVerifier(): Promise<UltraHonkVerifierBackend> {
  if (!cachedBackendPromise) {
    cachedBackendPromise = (async () => {
      const api = await Barretenberg.new({
        backend: BackendType.Wasm,
        threads: 1,
        skipSrsInit: true,
      });
      await api.srsInitSrs({
        pointsBuf: hexToBytes(BN254_G1_GENERATOR_HEX),
        numPoints: 1,
        g2Point: hexToBytes(BN254_IGNITION_G2_HEX),
      });
      return new UltraHonkVerifierBackend(api);
    })().catch((error: unknown) => {
      cachedBackendPromise = undefined;
      throw error;
    });
  }
  return cachedBackendPromise;
}

export async function verifyProofWithBarretenberg(input: UltraHonkProofInput): Promise<boolean> {
  const verifier = await getBarretenbergVerifier();
  return verifier.verifyProof(input, { verifierTarget: "evm" });
}

export async function verifyObservationLocally(
  request: BrowserVerifyRequest,
  verifyProof: ProofVerifierFn = verifyProofWithBarretenberg,
): Promise<BrowserVerifyResponse> {
  const started = performance.now();
  const challengeSource = request.challengeSource ?? "archive";
  const checks: VerifyCheck[] = [];

  try {
    const statement = await buildExpectedBbStatement({
      evidence: request.evidence,
      policy: request.policy,
      expectedChallenge: request.expectedChallenge,
      expectedPolicyHash: request.expectedPolicyHash,
      expectedCaHash: request.expectedCaHash,
    });
    checks.push(...statement.checks);

    const { observationVk, chainVk } = await loadPinnedKeys();
    if (statement.observationVkSha256 !== PINNED_OBSERVATION_VK.sha256
      || statement.chainVkSha256 !== PINNED_CHAIN_VK.sha256) {
      checks.push({
        name: "vk_pins",
        ok: false,
        detail: "Evidence verification key digests do not match the client-pinned Barretenberg release.",
      });
      return {
        ok: false,
        checks,
        error: "Evidence verification key digests do not match the pinned release.",
        verifiedIn: "browser-wasm",
        durationMs: Math.round(performance.now() - started),
        challengeSource,
      };
    }
    checks.push({
      name: "vk_pins",
      ok: true,
      detail: "Observation and certificate-chain verification keys match client-pinned SHA-256 digests.",
    });

    for (let i = 0; i < statement.chainLinks.length; i++) {
      const link = statement.chainLinks[i]!;
      const valid = await verifyProof({
        verificationKey: chainVk,
        publicInputs: link.publicInputs,
        proof: link.proof,
      });
      if (!valid) {
        checks.push({
          name: "chain_proofs",
          ok: false,
          detail: `Barretenberg rejected certificate-chain link ${i + 1} of ${statement.chainLinks.length}.`,
        });
        return {
          ok: false,
          checks,
          error: `Barretenberg UltraHonk verification failed for certificate link ${i + 1}.`,
          verifiedIn: "browser-wasm",
          durationMs: Math.round(performance.now() - started),
          challengeSource,
        };
      }
    }
    checks.push({
      name: "chain_proofs",
      ok: true,
      detail: `Verified all ${statement.chainLinks.length} certificate-chain UltraHonk proofs in browser WASM (Root-G1 → leaf binding).`,
    });

    const obsValid = await verifyProof({
      verificationKey: observationVk,
      publicInputs: statement.observationPublicInputs,
      proof: statement.observationProof,
    });
    if (!obsValid) {
      checks.push({
        name: "observation_proof",
        ok: false,
        detail: "Barretenberg rejected the observation UltraHonk proof.",
      });
      return {
        ok: false,
        checks,
        error: "Barretenberg UltraHonk verification failed for the observation proof.",
        verifiedIn: "browser-wasm",
        durationMs: Math.round(performance.now() - started),
        challengeSource,
      };
    }
    checks.push({
      name: "observation_proof",
      ok: true,
      detail: "Verified the observation UltraHonk proof in browser WASM against independently computed public inputs.",
    });

    return {
      ok: true,
      checks,
      decoded: statement.decoded,
      verifiedIn: "browser-wasm",
      durationMs: Math.round(performance.now() - started),
      challengeSource,
    };
  } catch (error) {
    return {
      ok: false,
      checks,
      error: error instanceof Error ? error.message : "Client-side ZK verification failed.",
      verifiedIn: "browser-wasm",
      durationMs: Math.round(performance.now() - started),
      challengeSource,
    };
  }
}
