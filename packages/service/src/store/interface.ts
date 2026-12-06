import type {
  ApiKeyRecord, CacheEntryMeta, FeedPolicy, GatewayRuntimeSettings, JobRecord, ManagedPolicyRecord,
  ObservationDetail, ObservationSummary, ProverObserveEnvelope, PurchaseRecord,
} from "../types.ts";

export interface ObservationFilter {
  feedName?: string;
  evidenceKind?: string;
  settledOnly?: boolean;
  limit?: number;
  offset?: number;
}

export type CacheBlob = string | ArrayBuffer | Uint8Array;
export type StoreHealth = { d1Ready: boolean; r2Ready: boolean };

export interface ApiKeyUpdate {
  label?: string;
  quotaLimit?: number;
  disabled?: boolean;
}

export interface ServiceStore {
  seedApiKey(key: ApiKeyRecord): Promise<void>;
  getApiKeyByHash(keyHash: string): Promise<ApiKeyRecord | null>;
  listApiKeys(): Promise<ApiKeyRecord[]>;
  updateApiKey(keyHash: string, patch: ApiKeyUpdate): Promise<ApiKeyRecord | null>;
  deleteApiKey(keyHash: string): Promise<boolean>;
  consumeApiKeyQuota(keyHash: string): Promise<number | null>;
  completeApiKeyObservation(keyHash: string, detail: ObservationDetail): Promise<number | null>;

  listManagedPolicies(): Promise<ManagedPolicyRecord[]>;
  getManagedPolicy(name: string): Promise<ManagedPolicyRecord | null>;
  upsertManagedPolicy(policy: ManagedPolicyRecord): Promise<void>;
  deleteManagedPolicy(name: string): Promise<boolean>;

  getGatewaySettings(): Promise<GatewayRuntimeSettings | null>;
  saveGatewaySettings(settings: GatewayRuntimeSettings): Promise<void>;

  createJob(job: JobRecord): Promise<void>;
  updateJob(job: JobRecord): Promise<void>;
  getJob(jobId: string): Promise<JobRecord | null>;

  saveObservation(detail: ObservationDetail): Promise<void>;
  listObservations(filter?: ObservationFilter): Promise<ObservationSummary[]>;
  getObservation(id: string): Promise<ObservationDetail | null>;

  getPurchase(purchaseId: string): Promise<PurchaseRecord | null>;
  upsertPurchase(purchase: PurchaseRecord): Promise<void>;
  recordSettledPurchase(purchase: PurchaseRecord, detail: ObservationDetail): Promise<void>;

  listCacheEntries(profileId?: string, nowMs?: number): Promise<CacheEntryMeta[]>;
  upsertCacheEntry(entry: CacheEntryMeta, blob?: CacheBlob): Promise<void>;
  getCacheBlob(r2Key: string): Promise<Uint8Array | null>;
  pruneExpiredCache(nowMs: number): Promise<number>;

  healthCheck(): Promise<StoreHealth>;
}

export interface StoredArchiveRecord {
  schemaVersion: 1;
  evidence: ProverObserveEnvelope;
  policy?: FeedPolicy;
}

export function serializeArchivePayload(detail: Pick<ObservationDetail, "evidence" | "policy">): StoredArchiveRecord {
  return {
    schemaVersion: 1,
    evidence: detail.evidence,
    ...(detail.policy === undefined ? {} : { policy: detail.policy }),
  };
}

export function deserializeArchivePayload(
  raw: string,
): { evidence: ProverObserveEnvelope; policy?: FeedPolicy } {
  const parsed: unknown = JSON.parse(raw);
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !("schemaVersion" in parsed) ||
    parsed.schemaVersion !== 1 ||
    !("evidence" in parsed) ||
    parsed.evidence === null ||
    typeof parsed.evidence !== "object" ||
    Array.isArray(parsed.evidence)
  ) {
    throw new TypeError("Invalid archived evidence envelope");
  }
  const record = parsed as StoredArchiveRecord;
  return {
    evidence: record.evidence,
    ...(record.policy === undefined ? {} : { policy: record.policy }),
  };
}

export function observationR2Key(id: string): string {
  return `observations/${id}.json`;
}

export function observationPage(filter: ObservationFilter): { limit: number; offset: number } {
  const limit = filter.limit ?? 50;
  const offset = filter.offset ?? 0;
  if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError("Observation limit and offset must be non-negative safe integers");
  }
  return { limit, offset };
}
