import type {
  ApiKeyRecord, CacheEntryMeta, GatewayRuntimeSettings, JobRecord, ManagedPolicyRecord,
  ObservationDetail, ObservationSummary, PurchaseRecord,
} from "../types.ts";
import type { ApiKeyUpdate, CacheBlob, ObservationFilter, ServiceStore, StoreHealth } from "./interface.ts";
import { deserializeArchivePayload, observationPage, observationR2Key, serializeArchivePayload } from "./interface.ts";

function read<K, V>(map: Map<K, V>, key: K): V | null {
  const value = map.get(key);
  return value === undefined ? null : structuredClone(value);
}

function compareKeys(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export class MemoryStore implements ServiceStore {
  private readonly keys = new Map<string, ApiKeyRecord>();
  private readonly managedPolicies = new Map<string, ManagedPolicyRecord>();
  private settings: GatewayRuntimeSettings | null = null;
  private readonly jobs = new Map<string, JobRecord>();
  private readonly observations = new Map<string, Omit<ObservationDetail, "evidence">>();
  private readonly evidence = new Map<string, string>();
  private readonly purchases = new Map<string, PurchaseRecord>();
  private readonly cache = new Map<string, CacheEntryMeta>();
  private readonly cacheBlobs = new Map<string, Uint8Array>();

  async seedApiKey(key: ApiKeyRecord): Promise<void> {
    if (!this.keys.has(key.keyHash)) this.keys.set(key.keyHash, structuredClone(key));
  }

  async getApiKeyByHash(keyHash: string): Promise<ApiKeyRecord | null> {
    return read(this.keys, keyHash);
  }

  async listApiKeys(): Promise<ApiKeyRecord[]> {
    return [...this.keys.values()]
      .sort((a, b) => b.createdAtMs - a.createdAtMs || compareKeys(a.keyHash, b.keyHash))
      .map((item) => structuredClone(item));
  }

  async updateApiKey(keyHash: string, patch: ApiKeyUpdate): Promise<ApiKeyRecord | null> {
    const existing = this.keys.get(keyHash);
    if (!existing) return null;
    if (patch.label !== undefined) existing.label = patch.label;
    if (patch.quotaLimit !== undefined) existing.quotaLimit = patch.quotaLimit;
    if (patch.disabled !== undefined) existing.disabled = patch.disabled;
    return structuredClone(existing);
  }

  async deleteApiKey(keyHash: string): Promise<boolean> {
    return this.keys.delete(keyHash);
  }

  async listManagedPolicies(): Promise<ManagedPolicyRecord[]> {
    return [...this.managedPolicies.values()]
      .sort((a, b) => compareKeys(a.name, b.name))
      .map((item) => structuredClone(item));
  }

  async getManagedPolicy(name: string): Promise<ManagedPolicyRecord | null> {
    return read(this.managedPolicies, name);
  }

  async upsertManagedPolicy(policy: ManagedPolicyRecord): Promise<void> {
    this.managedPolicies.set(policy.name, structuredClone(policy));
  }

  async deleteManagedPolicy(name: string): Promise<boolean> {
    return this.managedPolicies.delete(name);
  }

  async getGatewaySettings(): Promise<GatewayRuntimeSettings | null> {
    return this.settings ? structuredClone(this.settings) : null;
  }

  async saveGatewaySettings(settings: GatewayRuntimeSettings): Promise<void> {
    this.settings = structuredClone(settings);
  }

  async consumeApiKeyQuota(keyHash: string): Promise<number | null> {
    const key = this.keys.get(keyHash);
    if (!key || key.disabled || key.quotaUsed >= key.quotaLimit) return null;
    return key.quotaLimit - ++key.quotaUsed;
  }

  async completeApiKeyObservation(keyHash: string, detail: ObservationDetail): Promise<number | null> {
    if (!detail.receipt) throw new Error("Receipt is required when completing an API key observation");
    const key = this.keys.get(keyHash);
    if (!key || key.disabled || key.quotaUsed >= key.quotaLimit) return null;
    this.saveObservationSync(detail);
    return key.quotaLimit - ++key.quotaUsed;
  }

  async createJob(job: JobRecord): Promise<void> {
    if (this.jobs.has(job.jobId)) throw new Error(`Job ${job.jobId} already exists`);
    this.jobs.set(job.jobId, structuredClone(job));
  }

  async updateJob(job: JobRecord): Promise<void> {
    const previous = this.jobs.get(job.jobId);
    if (previous) this.jobs.set(job.jobId, structuredClone({ ...job, createdAtMs: previous.createdAtMs }));
  }

  async getJob(jobId: string): Promise<JobRecord | null> {
    return read(this.jobs, jobId);
  }

  private saveObservationSync(detail: ObservationDetail): void {
    const { evidence, policy, ...record } = detail;
    const r2Key = observationR2Key(record.observationId);
    const previous = this.observations.get(record.observationId);
    this.evidence.set(r2Key, JSON.stringify(serializeArchivePayload({ evidence, ...(policy ? { policy } : {}) })));
    this.observations.set(record.observationId, structuredClone({
      ...record, r2Key, createdAtMs: previous?.createdAtMs ?? record.createdAtMs,
    }));
  }

  async saveObservation(detail: ObservationDetail): Promise<void> {
    this.saveObservationSync(detail);
  }

  async listObservations(filter: ObservationFilter = {}): Promise<ObservationSummary[]> {
    const { limit, offset } = observationPage(filter);
    return [...this.observations.values()]
      .filter((item) => (filter.feedName === undefined || item.feedName === filter.feedName)
        && (filter.evidenceKind === undefined || item.evidenceKind === filter.evidenceKind)
        && (!filter.settledOnly || item.receipt !== null))
      .sort((left, right) => right.observedAtMs - left.observedAtMs || compareKeys(left.observationId, right.observationId))
      .slice(offset, offset + limit)
      .map(({ r2Key: _r2Key, ...summary }) => structuredClone(summary));
  }

  async getObservation(id: string): Promise<ObservationDetail | null> {
    const record = read(this.observations, id);
    if (!record) return null;
    const rawEvidence = this.evidence.get(record.r2Key);
    if (rawEvidence === undefined) throw new Error(`Missing archived evidence for observation ${id}`);
    return { ...record, ...deserializeArchivePayload(rawEvidence) };
  }

  async getPurchase(purchaseId: string): Promise<PurchaseRecord | null> {
    return read(this.purchases, purchaseId);
  }

  async upsertPurchase(purchase: PurchaseRecord): Promise<void> {
    const previous = this.purchases.get(purchase.purchaseId);
    const createdAtMs = purchase.status === "reserved"
      ? purchase.createdAtMs
      : previous?.createdAtMs ?? purchase.createdAtMs;
    this.purchases.set(purchase.purchaseId, structuredClone({
      ...purchase, createdAtMs,
    }));
  }

  async recordSettledPurchase(purchase: PurchaseRecord, detail: ObservationDetail): Promise<void> {
    if (purchase.status !== "settled" || !detail.receipt) {
      throw new Error("recordSettledPurchase requires a settled purchase and receipt");
    }
    const existing = this.observations.get(detail.observationId);
    if (!existing) throw new Error(`Missing archived observation ${detail.observationId}`);
    await this.upsertPurchase(purchase);
    existing.receipt = structuredClone(detail.receipt);
  }

  async listCacheEntries(profileId?: string, nowMs = Date.now()): Promise<CacheEntryMeta[]> {
    return [...this.cache.values()]
      .filter((entry) => (profileId === undefined || entry.profileId === profileId) && entry.validUntilMs > nowMs)
      .sort((left, right) => compareKeys(left.profileId, right.profileId) || compareKeys(left.cacheKey, right.cacheKey))
      .map((entry) => structuredClone(entry));
  }

  async upsertCacheEntry(entry: CacheEntryMeta, blob?: CacheBlob): Promise<void> {
    if (blob !== undefined) {
      const bytes = typeof blob === "string" ? new TextEncoder().encode(blob) : new Uint8Array(blob);
      this.cacheBlobs.set(entry.r2Key, bytes.slice());
    }
    this.cache.set(JSON.stringify([entry.profileId, entry.cacheKey]), structuredClone(entry));
  }

  async getCacheBlob(r2Key: string): Promise<Uint8Array | null> {
    return this.cacheBlobs.get(r2Key)?.slice() ?? null;
  }

  async pruneExpiredCache(nowMs: number): Promise<number> {
    let removed = 0;
    const expiredBlobs = new Set<string>();
    for (const [key, entry] of this.cache) {
      if (entry.validUntilMs > nowMs) continue;
      this.cache.delete(key);
      expiredBlobs.add(entry.r2Key);
      removed++;
    }
    for (const entry of this.cache.values()) expiredBlobs.delete(entry.r2Key);
    for (const key of expiredBlobs) this.cacheBlobs.delete(key);
    return removed;
  }

  async healthCheck(): Promise<StoreHealth> {
    return { d1Ready: true, r2Ready: true };
  }
}
