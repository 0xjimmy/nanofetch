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
  | { policyHash: string; policy?: never }
);

export interface PublicFeedValue {
  payload: string;
  observedAtMs: number;
}

export interface ObservationResult extends PublicFeedValue {
  keyHash: string;
  startedAtMs: number;
  signature: string;
}

export interface SessionRecord {
  deploymentId: string;
  keyHash: string;
  publicKey: string;
  issuedAtMs: number;
  expiresAtMs: number;
  registrationProof?: string;
  mock?: true;
}

export interface TrackedFeed {
  policyHash: string;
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
  mode: string;
  deployment: string;
  bindings: { d1: string; r2: string; poolCoordinator: string; cron: string };
  collector: string;
  awsConnected: boolean;
  teeConnected: boolean;
}

export interface DecodedPayload {
  price: bigint;
  priceUsd: string;
  tradeTimeMs: number;
}

export type VerificationOutcome<T = DecodedPayload> =
  | { ok: true; mock: true; mode: "live" | "history"; values: T }
  | { ok: false; mock: boolean; error: string };

export interface ErrorResponse {
  error: { code: string; message: string };
}

export interface LiveLimits {
  observedAfterMs: number;
  nowMs?: number;
  maxLiveAgeMs?: number;
  maxFutureSkewMs?: number;
}

export { abiSignature, decodeAbi, encodeAbi, type AbiSchema, type AbiValue, type AbiValues } from "./abi.ts";
export * from "./client.ts";
export * from "./verify.ts";
export { PolicyError, hashRequest, serializeRequest } from "./policy.ts";
export * from "./access.ts";
