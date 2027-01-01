export const BLS = "bls12381-g1-min-sig-v1";
export const ML_DSA = "ml-dsa-65-v1";
export const GNARK = "gnark-groth16-bls12381-pedersen1-v1";
export const HYBRID = Object.freeze([BLS, ML_DSA] as const);
export type SigSuiteId = typeof HYBRID[number];
export type ProofSchemeId = typeof GNARK;
export type KeyBinding = "single-keccak256" | "keyset-v1";

export const blsDescriptor = Object.freeze({
  id: BLS, encoding: "eip2537-g1-128", publicKeyEncoding: "eip2537-g2-256",
  publicKeyBytes: 256, signatureBytes: 128, domain: "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_",
} as const);
export const mlDsaDescriptor = Object.freeze({
  id: ML_DSA, encoding: "fips204-sig-3309", publicKeyEncoding: "fips204-pk-1952",
  publicKeyBytes: 1952, signatureBytes: 3309, context: "nanofetch:receipt:v1",
} as const);
