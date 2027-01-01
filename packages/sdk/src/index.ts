import type { SuiteBytes } from "./crypto.ts";
import type { ProofSchemeId } from "./suites.ts";
export * from "./suites.ts";
export { SIGNATURE_SUITES, PROOF_SCHEMES, computeKeyHash, siblingLeafHashes, type ProofVerifierPlugin, type SuiteBytes } from "./crypto.ts";
import type { Hash, Hex } from "viem";
import type { AbiValues } from "./abi.ts";

export type { AbiParameter, Address, Hash, Hex } from "viem";

export interface AbiField { name: string; type: AbiType }

export type AbiType =
  | `uint${number}` | `int${number}` | "bool" | "address" | "bytes32" | "bytes" | "string"
  | { array: AbiType; length?: number }
  | { tuple: AbiField[] };

export interface Policy {
  version: 1;
  transport: {
    method: "GET" | "POST";
    url: string;
    headers?: { k: string; v: string }[];
    body?: string;
    pqHybridTls: boolean;
    maxHeaderBytes: number;
    maxBodyBytes: number;
    timeoutMs: number;
  };
  program: {
    dslVersion: 1;
    bindings: Record<string, string>;
    requires: string[];
    outputs: (AbiField & { expr: string })[];
  };
  time: { maxRequestDurationMs: number };
}

export type ObserveRequest = { observedAfterMs: number } & (
  | { policy: Policy; policyHash?: never }
  | { policyHash: Hash; policy?: never }
);

export interface PublicFeedValue {
  payload: Hex;
  observedAtMs: number;
}

export interface ObservationResult extends PublicFeedValue {
  keyHash: Hash;
  startedAtMs: number;
  signature?: Hex;
  signatures?: SuiteBytes;
}

export interface SessionRecord {
  deploymentId: Hash;
  keyHash: Hash;
  publicKey?: Hex;
  publicKeys?: SuiteBytes;
  issuedAtMs: number;
  expiresAtMs: number;
  registrationProof?: Hex;
  registrationProofs?: Readonly<Partial<Record<ProofSchemeId, Hex>>>;
}

export interface TrackedFeed {
  policyHash: Hash;
  label: string;
  category: "Crypto" | "FX" | "Stocks" | "Commodities" | "Weather" | "Other";
  source: string;
  schema: AbiField[];
  intervalSeconds: number;
}

export interface HistoryQuery {
  from: number;
  to: number;
  limit?: number;
  cursor?: string;
}

export interface HistoryPage<T = ObservationResult> {
  items: T[];
  nextCursor: string | null;
}

export interface HealthResponse {
  ok: boolean;
  ready: boolean;
  collector: "ready" | "unconfigured" | "unavailable";
  feeds: number;
}

export interface DecodedPayload {
  price: bigint;
  priceUsd: string;
  tradeTimeMs: number;
}

export type VerificationOutcome<T = AbiValues> =
  | { ok: true; mode: "live" | "history"; values: T }
  | { ok: false; error: string };

export interface ErrorResponse {
  error: { code: string; message: string };
}

export interface LiveLimits {
  observedAfterMs: number;
  nowMs?: number;
  maxLiveAgeMs?: number;
  maxFutureSkewMs?: number;
}

export {
  abiSignature, createAbiDecoder, decodeAbi, encodeAbi, toViemAbiParameter,
  type AbiSchema, type AbiValue, type AbiValues,
} from "./abi.ts";
export * from "./client.ts";
export * from "./verify.ts";
export { PolicyError, hashRequest, serializeRequest } from "./policy.ts";
export * from "./access.ts";
export * from "./evaluate.ts";
export { parseResponse, parseStrictJson, ResponseNumber } from "./policy-json.ts";
export {
  parseX402Challenge, parseMppChallenge, parsePaymentReceipt, type X402Challenge, type MppChallenge,
} from "./payment.ts";
export { parseManifest, type VerifierManifest } from "./manifest.ts";
export { createProofVerifier, verifySignature, validPublicKey } from "./crypto.ts";
export {
  createVerifierTrust, resolveSession, sessionId, type VerifierTrust, type TrustedRegistry,
  type RegistryPin, type RegistryEntry, type RegistryTarget,
} from "./sessions.ts";
export * from "./chains.ts";
