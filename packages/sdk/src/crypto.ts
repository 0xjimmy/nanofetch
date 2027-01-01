import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { BLS, GNARK, ML_DSA, blsDescriptor, mlDsaDescriptor, type SigSuiteId, type KeyBinding, type ProofSchemeId } from "./suites.ts";
import { bls12_381 as bls } from "@noble/curves/bls12-381.js";
import { concatHex, stringToHex, bytesToBigInt, hexToBytes, isHex, keccak256 } from "viem";
import type { Hash, Hex } from "./index.ts";

const { G1, G2, shortSignatures, fields: { Fp, Fr, Fp12 } } = bls;
const receiptDomain = blsDescriptor.domain;

function decode(hex: Hex, length: number): Uint8Array {
  if (hex.length !== 2 + 2 * length || !isHex(hex)) throw new Error(`Expected ${length} bytes of hex.`);
  return hexToBytes(hex);
}

function field(bytes: Uint8Array, offset: number, width: 48 | 64): bigint {
  // Check the whole integer so that flags and nonzero EIP-2537 padding also fail.
  const value = bytesToBigInt(bytes.subarray(offset, offset + width));
  if (value >= Fp.ORDER) throw new Error("Noncanonical BLS12-381 field element.");
  return value;
}

function checked<T extends typeof G1.Point.BASE | typeof G2.Point.BASE>(point: T): T {
  if (point.is0()) throw new Error("Point at infinity.");
  point.assertValidity(); // Check the curve equation and prime-order subgroup.
  return point;
}

function g1(bytes: Uint8Array, offset: number, width: 48 | 64 = 48) {
  const x = field(bytes, offset, width);
  const y = field(bytes, offset + width, width);
  return checked(G1.Point.fromAffine({ x, y }));
}

function g2(bytes: Uint8Array, offset: number, format: "eip2537" | "key" | "proof") {
  const width = format === "eip2537" ? 64 : 48;
  function coordinate(start: number) {
    const first = field(bytes, start, width);
    const second = field(bytes, start + width, width);
    // Only the gnark proof writes c1 before c0.
    return format === "proof" ? { c0: second, c1: first } : { c0: first, c1: second };
  }
  return checked(G2.Point.fromAffine({ x: coordinate(offset), y: coordinate(offset + 2 * width) }));
}

function sessionKey(publicKey: Hex) {
  return g2(decode(publicKey, 256), 0, "eip2537");
}

export function validPublicKey(publicKey: Hex): boolean {
  try {
    sessionKey(publicKey);
    return true;
  } catch {
    return false;
  }
}

function verifyBls(publicKey: Hex, digest: Hash, signature: Hex): boolean {
  try {
    const message = decode(digest, 32);
    const sig = g1(decode(signature, 128), 0, 64);
    const key = sessionKey(publicKey);
    return shortSignatures.verify(sig, shortSignatures.hash(message, receiptDomain), key);
  } catch {
    return false;
  }
}

function scale(point: typeof G1.Point.BASE, scalar: bigint) {
  // All three scalars are public and can be zero.
  return scalar === 0n ? G1.Point.ZERO : point.multiplyUnsafe(scalar);
}

function decodeProof(proof: Hex) {
  const bytes = decode(proof, 576);
  return {
    ar: g1(bytes, 0),
    bs: g2(bytes, 96, "proof"),
    krs: g1(bytes, 288),
    commitment: g1(bytes, 384),
    commitmentBytes: bytes.subarray(384, 480),
    pok: g1(bytes, 480),
  };
}

// The registry path checks the encoding separately from the registration claim.
export function validProofEncoding(proof: Hex): boolean {
  try {
    decodeProof(proof);
    return true;
  } catch {
    return false;
  }
}

function createGnarkVerifier(compactKey: Hex): (sessionId: Hash, proof: Hex) => boolean {
  const key = decode(compactKey, 1440);
  const alpha = g1(key, 0);
  const betaNeg = g2(key, 96, "key");
  const gammaNeg = g2(key, 288, "key");
  const deltaNeg = g2(key, 480, "key");
  const g = g2(key, 672, "key");
  const gSigmaNeg = g2(key, 864, "key");
  const k0 = g1(key, 1056);
  const k1 = g1(key, 1152);
  const k2 = g1(key, 1248);
  const k3 = g1(key, 1344);

  return (sessionId, proof) => {
    try {
      const id = decode(sessionId, 32);
      const { ar, bs, krs, commitment, commitmentBytes, pok } = decodeProof(proof);

      // Check knowledge separately so errors in the two equations cannot cancel.
      const knowledge = bls.pairingBatch([{ g1: commitment, g2: gSigmaNeg }, { g1: pok, g2: g }]);
      if (!Fp12.eql(knowledge, Fp12.ONE)) return false;

      const high = bytesToBigInt(id.subarray(0, 16));
      const low = bytesToBigInt(id.subarray(16));
      const challenge = BigInt(keccak256(commitmentBytes)) % Fr.ORDER;
      const inputs = k0.add(scale(k1, high)).add(scale(k2, low)).add(scale(k3, challenge)).add(commitment);
      const product = bls.pairingBatch([
        { g1: ar, g2: bs }, { g1: krs, g2: deltaNeg },
        { g1: alpha, g2: betaNeg }, { g1: inputs, g2: gammaNeg },
      ]);
      return Fp12.eql(product, Fp12.ONE);
    } catch {
      return false;
    }
  };
}

export interface ProofVerifierPlugin {
  create(compactKey: Hex): (sessionId: Hash, proof: Hex) => boolean;
  validEncoding(proof: Hex): boolean;
}

export const PROOF_SCHEMES = Object.freeze({
  [GNARK]: Object.freeze({ create: createGnarkVerifier, validEncoding: validProofEncoding } satisfies ProofVerifierPlugin),
});

function verifyMlDsa(key: Hex, digest: Hash, signature: Hex) {
  try {
    return ml_dsa65.verify(decode(signature, 3309), decode(digest, 32), decode(key, 1952),
      { context: new TextEncoder().encode(mlDsaDescriptor.context) });
  } catch {
    return false;
  }
}

export const SIGNATURE_SUITES = Object.freeze({
  [BLS]: Object.freeze({ ...blsDescriptor, signatureEncoding: blsDescriptor.encoding, verify: verifyBls }),
  [ML_DSA]: Object.freeze({ ...mlDsaDescriptor, signatureEncoding: mlDsaDescriptor.encoding, verify: verifyMlDsa }),
});

export function createProofVerifier(compactKey: Hex, scheme: ProofSchemeId) {
  if (typeof scheme !== "string" || !Object.hasOwn(PROOF_SCHEMES, scheme)) throw new Error("Unpinned proof scheme.");
  return PROOF_SCHEMES[scheme].create(compactKey);
}

export function verifySignature(publicKey: Hex, digest: Hash, signature: Hex, suite: SigSuiteId) {
  return typeof suite === "string" && Object.hasOwn(SIGNATURE_SUITES, suite) &&
    SIGNATURE_SUITES[suite].verify(publicKey, digest, signature);
}

export type SuiteBytes = Readonly<Partial<Record<SigSuiteId, Hex>>>;
type Suites = readonly (SigSuiteId | { readonly id: SigSuiteId })[];

function orderedKeys(suites: Suites, keys: SuiteBytes) {
  const seen = new Set<SigSuiteId>();
  if (!suites.length || Object.keys(keys).length !== suites.length) throw new Error("Invalid key set.");
  return Array.from(suites, suite => {
    const id = typeof suite === "string" ? suite : suite.id;
    const pk = keys[id];
    if (!Object.hasOwn(SIGNATURE_SUITES, id) || seen.has(id) || !pk || !Object.hasOwn(keys, id)) {
      throw new Error("Invalid suite or missing key.");
    }
    seen.add(id);
    decode(pk, SIGNATURE_SUITES[id].publicKeyBytes);
    return { id, pk };
  });
}

function leaf({ id, pk }: { id: SigSuiteId; pk: Hex }) {
  return keccak256(concatHex([stringToHex("nanofetch:key:v1:" + id), pk]));
}

export function computeKeyHash(binding: KeyBinding, suites: Suites, publicKeys: SuiteBytes): Hash {
  const keys = orderedKeys(suites, publicKeys);
  if (binding === "single-keccak256" && keys.length === 1) return keccak256(keys[0]!.pk);
  if (binding !== "keyset-v1" || keys.length < 2) throw new Error("Invalid key binding.");
  return keccak256(concatHex([stringToHex("nanofetch:keyset:v1"), ...keys.map(leaf)]));
}

export function siblingLeafHashes(suites: Suites, publicKeys: SuiteBytes, target: SigSuiteId): Hash[] {
  const keys = orderedKeys(suites, publicKeys);
  if (!keys.some(k => k.id === target)) throw new Error("Unpinned target suite.");
  return keys.filter(k => k.id !== target).map(leaf);
}
