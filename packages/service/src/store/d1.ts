import type { D1Database, R2Bucket } from "@cloudflare/workers-types";
import type {
  ApiKeyRecord, CacheEntryMeta, FeedPolicy, GatewayRuntimeSettings, JobRecord, ManagedPolicyRecord,
  ObservationDetail, ObservationSummary, PurchaseRecord,
} from "../types.ts";
import type { ApiKeyUpdate, CacheBlob, ObservationFilter, ServiceStore, StoreHealth } from "./interface.ts";
import { deserializeArchivePayload, observationPage, observationR2Key, serializeArchivePayload } from "./interface.ts";
import { R2BlobStore } from "./r2.ts";

type ApiKeyRow = Omit<ApiKeyRecord, "disabled"> & { disabled: number };
type JobRow = Omit<JobRecord, "steps" | "error"> & { stepsJson: string; errorJson: string | null };
type ObservationRow = Omit<ObservationSummary, "decoded" | "receipt"> & {
  decodedJson: string;
  receiptJson: string | null;
  r2Key: string;
};
type PurchaseRow = Omit<PurchaseRecord, "receipt"> & { receiptJson: string | null };
type CacheRow = Omit<CacheEntryMeta, "meta"> & { metaJson: string };
type ManagedPolicyRow = {
  name: string;
  policyJson: string;
  policyHash: string;
  requestHash: string;
  feedId: string;
  enabled: number;
  source: string;
  updatedAtMs: number;
};

const REQUIRED_CORE_TABLES = ["api_keys", "jobs", "observations", "purchases", "prover_cache"] as const;

function isMissingTableError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /no such table/i.test(msg);
}

function jsonOrNull(value: object | null): string | null {
  return value === null ? null : JSON.stringify(value);
}

function parseOrNull<T>(value: string | null): T | null {
  return value === null ? null : JSON.parse(value);
}

function toObservationSummary(row: ObservationRow): ObservationSummary {
  const { decodedJson, receiptJson, r2Key: _r2Key, ...fields } = row;
  return { ...fields, decoded: JSON.parse(decodedJson), receipt: parseOrNull(receiptJson) };
}

export class D1R2Store implements ServiceStore {
  private readonly db: D1Database;
  private readonly blobs: R2BlobStore;

  constructor(db: D1Database, bucket: R2Bucket) {
    this.db = db;
    this.blobs = new R2BlobStore(bucket);
  }

  async seedApiKey(key: ApiKeyRecord): Promise<void> {
    await this.db.prepare(`
      INSERT INTO api_keys (key_hash, label, quota_limit, quota_used, disabled, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(key_hash) DO NOTHING
    `).bind(key.keyHash, key.label, key.quotaLimit, key.quotaUsed, Number(key.disabled), key.createdAtMs).run();
  }

  async getApiKeyByHash(keyHash: string): Promise<ApiKeyRecord | null> {
    const row = await this.db.prepare(`
      SELECT key_hash AS keyHash, label, quota_limit AS quotaLimit, quota_used AS quotaUsed, disabled,
        created_at_ms AS createdAtMs FROM api_keys WHERE key_hash = ?
    `).bind(keyHash).first<ApiKeyRow>();
    return row && { ...row, disabled: row.disabled !== 0 };
  }

  async listApiKeys(): Promise<ApiKeyRecord[]> {
    const { results } = await this.db.prepare(`
      SELECT key_hash AS keyHash, label, quota_limit AS quotaLimit, quota_used AS quotaUsed, disabled,
        created_at_ms AS createdAtMs FROM api_keys ORDER BY created_at_ms DESC, key_hash ASC
    `).bind().all<ApiKeyRow>();
    return results.map((row) => ({ ...row, disabled: row.disabled !== 0 }));
  }

  async updateApiKey(keyHash: string, patch: ApiKeyUpdate): Promise<ApiKeyRecord | null> {
    const existing = await this.getApiKeyByHash(keyHash);
    if (!existing) return null;
    const label = patch.label ?? existing.label;
    const quotaLimit = patch.quotaLimit ?? existing.quotaLimit;
    const disabled = patch.disabled ?? existing.disabled;
    await this.db.prepare(`
      UPDATE api_keys SET label = ?, quota_limit = ?, disabled = ? WHERE key_hash = ?
    `).bind(label, quotaLimit, Number(disabled), keyHash).run();
    return { ...existing, label, quotaLimit, disabled };
  }

  async deleteApiKey(keyHash: string): Promise<boolean> {
    const res = await this.db.prepare("DELETE FROM api_keys WHERE key_hash = ?").bind(keyHash).run();
    return (res.meta?.changes ?? 0) > 0;
  }

  async listManagedPolicies(): Promise<ManagedPolicyRecord[]> {
    try {
      const { results } = await this.db.prepare(`
        SELECT name, policy_json AS policyJson, policy_hash AS policyHash, request_hash AS requestHash,
          feed_id AS feedId, enabled, source, updated_at_ms AS updatedAtMs
        FROM gateway_policies ORDER BY name ASC
      `).bind().all<ManagedPolicyRow>();
      return results.map((row) => ({
        name: row.name,
        policy: JSON.parse(row.policyJson) as FeedPolicy,
        policyHash: row.policyHash,
        requestHash: row.requestHash,
        feedId: row.feedId,
        enabled: row.enabled !== 0,
        source: row.source === "bundled" ? "bundled" : "custom",
        updatedAtMs: row.updatedAtMs,
      }));
    } catch (error) {
      if (isMissingTableError(error)) return [];
      throw error;
    }
  }

  async getManagedPolicy(name: string): Promise<ManagedPolicyRecord | null> {
    try {
      const row = await this.db.prepare(`
        SELECT name, policy_json AS policyJson, policy_hash AS policyHash, request_hash AS requestHash,
          feed_id AS feedId, enabled, source, updated_at_ms AS updatedAtMs
        FROM gateway_policies WHERE name = ?
      `).bind(name).first<ManagedPolicyRow>();
      if (!row) return null;
      return {
        name: row.name,
        policy: JSON.parse(row.policyJson) as FeedPolicy,
        policyHash: row.policyHash,
        requestHash: row.requestHash,
        feedId: row.feedId,
        enabled: row.enabled !== 0,
        source: row.source === "bundled" ? "bundled" : "custom",
        updatedAtMs: row.updatedAtMs,
      };
    } catch (error) {
      if (isMissingTableError(error)) return null;
      throw error;
    }
  }

  async upsertManagedPolicy(record: ManagedPolicyRecord): Promise<void> {
    await this.db.prepare(`
      INSERT INTO gateway_policies (
        name, policy_json, policy_hash, request_hash, feed_id, enabled, source, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        policy_json = excluded.policy_json, policy_hash = excluded.policy_hash,
        request_hash = excluded.request_hash, feed_id = excluded.feed_id,
        enabled = excluded.enabled, source = excluded.source, updated_at_ms = excluded.updated_at_ms
    `).bind(
      record.name, JSON.stringify(record.policy), record.policyHash, record.requestHash,
      record.feedId, Number(record.enabled), record.source, record.updatedAtMs,
    ).run();
  }

  async deleteManagedPolicy(name: string): Promise<boolean> {
    const res = await this.db.prepare("DELETE FROM gateway_policies WHERE name = ?").bind(name).run();
    return (res.meta?.changes ?? 0) > 0;
  }

  async getGatewaySettings(): Promise<GatewayRuntimeSettings | null> {
    try {
      const row = await this.db.prepare(
        "SELECT settings_json AS settingsJson FROM gateway_settings WHERE id = 1",
      ).bind().first<{ settingsJson: string }>();
      return row ? (JSON.parse(row.settingsJson) as GatewayRuntimeSettings) : null;
    } catch (error) {
      if (isMissingTableError(error)) return null;
      throw error;
    }
  }

  async saveGatewaySettings(settings: GatewayRuntimeSettings): Promise<void> {
    await this.db.prepare(`
      INSERT INTO gateway_settings (id, settings_json, updated_at_ms) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET settings_json = excluded.settings_json, updated_at_ms = excluded.updated_at_ms
    `).bind(JSON.stringify(settings), settings.updatedAtMs).run();
  }

  async consumeApiKeyQuota(keyHash: string): Promise<number | null> {
    return this.db.prepare(`
      UPDATE api_keys SET quota_used = quota_used + 1
      WHERE key_hash = ? AND disabled = 0 AND quota_used < quota_limit
      RETURNING quota_limit - quota_used AS remaining
    `).bind(keyHash).first<number>("remaining");
  }

  async completeApiKeyObservation(keyHash: string, detail: ObservationDetail): Promise<number | null> {
    if (!detail.receipt) throw new Error("Receipt is required when completing an API key observation");
    const r2Key = observationR2Key(detail.observationId);
    await this.blobs.putJson(r2Key, serializeArchivePayload(detail));
    const insertObs = this.db.prepare(`
      INSERT INTO observations (
        observation_id, feed_name, feed_id, policy_hash, request_hash, ca_bundle_hash, observed_at_ms,
        source_timestamp_ms, evidence_kind, profile_id, protocol_version, decoded_json, r2_key,
        receipt_json, created_at_ms
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM api_keys WHERE key_hash = ? AND disabled = 0 AND quota_used < quota_limit
      )
      ON CONFLICT(observation_id) DO UPDATE SET
        feed_name = excluded.feed_name, feed_id = excluded.feed_id, policy_hash = excluded.policy_hash,
        request_hash = excluded.request_hash, ca_bundle_hash = excluded.ca_bundle_hash,
        observed_at_ms = excluded.observed_at_ms, source_timestamp_ms = excluded.source_timestamp_ms,
        evidence_kind = excluded.evidence_kind, profile_id = excluded.profile_id,
        protocol_version = excluded.protocol_version, decoded_json = excluded.decoded_json,
        r2_key = excluded.r2_key, receipt_json = excluded.receipt_json
    `).bind(
      detail.observationId, detail.feedName, detail.feedId, detail.policyHash, detail.requestHash,
      detail.caBundleHash, detail.observedAtMs, detail.sourceTimestampMs, detail.evidenceKind,
      detail.profileId, detail.protocolVersion, JSON.stringify(detail.decoded), r2Key,
      jsonOrNull(detail.receipt), detail.createdAtMs,
      keyHash,
    );
    const updateQuota = this.db.prepare(`
      UPDATE api_keys SET quota_used = quota_used + 1
      WHERE key_hash = ? AND disabled = 0 AND quota_used < quota_limit
      RETURNING quota_limit - quota_used AS remaining
    `).bind(keyHash);
    let quotaResult;
    try {
      [, quotaResult] = await this.db.batch<{ remaining: number }>([insertObs, updateQuota]);
    } catch (error) {
      await this.blobs.remove(r2Key).catch(() => {});
      throw error;
    }
    const remaining = quotaResult?.results?.[0]?.remaining;
    if (typeof remaining !== "number") {
      await this.blobs.remove(r2Key).catch(() => {});
      return null;
    }
    return remaining;
  }

  async createJob(job: JobRecord): Promise<void> {
    await this.db.prepare(`
      INSERT INTO jobs (
        job_id, feed_name, policy_hash, evidence_kind, auth_mode, status, steps_json,
        observation_id, error_json, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      job.jobId, job.feedName, job.policyHash, job.evidenceKind, job.authMode, job.status,
      JSON.stringify(job.steps), job.observationId, jsonOrNull(job.error), job.createdAtMs, job.updatedAtMs,
    ).run();
  }

  async updateJob(job: JobRecord): Promise<void> {
    await this.db.prepare(`
      UPDATE jobs SET feed_name = ?, policy_hash = ?, evidence_kind = ?, auth_mode = ?,
        status = ?, steps_json = ?, observation_id = ?, error_json = ?, updated_at_ms = ?
      WHERE job_id = ?
    `).bind(
      job.feedName, job.policyHash, job.evidenceKind, job.authMode, job.status, JSON.stringify(job.steps),
      job.observationId, jsonOrNull(job.error), job.updatedAtMs, job.jobId,
    ).run();
  }

  async getJob(jobId: string): Promise<JobRecord | null> {
    const row = await this.db.prepare(`
      SELECT job_id AS jobId, feed_name AS feedName, policy_hash AS policyHash, evidence_kind AS evidenceKind,
        auth_mode AS authMode, status, steps_json AS stepsJson, observation_id AS observationId, error_json AS errorJson,
        created_at_ms AS createdAtMs, updated_at_ms AS updatedAtMs FROM jobs WHERE job_id = ?
    `).bind(jobId).first<JobRow>();
    if (!row) return null;
    const { stepsJson, errorJson, ...fields } = row;
    return { ...fields, steps: JSON.parse(stepsJson), error: parseOrNull(errorJson) };
  }

  async saveObservation(detail: ObservationDetail): Promise<void> {
    const r2Key = observationR2Key(detail.observationId);
    const existed = (await this.db.prepare("SELECT 1 AS present FROM observations WHERE observation_id = ? LIMIT 1")
      .bind(detail.observationId).first<number>("present")) === 1;
    await this.blobs.putJson(r2Key, serializeArchivePayload(detail));
    try {
      await this.db.prepare(`
        INSERT INTO observations (
          observation_id, feed_name, feed_id, policy_hash, request_hash, ca_bundle_hash, observed_at_ms,
          source_timestamp_ms, evidence_kind, profile_id, protocol_version, decoded_json, r2_key,
          receipt_json, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(observation_id) DO UPDATE SET
          feed_name = excluded.feed_name, feed_id = excluded.feed_id, policy_hash = excluded.policy_hash,
          request_hash = excluded.request_hash, ca_bundle_hash = excluded.ca_bundle_hash,
          observed_at_ms = excluded.observed_at_ms, source_timestamp_ms = excluded.source_timestamp_ms,
          evidence_kind = excluded.evidence_kind, profile_id = excluded.profile_id,
          protocol_version = excluded.protocol_version, decoded_json = excluded.decoded_json,
          r2_key = excluded.r2_key, receipt_json = excluded.receipt_json
      `).bind(
        detail.observationId, detail.feedName, detail.feedId, detail.policyHash, detail.requestHash,
        detail.caBundleHash, detail.observedAtMs, detail.sourceTimestampMs, detail.evidenceKind,
        detail.profileId, detail.protocolVersion, JSON.stringify(detail.decoded), r2Key,
        jsonOrNull(detail.receipt), detail.createdAtMs,
      ).run();
    } catch (error) {
      if (!existed) await this.blobs.remove(r2Key).catch(() => {});
      throw error;
    }
  }

  async listObservations(filter: ObservationFilter = {}): Promise<ObservationSummary[]> {
    const { limit, offset } = observationPage(filter);
    const settledOnly = filter.settledOnly ? 1 : 0;
    const { results } = await this.db.prepare(`
      SELECT observation_id AS observationId, feed_name AS feedName, feed_id AS feedId, policy_hash AS policyHash,
        request_hash AS requestHash, ca_bundle_hash AS caBundleHash, observed_at_ms AS observedAtMs,
        source_timestamp_ms AS sourceTimestampMs, evidence_kind AS evidenceKind, profile_id AS profileId,
        protocol_version AS protocolVersion, decoded_json AS decodedJson, r2_key AS r2Key, receipt_json AS receiptJson,
        created_at_ms AS createdAtMs FROM observations
      WHERE (?1 IS NULL OR feed_name = ?1) AND (?2 IS NULL OR evidence_kind = ?2)
        AND (?3 = 0 OR receipt_json IS NOT NULL)
      ORDER BY observed_at_ms DESC, observation_id ASC LIMIT ?4 OFFSET ?5
    `).bind(filter.feedName ?? null, filter.evidenceKind ?? null, settledOnly, limit, offset).all<ObservationRow>();
    return results.map(toObservationSummary);
  }

  async getObservation(id: string): Promise<ObservationDetail | null> {
    const row = await this.db.prepare(`
      SELECT observation_id AS observationId, feed_name AS feedName, feed_id AS feedId, policy_hash AS policyHash,
        request_hash AS requestHash, ca_bundle_hash AS caBundleHash, observed_at_ms AS observedAtMs,
        source_timestamp_ms AS sourceTimestampMs, evidence_kind AS evidenceKind, profile_id AS profileId,
        protocol_version AS protocolVersion, decoded_json AS decodedJson, r2_key AS r2Key, receipt_json AS receiptJson,
        created_at_ms AS createdAtMs FROM observations WHERE observation_id = ?
    `).bind(id).first<ObservationRow>();
    if (!row) return null;
    const raw = await this.blobs.getText(row.r2Key);
    if (raw === null) throw new Error(`Missing archived evidence for observation ${id}`);
    return { ...toObservationSummary(row), r2Key: row.r2Key, ...deserializeArchivePayload(raw) };
  }

  async upsertPurchase(purchase: PurchaseRecord): Promise<void> {
    await this.db.prepare(`
      INSERT INTO purchases (
        purchase_id, payer, protocol, amount, asset, tx_hash, receipt_json, observation_id, status, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(purchase_id) DO UPDATE SET payer = excluded.payer, protocol = excluded.protocol,
        amount = excluded.amount, asset = excluded.asset, tx_hash = excluded.tx_hash,
        receipt_json = excluded.receipt_json, observation_id = excluded.observation_id, status = excluded.status
    `).bind(
      purchase.purchaseId, purchase.payer, purchase.protocol, purchase.amount, purchase.asset, purchase.txHash,
      jsonOrNull(purchase.receipt), purchase.observationId, purchase.status, purchase.createdAtMs,
    ).run();
  }

  async recordSettledPurchase(purchase: PurchaseRecord, detail: ObservationDetail): Promise<void> {
    if (purchase.status !== "settled" || !detail.receipt) {
      throw new Error("recordSettledPurchase requires a settled purchase and receipt");
    }
    const upsertPurchase = this.db.prepare(`
      INSERT INTO purchases (
        purchase_id, payer, protocol, amount, asset, tx_hash, receipt_json, observation_id, status, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(purchase_id) DO UPDATE SET payer = excluded.payer, protocol = excluded.protocol,
        amount = excluded.amount, asset = excluded.asset, tx_hash = excluded.tx_hash,
        receipt_json = excluded.receipt_json, observation_id = excluded.observation_id, status = excluded.status
    `).bind(
      purchase.purchaseId, purchase.payer, purchase.protocol, purchase.amount, purchase.asset, purchase.txHash,
      jsonOrNull(purchase.receipt), purchase.observationId, purchase.status, purchase.createdAtMs,
    );
    const updateObs = this.db.prepare("UPDATE observations SET receipt_json = ? WHERE observation_id = ?")
      .bind(jsonOrNull(detail.receipt), detail.observationId);
    await this.db.batch([upsertPurchase, updateObs]);
  }

  async getPurchase(purchaseId: string): Promise<PurchaseRecord | null> {
    const row = await this.db.prepare(`
      SELECT purchase_id AS purchaseId, payer, protocol, amount, asset, tx_hash AS txHash, receipt_json AS receiptJson,
        observation_id AS observationId, status, created_at_ms AS createdAtMs FROM purchases WHERE purchase_id = ?
    `).bind(purchaseId).first<PurchaseRow>();
    if (!row) return null;
    const { receiptJson, ...fields } = row;
    return { ...fields, receipt: parseOrNull(receiptJson) };
  }

  async listCacheEntries(profileId?: string, nowMs = Date.now()): Promise<CacheEntryMeta[]> {
    const { results } = await this.db.prepare(`
      SELECT profile_id AS profileId, cache_key AS cacheKey, valid_until_ms AS validUntilMs,
        r2_key AS r2Key, meta_json AS metaJson FROM prover_cache
      WHERE (?1 IS NULL OR profile_id = ?1) AND valid_until_ms > ?2 ORDER BY profile_id, cache_key
    `).bind(profileId ?? null, nowMs).all<CacheRow>();
    return results.map(({ metaJson, ...fields }) => ({ ...fields, meta: JSON.parse(metaJson) }));
  }

  async upsertCacheEntry(entry: CacheEntryMeta, blob?: CacheBlob): Promise<void> {
    if (blob !== undefined) await this.blobs.putBlob(entry.r2Key, blob);
    await this.db.prepare(`
      INSERT INTO prover_cache (profile_id, cache_key, valid_until_ms, r2_key, meta_json) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(profile_id, cache_key) DO UPDATE SET valid_until_ms = excluded.valid_until_ms,
        r2_key = excluded.r2_key, meta_json = excluded.meta_json
    `).bind(entry.profileId, entry.cacheKey, entry.validUntilMs, entry.r2Key, JSON.stringify(entry.meta)).run();
  }

  async getCacheBlob(r2Key: string): Promise<Uint8Array | null> {
    return this.blobs.getBlob(r2Key);
  }

  async pruneExpiredCache(nowMs: number): Promise<number> {
    const { results } = await this.db.prepare(`
      DELETE FROM prover_cache WHERE valid_until_ms <= ? RETURNING r2_key AS r2Key
    `).bind(nowMs).all<{ r2Key: string }>();
    for (const key of new Set(results.map(({ r2Key }) => r2Key))) {
      const referenced = await this.db.prepare("SELECT 1 AS present FROM prover_cache WHERE r2_key = ? LIMIT 1")
        .bind(key).first<number>("present");
      if (referenced === null) await this.blobs.remove(key);
    }
    return results.length;
  }

  async healthCheck(): Promise<StoreHealth> {
    const [d1, r2] = await Promise.allSettled([
      this.db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('api_keys','jobs','observations','purchases','prover_cache')",
      ).bind().all<{ name: string }>(),
      this.blobs.checkReady(),
    ]);
    const tables = d1.status === "fulfilled" ? new Set(d1.value.results.map((r) => r.name)) : new Set<string>();
    const d1Ready = REQUIRED_CORE_TABLES.every((t) => tables.has(t));
    return { d1Ready, r2Ready: r2.status === "fulfilled" && r2.value };
  }
}
