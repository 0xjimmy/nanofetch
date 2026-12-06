import type { DecodedObservation, FeedPolicy, ProverObserveEnvelope, VerifyCheck } from "../types.ts";
import { BUNDLED_MEASUREMENTS } from "./catalog.generated.ts";
import { AWS_NITRO_ROOT_PEM, checkObservationTime, verifyNitroProofAttestation } from "./nitro.ts";
import type { NitroProofCertificate } from "./nitro.ts";
import { decodeCanonicalPayload } from "./payload.ts";
import { bytesToHex, resolveRequestAndHash, sha256Bytes, validateAndHashPolicy } from "./policy.ts";

export const BB_PROFILE_ID = "nitro-observation-v2-p384-ultrahonk-evm-1";
export const BB_EVIDENCE_KIND = "zk-nitro-v2";
export const PATH_LEN_UNLIMITED = 255;
const MAX_PROOF_BYTES = 1 << 20;
const HEX_32 = /^[0-9a-f]{64}$/;
const HEX_48 = /^[0-9a-f]{96}$/;

export interface CertState {
  rootHash: Uint8Array;
  key: Uint8Array; // 96 bytes: keyX (48) || keyY (48)
  subject: Uint8Array; // 192 bytes: padded DER subject body + length byte
  validFromMs: number;
  validUntilMs: number;
  maxRemainingCAs: number;
}

export interface ExpectedChainLink {
  inStateHash: string;
  outStateHash: string;
  isLeaf: boolean;
  validFromMs: number;
  validUntilMs: number;
  publicInputs: string[];
  proof: Uint8Array;
}

export interface ExpectedBbStatement {
  decoded: DecodedObservation;
  checks: VerifyCheck[];
  policyHash: string;
  resultHash: string;
  leafBindingHash: string;
  observedAtMs: number;
  validFromMs: number;
  validUntilMs: number;
  observationVkSha256: string;
  chainVkSha256: string;
  observationProof: Uint8Array;
  observationPublicInputs: string[];
  chainLinks: ExpectedChainLink[];
}

export interface BuildBbStatementInput {
  evidence: ProverObserveEnvelope;
  policy: FeedPolicy;
  expectedChallenge: string;
  expectedPolicyHash?: string | undefined;
  expectedCaHash?: string | undefined;
  expectedPcrs?: readonly [string, string, string] | undefined;
  trustedRootPem?: string | undefined;
}

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) {
    throw new TypeError("Invalid hexadecimal string.");
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function decodeBase64Bytes(value: unknown, label: string, maxBytes = MAX_PROOF_BYTES): Uint8Array<ArrayBuffer> {
  if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new TypeError(`Invalid base64 ${label}.`);
  }
  const decoded = atob(value);
  if (decoded.length === 0 || decoded.length > maxBytes) {
    throw new RangeError(`Invalid ${label} byte length.`);
  }
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
  return bytes;
}

function uint64BE(value: number): Uint8Array<ArrayBuffer> {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("Expected a non-negative safe integer for uint64.");
  }
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), false);
  return out;
}

function uint16BE(value: number): Uint8Array<ArrayBuffer> {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff) {
    throw new RangeError("Expected a uint16.");
  }
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, value, false);
  return out;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < left.byteLength; i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}

export function splitHash128(hashHex: string): [string, string] {
  if (!HEX_32.test(hashHex)) throw new TypeError("Expected 32-byte lowercase hex digest.");
  return ["0x" + hashHex.slice(0, 32), "0x" + hashHex.slice(32)];
}

export function uintToFieldHex(value: number | bigint): string {
  const big = typeof value === "bigint" ? value : BigInt(value);
  if (big < 0n) throw new RangeError("Field integer must be non-negative.");
  return "0x" + big.toString(16);
}

/** Matches packages/tee/verifier/verifier.go:CertStateHash. */
export async function certStateHash(state: CertState): Promise<Uint8Array<ArrayBuffer>> {
  return sha256Bytes(
    "nanofetch:nitro-cert:v2",
    state.rootHash,
    state.key,
    state.subject,
    uint64BE(state.validFromMs),
    uint64BE(state.validUntilMs),
    new Uint8Array([state.maxRemainingCAs]),
  );
}

/** Matches packages/tee/verifier/verifier.go:LeafBindingHash. */
export async function leafBindingHash(rootHash: Uint8Array, leafKey: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return sha256Bytes("nanofetch:nitro-leaf:v2", rootHash, leafKey);
}

/** Matches packages/tee/verifier/verifier.go:UnifiedPolicyHash. */
export async function unifiedPolicyHash(
  version: number,
  rootHash: Uint8Array,
  pcrs: readonly [string, string, string],
  caBundleHashHex: string,
  feedPolicyHashHex: string,
  requestHashHex: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (pcrs.some((pcr) => !HEX_48.test(pcr))) throw new TypeError("Invalid PCR digest.");
  return sha256Bytes(
    "nanofetch:policy:v2",
    uint16BE(version),
    rootHash,
    hexToBytes(pcrs[0]),
    hexToBytes(pcrs[1]),
    hexToBytes(pcrs[2]),
    hexToBytes(caBundleHashHex),
    hexToBytes(feedPolicyHashHex),
    hexToBytes(requestHashHex),
  );
}

/** Matches packages/tee/verifier/verifier.go:EncodeObservationPayload. */
export function encodeObservationPayload(observedAtMs: number, canonicalPayload: Uint8Array): Uint8Array<ArrayBuffer> {
  if (canonicalPayload.length < 181) throw new TypeError("Canonical payload shorter than header.");
  const resultLen = new DataView(canonicalPayload.buffer, canonicalPayload.byteOffset, canonicalPayload.byteLength).getUint16(179, false);
  if (canonicalPayload.length !== 181 + resultLen) throw new TypeError("Canonical payload length mismatch.");
  const out = new Uint8Array(8 + 1 + 8 + 32 + 2 + resultLen);
  out.set(uint64BE(observedAtMs), 0);
  out[8] = canonicalPayload[138]!;
  out.set(canonicalPayload.subarray(139, 147), 9);
  out.set(canonicalPayload.subarray(147, 179), 17);
  out.set(canonicalPayload.subarray(179, 181), 49);
  out.set(canonicalPayload.subarray(181), 51);
  return out;
}

/** Matches packages/tee/verifier/verifier.go:ResultHash. */
export async function resultHash(observationPayload: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return sha256Bytes("nanofetch:result:v2", observationPayload);
}

async function buildChainLinkExpectations(
  rootHash: Uint8Array,
  certificates: readonly NitroProofCertificate[],
): Promise<{
  links: Array<{
    inStateHash: string;
    outStateHash: string;
    isLeaf: boolean;
    validFromMs: number;
    validUntilMs: number;
  }>;
  leafBindingHashHex: string;
  validFromMs: number;
  validUntilMs: number;
}> {
  if (certificates.length !== 5) {
    throw new Error(`Nitro proof profile requires 5 certificates, got ${certificates.length}.`);
  }
  const root = certificates[0]!;
  let issuer: CertState = {
    rootHash,
    key: root.key,
    subject: root.subject,
    validFromMs: root.notBeforeMs,
    validUntilMs: root.notAfterMs,
    maxRemainingCAs: root.pathLength ?? PATH_LEN_UNLIMITED,
  };
  let inHash = bytesToHex(await certStateHash(issuer));
  const links: Array<{
    inStateHash: string;
    outStateHash: string;
    isLeaf: boolean;
    validFromMs: number;
    validUntilMs: number;
  }> = [];

  let leafBindingHex = "";
  let leafValidFrom = 0;
  let leafValidUntil = 0;

  for (let i = 1; i < certificates.length; i++) {
    const cert = certificates[i]!;
    const vFrom = Math.max(issuer.validFromMs, cert.notBeforeMs);
    const vUntil = Math.min(issuer.validUntilMs, cert.notAfterMs);
    if (vFrom > vUntil) throw new Error(`Certificate ${i} produces an empty validity interval.`);
    const isLeaf = i === certificates.length - 1;
    if (isLeaf) {
      leafBindingHex = bytesToHex(await leafBindingHash(rootHash, cert.key));
      leafValidFrom = vFrom;
      leafValidUntil = vUntil;
      links.push({
        inStateHash: inHash,
        outStateHash: leafBindingHex,
        isLeaf: true,
        validFromMs: vFrom,
        validUntilMs: vUntil,
      });
      break;
    }
    if (issuer.maxRemainingCAs === 0) {
      throw new Error(`Certificate ${i} exceeds issuer pathLenConstraint.`);
    }
    const budget = issuer.maxRemainingCAs === PATH_LEN_UNLIMITED
      ? PATH_LEN_UNLIMITED
      : issuer.maxRemainingCAs - 1;
    const childPathLen = cert.pathLength ?? PATH_LEN_UNLIMITED;
    const nextIssuer: CertState = {
      rootHash,
      key: cert.key,
      subject: cert.subject,
      validFromMs: vFrom,
      validUntilMs: vUntil,
      maxRemainingCAs: Math.min(budget, childPathLen),
    };
    const outHash = bytesToHex(await certStateHash(nextIssuer));
    links.push({
      inStateHash: inHash,
      outStateHash: outHash,
      isLeaf: false,
      validFromMs: 0,
      validUntilMs: 0,
    });
    issuer = nextIssuer;
    inHash = outHash;
  }

  return {
    links,
    leafBindingHashHex: leafBindingHex,
    validFromMs: leafValidFrom,
    validUntilMs: leafValidUntil,
  };
}

/**
 * Independently checks the Nitro attestation, payload commitments, and derives
 * every Barretenberg public input for the observation proof and all 4 chain proofs.
 */
export async function buildExpectedBbStatement(input: BuildBbStatementInput): Promise<ExpectedBbStatement> {
  const checks: VerifyCheck[] = [];
  const { evidence } = input;
  if (!HEX_32.test(input.expectedChallenge) || input.expectedChallenge === "0".repeat(64)) {
    throw new Error("A nonzero 32-byte challenge is required for verification.");
  }
  if (input.expectedPolicyHash !== undefined && !HEX_32.test(input.expectedPolicyHash)) {
    throw new Error("expectedPolicyHash must be 64 lowercase hex characters.");
  }
  if (input.expectedCaHash !== undefined && !HEX_32.test(input.expectedCaHash)) {
    throw new Error("expectedCaHash must be 64 lowercase hex characters.");
  }

  if (evidence.evidenceKind !== BB_EVIDENCE_KIND || evidence.profileId !== BB_PROFILE_ID || evidence.protocolVersion !== 2) {
    throw new Error("Unsupported ZK proof profile or protocol version.");
  }
  const raw = evidence.rawEvidence;
  if (!raw || raw.evidenceKind !== "raw-nitro-v2" || typeof raw.canonicalPayload !== "string" || typeof raw.attestationDoc !== "string") {
    throw new Error("Evidence is missing raw Nitro attestation data.");
  }
  const observationVkSha256 = evidence["observationVkSha256"];
  const chainVkSha256 = evidence["chainVkSha256"];
  if (typeof observationVkSha256 !== "string" || !HEX_32.test(observationVkSha256)
    || typeof chainVkSha256 !== "string" || !HEX_32.test(chainVkSha256)) {
    throw new Error("Evidence is missing valid verification key digests.");
  }

  const { policy, policyHash: feedPolicyHash } = await validateAndHashPolicy(input.policy);
  const { requestHash } = await resolveRequestAndHash(policy);
  const decoded = await decodeCanonicalPayload(raw.canonicalPayload, policy.output);
  const { header } = decoded;
  if (header.version !== 2 || header.feedId !== policy.feedId || header.policyHash !== feedPolicyHash
    || header.requestHash !== requestHash || header.challenge !== input.expectedChallenge
    || (input.expectedPolicyHash !== undefined && input.expectedPolicyHash !== header.policyHash)
    || (input.expectedCaHash !== undefined && input.expectedCaHash !== header.caBundleHash)) {
    throw new Error("Payload commitments do not match the selected policy, CA, or challenge.");
  }
  checks.push({
    name: "request_commitments",
    ok: true,
    detail: "Feed ID, canonical policy hash, HTTP request hash, CA digest, and challenge match.",
  });

  const expectedPcrs = input.expectedPcrs ?? [
    BUNDLED_MEASUREMENTS.Measurements.PCR0,
    BUNDLED_MEASUREMENTS.Measurements.PCR1,
    BUNDLED_MEASUREMENTS.Measurements.PCR2,
  ];
  const { attestation, rootHash, certificates } = await verifyNitroProofAttestation(raw.attestationDoc, {
    trustedRootPem: input.trustedRootPem ?? AWS_NITRO_ROOT_PEM,
    expectedPcrs,
    expectedUserDataHex: decoded.observationDigest,
  });
  const observedAtMs = evidence["observedAtMs"];
  if (typeof observedAtMs !== "number" || observedAtMs !== attestation.timestampMs) {
    throw new Error("Proof observation timestamp differs from the signed Nitro attestation.");
  }
  checkObservationTime(policy, header, attestation.timestampMs);
  checks.push({
    name: "nitro_attestation",
    ok: true,
    detail: "AWS Nitro Root-G1, 4-link P-384 X.509 chain, COSE ES384 signature, PCR0–2, and timing verified.",
  });

  const chain = await buildChainLinkExpectations(rootHash, certificates);
  if (chain.validFromMs !== attestation.validFromMs || chain.validUntilMs !== attestation.validUntilMs) {
    throw new Error("Derived certificate chain validity differs from the Nitro attestation chain.");
  }
  if (evidence["validFromMs"] !== chain.validFromMs || evidence["validUntilMs"] !== chain.validUntilMs) {
    throw new Error("Proof validity interval does not match the authenticated certificate chain.");
  }
  if (attestation.timestampMs < chain.validFromMs || attestation.timestampMs > chain.validUntilMs) {
    throw new Error("Observation timestamp falls outside the certificate chain validity interval.");
  }

  const canonicalBytes = decodeBase64Bytes(raw.canonicalPayload, "canonicalPayload", 128 << 10);
  const expectedObsPayload = encodeObservationPayload(attestation.timestampMs, canonicalBytes);
  const actualObsPayload = decodeBase64Bytes(evidence["observationPayload"], "observationPayload", 384);
  if (!bytesEqual(actualObsPayload, expectedObsPayload)) {
    throw new Error("Proof observationPayload differs from canonical Nitro payload.");
  }

  const expectedPolicyDigest = bytesToHex(await unifiedPolicyHash(
    2, rootHash, expectedPcrs, header.caBundleHash, feedPolicyHash, requestHash,
  ));
  const expectedResultDigest = bytesToHex(await resultHash(expectedObsPayload));
  if (evidence["policyHash"] !== expectedPolicyDigest || evidence["resultHash"] !== expectedResultDigest
    || evidence["leafBindingHash"] !== chain.leafBindingHashHex) {
    throw new Error("Proof public statement hashes differ from independently computed commitments.");
  }

  const rawLinks = evidence["chainLinks"];
  if (!Array.isArray(rawLinks) || rawLinks.length !== chain.links.length) {
    throw new Error("Proof bundle must include all 4 certificate-link proofs.");
  }

  const chainLinks: ExpectedChainLink[] = chain.links.map((expected, index) => {
    const supplied = rawLinks[index] as Record<string, unknown> | undefined;
    if (!supplied || typeof supplied !== "object" || Array.isArray(supplied)) {
      throw new Error(`Malformed certificate link ${index}.`);
    }
    if (supplied["cached"] === true) {
      throw new Error(`Certificate link ${index} is marked cached and omits its proof bytes.`);
    }
    const validFromMs = supplied["validFromMs"] ?? 0;
    const validUntilMs = supplied["validUntilMs"] ?? 0;
    if (supplied["inStateHash"] !== expected.inStateHash || supplied["outStateHash"] !== expected.outStateHash
      || supplied["isLeaf"] !== expected.isLeaf || validFromMs !== expected.validFromMs
      || validUntilMs !== expected.validUntilMs) {
      throw new Error(`Certificate link ${index} statement differs from the verified X.509 chain.`);
    }
    const proof = decodeBase64Bytes(supplied["proof"], `chain link ${index} proof`);
    return {
      ...expected,
      proof,
      publicInputs: [
        ...splitHash128(expected.inStateHash),
        ...splitHash128(expected.outStateHash),
        uintToFieldHex(expected.isLeaf ? 1 : 0),
        uintToFieldHex(expected.validFromMs),
        uintToFieldHex(expected.validUntilMs),
      ],
    };
  });

  const observationProof = decodeBase64Bytes(evidence["observationProof"], "observationProof");
  const observationPublicInputs = [
    ...splitHash128(expectedPolicyDigest),
    ...splitHash128(expectedResultDigest),
    ...splitHash128(chain.leafBindingHashHex),
    uintToFieldHex(attestation.timestampMs),
  ];

  return {
    decoded,
    checks,
    policyHash: expectedPolicyDigest,
    resultHash: expectedResultDigest,
    leafBindingHash: chain.leafBindingHashHex,
    observedAtMs: attestation.timestampMs,
    validFromMs: chain.validFromMs,
    validUntilMs: chain.validUntilMs,
    observationVkSha256,
    chainVkSha256,
    observationProof,
    observationPublicInputs,
    chainLinks,
  };
}
