// Shared domain & wire contracts for @nanofetch/service.
// Keep this file pure TypeScript (zero Node/CF runtime imports) so Worker, Node dev, tests, and Web UI all share it.

export interface RequestSpec {
  method: "GET" | "POST";
  url: string;
  headers?: Record<string, string | string[]>;
  body?: unknown;
  tlsGroup?: string;
}

export type ScalarOutputType =
  | "u8"
  | "u16"
  | "u32"
  | "u64"
  | "u128"
  | "i8"
  | "i16"
  | "i32"
  | "i64"
  | "i128"
  | "bool"
  | "address"
  | "utf8"
  | "bytes"
  | `bytes${number}`;

export interface OutputField {
  name?: string;
  type: ScalarOutputType | "list" | "struct";
  expr?: string;
  scale?: number;
  maxLen?: number;
  items?: OutputField;
  fields?: OutputField[];
}

export interface TimeSpec {
  mode: "fetch" | "event";
  sourceTimestampExpr?: string;
  sourceTimestampUnit?: "s" | "ms";
  maxSourceAgeMs?: number;
  maxClockSkewMs?: number;
  maxRequestDurationMs?: number;
}

export interface LimitsSpec {
  maxBodyBytes?: number;
  maxHeaderBytes?: number;
  timeoutMs?: number;
}

export interface FeedPolicy {
  version: number;
  name: string;
  feedId: string;
  description?: string;
  request: RequestSpec;
  extract?: Record<string, string>;
  output: OutputField[];
  time: TimeSpec;
  limits?: LimitsSpec;
}

export interface ReleaseMeasurements {
  Measurements: {
    HashAlgorithm: string;
    PCR0: string;
    PCR1: string;
    PCR2: string;
  };
}

export interface PayloadHeader {
  version: number;
  feedId: string;
  policyHash: string;
  requestHash: string;
  caBundleHash: string;
  startedAtMs: number;
  hasSourceTime: boolean;
  sourceTimestampMs: number | null;
  challenge: string;
  resultLen: number;
}

export interface DecodedOutputValue {
  raw: unknown;
  display?: string;
  scale?: number;
  type: string;
}

export interface DecodedObservation {
  header: PayloadHeader;
  values: Record<string, unknown>;
  formatted: Record<string, DecodedOutputValue>;
  observationDigest: string;
}

export interface ObserveFailure {
  stage: string;
  code: string;
  message: string;
  upstreamStatus?: number;
}

export interface ProverHealth {
  ok: boolean;
  version?: number;
  activeJobs?: number;
  zkEnabled?: boolean;
  profileId?: string;
  supportedEvidenceKinds: string[];
  raw?: Record<string, unknown>;
}

export interface ProverObserveRequest {
  feed?: string;
  policy?: FeedPolicy;
  expectedPolicyHash?: string;
  evidenceKind?: string;
  caDate?: string;
  expectedCaHash?: string;
  challenge?: string;
  knownChainStates?: string[];
  [key: string]: unknown;
}

export interface ProverObserveEnvelope {
  evidenceKind: string;
  canonicalPayload?: string;
  attestationDoc?: string;
  rawEvidence?: {
    evidenceKind?: string;
    canonicalPayload?: string;
    attestationDoc?: string;
    [key: string]: unknown;
  };
  profileId?: string;
  protocolVersion?: number;
  evmCalldata?: string;
  [key: string]: unknown;
}

export type JobStepName =
  | "auth_checked"
  | "fleet_ready"
  | "cache_checked"
  | "prover_dispatched"
  | "nitro_fetched"
  | "proof_generated"
  | "enclave_observed"
  | "archived_r2"
  | "payment_settled";

export type JobStepStatus = "pending" | "running" | "ok" | "skipped" | "failed";

export interface JobStep {
  name: JobStepName;
  label: string;
  status: JobStepStatus;
  startedAtMs?: number;
  finishedAtMs?: number;
  durationMs?: number;
  detail?: string;
}

export interface JobRecord {
  jobId: string;
  feedName: string | null;
  policyHash: string | null;
  evidenceKind: string;
  authMode: "api-key" | "mpp" | "x402" | "unauthenticated";
  status: "running" | "completed" | "failed";
  steps: JobStep[];
  observationId: string | null;
  error: (ObserveFailure & { charged?: boolean | null }) | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface PaymentReceiptSummary {
  protocol: "mpp" | "x402" | "api-key";
  method?: string;
  status: "settled" | "quota_used";
  amount?: string;
  asset?: string;
  network?: string;
  payer?: string;
  reference?: string;
  purchaseId?: string;
  headerName?: string;
  headerValue?: string;
  mppHeaderValue?: string;
  timestamp?: string;
}

export interface ObservationSummary {
  observationId: string;
  feedName: string | null;
  feedId: string;
  policyHash: string;
  requestHash: string;
  caBundleHash: string;
  observedAtMs: number;
  sourceTimestampMs: number | null;
  evidenceKind: string;
  profileId: string | null;
  protocolVersion: number;
  decoded: Record<string, unknown>;
  receipt: PaymentReceiptSummary | null;
  createdAtMs: number;
}

export interface ObservationDetail extends ObservationSummary {
  r2Key: string;
  evidence: ProverObserveEnvelope;
  policy?: FeedPolicy;
}

export interface PurchaseRecord {
  purchaseId: string;
  payer: string | null;
  protocol: "mpp" | "x402" | "api-key";
  amount: string;
  asset: string | null;
  txHash: string | null;
  receipt: PaymentReceiptSummary | null;
  observationId: string | null;
  status: "reserved" | "pending" | "settled" | "failed";
  createdAtMs: number;
}

export interface ApiKeyRecord {
  keyHash: string;
  label: string;
  quotaLimit: number;
  quotaUsed: number;
  disabled: boolean;
  createdAtMs: number;
}

export interface CacheEntryMeta {
  profileId: string;
  cacheKey: string;
  validUntilMs: number;
  r2Key: string;
  meta: Record<string, unknown>;
}

export type PaymentNetworkPreset = "base-sepolia-usdc" | "base-mainnet-usdc" | "custom";

export interface PaymentNetworkSpec {
  preset: PaymentNetworkPreset;
  chainId: number;
  network: string;
  name: string;
  symbol: string;
  address: `0x${string}`;
  decimals: number;
  eip712Name: string;
  eip712Version: string;
}

export interface ManagedPolicyRecord {
  name: string;
  policy: FeedPolicy;
  policyHash: string;
  requestHash: string;
  feedId: string;
  enabled: boolean;
  source: "bundled" | "custom";
  updatedAtMs: number;
}

export interface GatewayRuntimeSettings {
  allowInlinePolicies: boolean;
  demoKeyEnabled: boolean;
  auth: {
    apiKey: { enabled: boolean };
    x402: { enabled: boolean; priceUsd: string };
    mpp: { enabled: boolean; priceUsd: string };
  };
  payments: {
    network: PaymentNetworkSpec;
    recipient: string;
    realm: string;
    facilitatorUrl: string;
    rpcUrl: string;
  };
  updatedAtMs: number;
}

export interface VariantBrandInfo {
  id: string;
  name: string;
  shortMark: string;
  tagline: string;
  description: string;
  defaultFeed: string;
}

export interface ServiceHealthResponse {
  ok: boolean;
  service: "nanofetch-service";
  runtime: "cloudflare-worker" | "node-dev";
  sandbox?: boolean;
  brand?: VariantBrandInfo;
  storage: {
    kind: "d1-r2" | "memory";
    d1Ready: boolean;
    r2Ready: boolean;
  };
  prover: {
    fleetState?: "unknown" | "stopped" | "starting" | "ready" | "stopping";
    configured: boolean;
    reachable: boolean;
    version?: number;
    activeJobs?: number;
    zkEnabled?: boolean;
    profileId?: string;
    supportedEvidenceKinds: string[];
    error?: string;
  };
  verifier: {
    reachable: boolean;
    error?: string;
  };
  cacheAdapter: {
    name: string;
    activeEntries: number;
  };
  measurements: ReleaseMeasurements["Measurements"];
  pricing: Record<string, string>;
  auth?: {
    apiKeyEnabled: boolean;
    x402Enabled: boolean;
    x402PriceUsd: string;
    mppEnabled: boolean;
    mppPriceUsd: string;
    paymentsConfigured: boolean;
    demoKeyEnabled: boolean;
    allowInlinePolicies: boolean;
    paymentNetwork: PaymentNetworkSpec;
    adminAuthEnabled: boolean;
  };
  contracts?: {
    chainId: number;
    verifierAddress?: string;
  };
}

export interface PolicyCatalogEntry {
  name: string;
  venue: string;
  market: string;
  pair: string;
  priceType: string;
  description?: string;
  enabled?: boolean;
  source?: "bundled" | "custom";
  feedId: string;
  policyHash: string;
  requestHash: string;
  method: "GET" | "POST";
  url: string;
  timeMode: "fetch" | "event";
  output: OutputField[];
  policy: FeedPolicy;
}

export interface ObserveGatewayRequest {
  feed?: string;
  policy?: FeedPolicy;
  expectedPolicyHash?: string;
  evidenceKind?: string;
  caDate?: string;
  expectedCaHash?: string;
  challenge?: string;
}

export interface ObserveGatewayResponse {
  jobId: string;
  observationId: string;
  feedName: string | null;
  evidenceKind: string;
  profileId: string | null;
  protocolVersion: number;
  observedAtMs?: number;
  header: PayloadHeader;
  decoded: Record<string, unknown>;
  formatted: Record<string, DecodedOutputValue>;
  commitments: {
    feedId: string;
    policyHash: string;
    requestHash: string;
    caBundleHash: string;
    observationDigest: string;
    challenge: string;
  };
  evidence: ProverObserveEnvelope;
  evmCalldata?: string;
  receipt: PaymentReceiptSummary | null;
  steps: JobStep[];
  timings: {
    totalMs: number;
    proverMs: number;
  };
  cachedPurchase?: boolean;
}

export interface VerifyCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface VerifyRequest {
  feed?: string;
  policy?: FeedPolicy;
  evidence: ProverObserveEnvelope;
  expectedPolicyHash?: string;
  expectedCaHash?: string;
  expectedChallenge: string;
}

export interface VerifyResponse {
  ok: boolean;
  checks: VerifyCheck[];
  decoded?: DecodedObservation;
  error?: string;
}
