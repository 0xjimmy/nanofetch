import { bls12_381 as bls } from "@noble/curves/bls12-381.js";
import { bytesToBigInt, hexToBytes, isHex, keccak256 } from "viem";
import type { Hash, Hex } from "./index.ts";

const { G1, G2, shortSignatures, fields: { Fp, Fr, Fp12 } } = bls;
const receiptDomain = "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_";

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

export function verifySignature(publicKey: Hex, digest: Hash, signature: Hex): boolean {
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

export function createProofVerifier(compactKey: Hex): (sessionId: Hash, proof: Hex) => boolean {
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
