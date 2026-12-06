import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { D1Database, R2Bucket } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";

import { D1R2Store, MemoryStore } from "../src/store/index.ts";
import type { ServiceStore } from "../src/store/index.ts";
import type { ApiKeyRecord, JobRecord, ObservationDetail, PurchaseRecord } from "../src/types.ts";

import { zkFixture } from "./proof-fixture.ts";
import { PROFILE_ID, ZK_EVIDENCE } from "../src/protocol/statement.ts";

const migration = readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8");

function sqliteD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(migration);
  sqlite.exec(readFileSync(new URL("../migrations/0003_remove_proof_cache.sql", import.meta.url), "utf8"));
  const calls: { query: string; bindings: unknown[] }[] = [];
  const db = {
    prepare(query: string) {
      const stmt = sqlite.prepare(query);
      return {
        bind(...bindArgs: unknown[]) {
          calls.push({ query, bindings: bindArgs });
          const args = bindArgs.map((value) => {
            if (value === null || typeof value === "number" || typeof value === "string") return value;
            throw new TypeError("Unsupported SQLite binding");
          });
          return {
            async first(colName?: string) {
              const row = stmt.get(...args);
              return row === undefined ? null : colName ? row[colName] : row;
            },
            async all() { return { results: stmt.all(...args), success: true }; },
            async run() { return { meta: stmt.run(...args), success: true }; },
          };
        },
      };
    },
    async batch(statements: { all(): Promise<{ results: unknown[]; success: boolean }> }[]) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = [];
        for (const stmt of statements) results.push(await stmt.all());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
  return { db, calls, sqlite };
}

function mockR2() {
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  const loads: string[] = [];
  const r2 = {
    async put(key: string, blob: string | ArrayBuffer | Uint8Array) {
      const bytes = typeof blob === "string" ? new TextEncoder().encode(blob) : new Uint8Array(blob).slice();
      objects.set(key, bytes);
    },
    async get(key: string) {
      loads.push(key);
      const bytes = objects.get(key);
      return bytes ? {
        async text() { return new TextDecoder().decode(bytes); },
        async arrayBuffer() { return bytes.slice().buffer; },
      } : null;
    },
    async delete(key: string) { objects.delete(key); },
    async list() { return { objects: [], truncated: false }; },
  } as unknown as R2Bucket;
  return { r2, objects, loads };
}

const key: ApiKeyRecord = {
  keyHash: "key ' with ? characters", label: "test", quotaLimit: 2, quotaUsed: 0, disabled: false, createdAtMs: 1,
};
const job: JobRecord = {
  jobId: "job", authMode: "api-key", feedName: "example-price", policyHash: null, evidenceKind: "raw-nitro-v2",
  status: "running", steps: [{ name: "auth_checked", label: "Check key", status: "ok" }],
  observationId: null, error: null, createdAtMs: 1, updatedAtMs: 1,
};
const purchase: PurchaseRecord = {
  purchaseId: "purchase", protocol: "x402", amount: "0.1", asset: "USDC", payer: "payer",
  txHash: null, receipt: null, observationId: null, status: "pending", createdAtMs: 2,
};
const observation: ObservationDetail = {
  observationId: "obs-1", feedName: "example-price", feedId: "feed", policyHash: "policy", requestHash: "request",
  caBundleHash: "ca", observedAtMs: 3, sourceTimestampMs: null, evidenceKind: ZK_EVIDENCE, profileId: PROFILE_ID,
  protocolVersion: 2, decoded: { price: "12" }, receipt: null, createdAtMs: 4, r2Key: "observations/zk-nitro-v3/obs-1.json",
  evidence: zkFixture,
};

function exerciseStore(makeStore: () => { store: ServiceStore; close?: () => void }) {
  it("checks and consumes quota atomically, without reseeding used quota", async () => {
    const { store, close } = makeStore();
    try {
      await store.seedApiKey(key);
      await store.seedApiKey({ ...key, keyHash: "disabled", disabled: true });
      const results = await Promise.all(Array.from({ length: 6 }, () => store.consumeApiKeyQuota(key.keyHash)));
      expect(results).toEqual([1, 0, null, null, null, null]);
      await store.seedApiKey(key);
      expect(await store.getApiKeyByHash(key.keyHash)).toEqual({ ...key, quotaUsed: 2 });
      expect(await store.consumeApiKeyQuota("disabled")).toBeNull();
      expect(await store.consumeApiKeyQuota("not-a-key")).toBeNull();
    } finally {
      close?.();
    }
  });

  it("updates job state and upserts a purchase by its ID", async () => {
    const { store, close } = makeStore();
    try {
      expect(await store.getJob(job.jobId)).toBeNull();
      expect(await store.getPurchase(purchase.purchaseId)).toBeNull();
      await store.createJob(job);
      expect(await store.getJob(job.jobId)).toEqual(job);
      const completed = { ...job, status: "completed", updatedAtMs: 2, observationId: observation.observationId } as const;
      await store.updateJob(completed);
      expect(await store.getJob(job.jobId)).toEqual(completed);

      await store.upsertPurchase(purchase);
      const settled: PurchaseRecord = {
        ...purchase, status: "settled", observationId: completed.observationId,
        receipt: { protocol: "x402", status: "settled", payer: "payer" },
      };
      await store.upsertPurchase(settled);
      await store.upsertPurchase(settled);
      expect(await store.getPurchase(purchase.purchaseId)).toEqual(settled);
      expect(await store.healthCheck()).toEqual({ d1Ready: true, r2Ready: true });
    } finally {
      close?.();
    }
  });

  it("lists metadata in time order and reads the full public envelope", async () => {
    const { store, close } = makeStore();
    try {
      await store.saveObservation(observation);
      await store.saveObservation({
        ...observation, observationId: "obs-2", observedAtMs: 8,
        evidenceKind: "raw-nitro-v2", evidence: { evidenceKind: "raw-nitro-v2", canonicalPayload: "AQ==" },
      });
      expect(await store.getObservation(observation.observationId)).toEqual(observation);
      expect(await store.getObservation("missing")).toBeNull();
      const summaries = await store.listObservations({ feedName: observation.feedName ?? "", limit: 1, offset: 0 });
      expect(summaries.map((summary) => summary.observationId)).toEqual(["obs-1"]);
      expect(summaries[0]).not.toHaveProperty("r2Key");
      expect(summaries[0]).not.toHaveProperty("evidence");
      expect((await store.listObservations({ evidenceKind: "raw-nitro-v2" })).map((value) => value.observationId)).toEqual([]);
      expect(await store.getObservation("obs-2")).toBeNull();
    } finally {
      close?.();
    }
  });



  it("commits API key observations + quota atomically and filters settled archive pages before LIMIT", async () => {
    const { store, close } = makeStore();
    try {
      await store.seedApiKey({ ...key, quotaLimit: 1 });
      const first: ObservationDetail = {
        ...observation, observationId: "obs-custom", feedName: null, receipt: { protocol: "api-key", status: "quota_used" },
        policy: {
          version: 1, name: "custom-price", feedId: "0".repeat(64),
          request: { method: "GET", url: "https://example.org/price" },
          output: [{ name: "price", type: "u128", scale: 8, expr: "dec($.price, 8)" }],
          time: { mode: "fetch" },
        },
      };
      expect(await store.completeApiKeyObservation(key.keyHash, first)).toBe(0);
      expect(await store.completeApiKeyObservation(key.keyHash, { ...first, decoded: { price: "13" } })).toBe(0);
      expect((await store.getObservation(first.observationId))?.decoded).toEqual(first.decoded);
      expect((await store.getApiKeyByHash(key.keyHash))?.quotaUsed).toBe(1);
      expect(await store.completeApiKeyObservation(key.keyHash, { ...first, observationId: "obs-overflow" })).toBeNull();
      expect(await store.getObservation("obs-overflow")).toBeNull();
      expect((await store.getObservation("obs-custom"))?.policy?.name).toBe("custom-price");

      // Insert 60 unsettled rows newer than obs-custom, then check settledOnly pagination finds obs-custom.
      for (let i = 0; i < 60; i++) {
        await store.saveObservation({
          ...observation, observationId: `obs-unsettled-${i}`, observedAtMs: 10_000 + i, receipt: null,
        });
      }
      expect((await store.listObservations({ settledOnly: true, limit: 10, offset: 0 })).map((r) => r.observationId))
        .toEqual(["obs-custom"]);

      await store.upsertPurchase(purchase);
      const settledObs: ObservationDetail = { ...observation, observationId: "obs-unsettled-5", receipt: null };
      const settledReceipt = { protocol: "x402" as const, status: "settled" as const, reference: "0xabc" };
      await store.recordSettledPurchase(
        { ...purchase, status: "settled", observationId: settledObs.observationId, txHash: "0xabc", receipt: settledReceipt },
        { ...settledObs, receipt: settledReceipt },
      );
      expect((await store.getObservation(settledObs.observationId))?.receipt).toEqual(settledReceipt);
    } finally {
      close?.();
    }
  });
}

describe("MemoryStore", () => {
  exerciseStore(() => ({ store: new MemoryStore() }));

  it("allocates last MemoryStore quota unit atomically under concurrency", async () => {
    const store = new MemoryStore();
    await store.seedApiKey({ ...key, quotaLimit: 1 });
    const receipt = { protocol: "api-key" as const, status: "quota_used" as const };
    const [a, b] = await Promise.all([
      store.completeApiKeyObservation(key.keyHash, { ...observation, observationId: "obs-c1", receipt }),
      store.completeApiKeyObservation(key.keyHash, { ...observation, observationId: "obs-c2", receipt }),
    ]);
    expect([a, b].filter((v) => v === 0)).toHaveLength(1);
    expect([a, b].filter((v) => v === null)).toHaveLength(1);
  });

  it("does not let callers mutate stored records", async () => {
    const store = new MemoryStore();
    await store.createJob(job);
    const first = await store.getJob(job.jobId);
    first?.steps.splice(0, 1);
    expect(await store.getJob(job.jobId)).toEqual(job);
  });
});

it("requires drained jobs and preserves purchases across the cutover", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(migration);
    db.exec("INSERT INTO purchases(purchase_id,protocol,amount,status,created_at_ms) VALUES('paid','x402','1','pending',1)");
    db.exec("INSERT INTO jobs(job_id,evidence_kind,auth_mode,status,steps_json,created_at_ms,updated_at_ms) VALUES('work','unsupported','x402','running','[]',1,1)");
    const cutover=readFileSync(new URL("../migrations/0003_remove_proof_cache.sql",import.meta.url),"utf8");
    db.exec("BEGIN");
    expect(()=>db.exec(cutover)).toThrow(/CHECK/);
    db.exec("ROLLBACK");
    db.exec("UPDATE jobs SET status='completed'");
    db.exec(cutover);
    expect(db.prepare("SELECT status FROM purchases").get()?.status).toBe("pending");
    expect(db.prepare("SELECT count(*) AS n FROM jobs").get()?.n).toBe(1);
  } finally { db.close(); }
});

describe("D1R2Store", () => {
  exerciseStore(() => {
    const { db, sqlite } = sqliteD1();
    return { store: new D1R2Store(db, mockR2().r2), close: () => sqlite.close() };
  });

  it("binds all values and writes the full evidence only to R2", async () => {
    const { db, calls, sqlite } = sqliteD1();
    const { r2, objects, loads } = mockR2();
    const store = new D1R2Store(db, r2);
    try {
      await store.seedApiKey(key);
      await store.consumeApiKeyQuota(key.keyHash);
      await store.saveObservation({ ...observation, r2Key: "caller-cannot-override" });
      const where = "wrong' OR 1 = 1 --";
      expect(await store.listObservations({ feedName: where, limit: 1, offset: 0 })).toEqual([]);
      expect(loads).toEqual([]);

      const update = calls.find(({ query }) => query.includes("UPDATE api_keys"));
      expect(update?.bindings).toEqual([key.keyHash]);
      expect(update?.query.replace(/\s+/g, " ").trim()).toBe(
        "UPDATE api_keys SET quota_used = quota_used + 1 WHERE key_hash = ? AND disabled = 0 AND quota_used < quota_limit RETURNING quota_limit - quota_used AS remaining",
      );
      expect(calls.at(-1)?.bindings).toEqual([where, null, 0, 1, 0]);
      expect(calls.every(({ query }) => !query.includes(where) && !query.includes(key.keyHash))).toBe(true);
      expect(calls.every(({ bindings }) => bindings.every((value) => typeof value !== "string" || value.length < 1024))).toBe(true);
      expect(objects.get(observation.r2Key)?.byteLength).toBeGreaterThan(512);
      expect(await store.getObservation(observation.observationId)).toEqual(observation);
      expect(loads).toEqual([observation.r2Key]);
    } finally {
      sqlite.close();
    }
  });

  it("keeps evidence available when a D1 commit cannot be confirmed", async () => {
    const { deserializeArchivePayload } = await import("../src/store/interface.ts");
    expect(() => deserializeArchivePayload(JSON.stringify({ evidenceKind: "raw-nitro-v2" }))).toThrow(/Invalid archived/);
    const { db, sqlite } = sqliteD1();
    const failingDb = {
      prepare: db.prepare.bind(db),
      async batch() { throw new Error("D1 batch rejected"); },
    } as unknown as D1Database;
    const r2Mock = mockR2();
    const store = new D1R2Store(failingDb, r2Mock.r2);
    try {
      await store.seedApiKey(key);
      await expect(store.completeApiKeyObservation(key.keyHash, {
        ...observation, observationId: "obs-cleanup", receipt: { protocol: "api-key", status: "quota_used" },
      })).rejects.toThrow("D1 batch rejected");
      expect(r2Mock.objects.size).toBe(1);
      expect(await store.getObservation("obs-cleanup")).toBeNull();
    } finally {
      sqlite.close();
    }
  });
});
