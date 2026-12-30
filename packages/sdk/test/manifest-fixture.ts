import { sha256, type Hex } from "viem";
import observation from "../../../docs/examples/observation.json" with { type: "json" };
import registration from "../../../docs/examples/registration.json" with { type: "json" };
import { canonicalJson, utf8 } from "../src/policy-json.ts";

const { evidenceKind, releaseTag, rootHash, pcr0, pcr1, pcr2, caHash } = observation.inputs;
const { deploymentId, issuedAtMs, expiresAtMs } = registration.session;
const digest = "0x" + "07".repeat(32);

// Synthetic pins for tests only. The example has no release artifacts or Nitro proof.
export function testManifest(compactKey: Hex) {
  const revokedKeys: { keyHash: string; revokedAtMs: number; effectiveCutoffMs: number }[] = [];
  const revokedReleases: { releaseTag: string; revokedAtMs: number; effectiveCutoffMs: number }[] = [];
  const body = {
    manifestVersion: 1,
    releaseAuthority: "example-release",
    activation: {
      activeFromMs: issuedAtMs,
      retireAtMs: expiresAtMs,
      historicalIntervals: [{ fromMs: issuedAtMs, toMs: expiresAtMs }],
    },
    collector: {
      provider: "nitro",
      evidenceKind,
      releaseTag,
      rootDerSha256: rootHash,
      pcrs: { pcr0, pcr1, pcr2 },
      imageSha256: digest,
      caBundleSha256: caHash,
      deploymentId,
      maxSessionTtlSeconds: registration.ttlSeconds,
    },
    session: {
      sigSuite: "bls12381-g1-min-sig-v1",
      blsSuite: "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_",
      signatureEncoding: "eip2537-g1-128",
      publicKeyEncoding: "eip2537-g2-256",
      publicKeyBytes: 256,
      signatureBytes: 128,
      receiptBytes: 176,
      domains: {
        boot: "nanofetch:boot:v1",
        deployment: "nanofetch:deployment:v1",
        register: "nanofetch:register:v1",
        receipt: "nanofetch:receipt:v1",
        policy: "nanofetch:policy:v1",
        spec: "nanofetch:spec:v1",
        feed: "nanofetch:feed:v1",
      },
    },
    proof: {
      scheme: "gnark-groth16-bls12381-pedersen1-v1",
      profileId: "nitro-register-gnark-groth16-bls12-381-1",
      curve: "bls12-381",
      proofEncoding: "bls12-381-gnark-solidity-576",
      proofBytes: 576,
      publicInputs: ["sessionIdHi", "sessionIdLo"],
      commitments: 1,
      commitmentHash: "keccak256-mod-fr",
      constraints: 4_194_303,
      domainSize: 4_194_304,
      toolchain: {
        go: "go1.26.8",
        gnark: "v0.16.5",
        gnarkCrypto: "v0.22.1-0.20261109214502-1b28c4e97311",
      },
      setup: {
        phase1Sha256: digest,
        phase2Sha256: digest,
      },
      artifacts: {
        "registration.r1cs": digest,
        "registration.pk": digest,
        "registration.vk": digest,
        "compact.key": sha256(compactKey),
        "Verifier.sol": digest,
      },
    },
    consumers: {
      evm: [{
        chainId: 1,
        registryAddress: "0x" + "11".repeat(20),
        verifierAddress: "0x" + "22".repeat(20),
        verifierCodeHash: digest,
      }],
      solana: [{ cluster: "devnet", programId: "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi" }],
    },
    offline: {
      compactKeyEncoding: "bls12-381-unpadded-c0c1-1440",
      vectorsSha256: digest,
      trustUpdateSource: "https://example.org/trust",
      revokedKeys,
      revokedReleases,
    },
  };
  const manifestDigest = sha256(utf8.encode(canonicalJson(body)));
  return { body, pins: { manifestDigest, releaseAuthority: body.releaseAuthority, compactKey } };
}
