import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { evm, Mppx } from "mppx/client";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";

import { FleetQueue } from "../src/fleet/queue.ts";
import type { FleetControl, InstanceState } from "../src/fleet/control.ts";
import { createApp, DEFAULT_PRICING } from "../src/gateway/app.ts";
import type { GatewayDependencies } from "../src/gateway/app.ts";
import { createPaymentGate } from "../src/payments/index.ts";
import type { FacilitatorLike } from "../src/payments/index.ts";
import { sha256Hex } from "../src/protocol/index.ts";
import { ZK_EVIDENCE } from "../src/prover/index.ts";
import type { ProverHealth } from "../src/types.ts";
import { MemoryStore } from "../src/store/index.ts";
import { testProofs, zkFixture } from "./proof-fixture.ts";

function storageFor(db: DatabaseSync) {
  let alarm: number | null = null;
  return {
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
        if (!params.length && query.trimStart().startsWith("CREATE")) {
          db.exec(query);
          return;
        }
        const stmt = db.prepare(query);
        if (stmt.columns().length) {
          const rows = stmt.all(...params);
          return { one: () => rows[0], toArray: () => rows };
        }
        stmt.run(...params);
      },
    },
    transactionSync<T>(fn: () => T): T {
      db.exec("BEGIN");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => { alarm = at; },
  } as unknown as DurableObjectStorage;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const feed = "hyperliquid-perp-btc-mark";
const fixtureChallenge = "39c13fc2ccace33f86ce3d808dc8756cfb34ba032ea368cca32f403d1351308d";
const fixtureTime = 1796434290500;
const apiKey = "fleet-unit-test";
const healthy: ProverHealth = { ok: true, supportedEvidenceKinds: [ZK_EVIDENCE], activeJobs: 0, raw: { proofBusy: false } };

describe("Nitro fleet", () => {
  it("authorizes first, wakes once, shares matching proof work, and stops after the idle period", async () => {
    const db = new DatabaseSync(":memory:");
    vi.useFakeTimers();
    vi.setSystemTime(fixtureTime);
    try {
      const store = new MemoryStore();
      const keyHash = await sha256Hex(apiKey);
      await store.seedApiKey({ keyHash, label: "Fleet", quotaLimit: 2, quotaUsed: 0, disabled: false, createdAtMs: Date.now() });
      const queue = new FleetQueue(storageFor(db));
      const started = deferred<void>();
      const resume = deferred<void>();
      const observe = vi.fn(async () => {
        started.resolve();
        await resume.promise;
        return { ok: true, envelope: zkFixture, durationMs: 20, stages: { enclaveMs: 3, proofMs: 15 } } as const;
      });
      const health = vi.fn(async () => healthy);
      const deps: GatewayDependencies = {
        store, queue, proofs: testProofs(), runtime: "cloudflare-worker", pricing: DEFAULT_PRICING,
        prover: { configured: true, observe, health }, claimPurchase: async () => true,
      };
      const app = createApp(deps);
      let state: InstanceState = "stopped";
      const control: FleetControl = {
        status: async () => state,
        start: vi.fn(async (): Promise<InstanceState> => (state = "pending")),
        stop: vi.fn(async (): Promise<InstanceState> => (state = "stopping")),
      };
      const submit = (id: string, key = apiKey) => app.request(`/v1/observe?jobId=${id}`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-API-Key": key },
        body: JSON.stringify({ feed, challenge: fixtureChallenge }),
      });
      const firstId = "job_" + crypto.randomUUID();
      const secondId = "job_" + crypto.randomUUID();
      expect((await submit(firstId, "invalid")).status).toBe(401);
      await queue.advance(deps, control);
      expect(control.start).not.toHaveBeenCalled();
      const accepted = await submit(firstId);
      expect(accepted.status).toBe(202);
      expect((await accepted.json())).toEqual({ jobId: firstId, status: "accepted" });
      expect((await (await submit(firstId)).json())).toMatchObject({ jobId: firstId });
      await queue.advance(deps, control);
      await queue.advance(deps, control);
      expect(control.start).toHaveBeenCalledOnce();
      expect(await store.getApiKeyByHash(keyHash)).toMatchObject({ quotaUsed: 0 });
      state = "running";
      const proof = queue.advance(deps, control);
      await started.promise;
      expect((await (await submit(secondId)).json())).toMatchObject({ jobId: secondId });
      resume.resolve();
      await proof;
      expect(observe).toHaveBeenCalledOnce();
      const second = await store.getJob(secondId);
      expect(second?.status).toBe("completed");
      expect(second?.steps).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "fleet_ready", detail: "Reused the in-flight proof for the same signed request." }),
        expect.objectContaining({ name: "nitro_fetched", durationMs: 3 }),
        expect.objectContaining({ name: "proof_generated", durationMs: 15 }),
      ]));
      expect(await store.getApiKeyByHash(keyHash)).toMatchObject({ quotaUsed: 2 });
      expect((await (await submit(firstId)).json())).toMatchObject({ jobId: firstId });
      expect((await submit("job_" + crypto.randomUUID())).status).toBe(429);
      expect(db.prepare("SELECT COUNT(*) AS n FROM tasks").get()?.["n"]).toBe(0);
      vi.setSystemTime(fixtureTime + 299_999);
      await queue.advance(deps, control);
      expect(control.stop).not.toHaveBeenCalled();
      vi.setSystemTime(fixtureTime + 300_000);
      health.mockResolvedValueOnce({ ...healthy, activeJobs: 1, raw: { proofBusy: true } });
      await queue.advance(deps, control);
      expect(control.stop).not.toHaveBeenCalled();
      await queue.advance(deps, control);
      expect(control.stop).toHaveBeenCalledOnce();
      state = "stopped";
      await queue.advance(deps, control);
      expect(await queue.status()).toBe("stopped");
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it("keeps a warm host and processes proof work after a prior idle stop was scheduled", async () => {
    const db = new DatabaseSync(":memory:");
    vi.useFakeTimers();
    vi.setSystemTime(fixtureTime);
    try {
      const queue = new FleetQueue(storageFor(db), 0);
      db.prepare("UPDATE lifecycle SET phase = 'stopping', idle_at_ms = ? WHERE id = 1").run(fixtureTime - 1);
      const store = new MemoryStore();
      const keyHash = await sha256Hex(apiKey);
      await store.seedApiKey({ keyHash, label: "Fleet", quotaLimit: 2, quotaUsed: 0, disabled: false, createdAtMs: fixtureTime });
      const observe = vi.fn(async () => ({ ok: true, envelope: zkFixture, durationMs: 20 }) as const);
      const deps: GatewayDependencies = {
        store, queue, proofs: testProofs(), runtime: "cloudflare-worker", pricing: DEFAULT_PRICING,
        prover: { configured: true, observe, health: async () => healthy }, claimPurchase: async () => true,
      };
      const control: FleetControl = {
        status: async () => "running", start: vi.fn(async () => "pending" as const), stop: vi.fn(async () => "stopping" as const),
      };
      await queue.advance(deps, control);
      expect(db.prepare("SELECT idle_at_ms FROM lifecycle").get()?.["idle_at_ms"]).toBeNull();
      const app = createApp(deps);
      expect(await (await app.request("/v1/health")).json()).toMatchObject({
        prover: { fleetState: "ready", reachable: true },
      });
      const jobId = "job_" + crypto.randomUUID();
      const submission = await app.request(`/v1/observe?jobId=${jobId}`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
        body: JSON.stringify({ feed, challenge: fixtureChallenge }),
      });
      expect(submission.status).toBe(202);
      await queue.advance(deps, control);
      expect((await store.getJob(jobId))?.status).toBe("completed");
      expect(observe).toHaveBeenCalledOnce();
      vi.setSystemTime(fixtureTime + 300_000);
      await queue.advance(deps, control);
      expect(db.prepare("SELECT idle_at_ms FROM lifecycle").get()?.["idle_at_ms"]).toBeNull();
      expect(control.stop).not.toHaveBeenCalled();
      expect(control.start).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it.each(["mpp", "x402"] as const)("settles %s only after the queued ZK proof is archived", async (mode) => {
    const db = new DatabaseSync(":memory:");
    try {
      const queue = new FleetQueue(storageFor(db));
      const store = new MemoryStore();
      const account = privateKeyToAccount("0x0000000000000000000000000000000000000000000000000000000000000001");
      const observe = vi.fn(async () => ({ ok: true, envelope: zkFixture, durationMs: 20 }) as const);
      const verify = vi.fn<FacilitatorLike["verify"]>(async () => ({ isValid: true, payer: account.address }));
      const settle = vi.fn<FacilitatorLike["settle"]>(async (_payload, requirements) => ({
        success: true, transaction: `0x${"f".repeat(64)}`, network: requirements.network, payer: account.address,
      }));
      const deps: GatewayDependencies = {
        queue, store, proofs: testProofs(), runtime: "cloudflare-worker", pricing: DEFAULT_PRICING,
        nowMs: () => fixtureTime,
        prover: { configured: true, observe, health: async () => healthy },
        paymentGate: createPaymentGate({
          recipient: "0x0000000000000000000000000000000000000002",
          facilitator: { verify, settle }, realm: "nanofetch.example", secretKey: "test-only-secret-key-for-nanofetch",
        }),
        async claimPurchase(purchase) {
          if (await store.getPurchase(purchase.purchaseId)) return false;
          await store.upsertPurchase(purchase);
          return true;
        },
      };
      const control: FleetControl = {
        status: async () => "running", start: vi.fn(async () => "pending" as const), stop: vi.fn(async () => "stopping" as const),
      };
      const app = createApp(deps);
      const archive = vi.spyOn(store, "saveObservation");
      const client = Mppx.create({ methods: [evm.charge({ account, maxAmount: "0.01" })], polyfill: false });
      const url = "https://nanofetch.example/v1/observe";
      const init = {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ feed, challenge: fixtureChallenge }),
      };
      const quote = await app.request(url, init);
      expect(quote.status).toBe(402);
      await queue.advance(deps, control);
      expect(control.start).not.toHaveBeenCalled();
      const headers = new Headers(quote.headers);
      if (mode === "x402") headers.delete("WWW-Authenticate");
      const payment = await client.preparePayment(new Response(null, { status: 402, headers }), { request: init });
      const paidInit = payment.setCredential(init, await payment.createCredential());
      const accepted = await app.request(url, paidInit);
      expect(accepted.status, await accepted.clone().text()).toBe(202);
      const jobId = accepted.headers.get("X-NanoFetch-Job-Id") ?? "";
      const retry = await app.request(url, paidInit);
      expect(retry.status).toBe(202);
      expect(retry.headers.get("X-NanoFetch-Job-Id")).toBe(jobId);
      expect(observe).not.toHaveBeenCalled();
      expect(settle).not.toHaveBeenCalled();
      await queue.advance(deps, control);
      expect(verify.mock.invocationCallOrder[0]).toBeLessThan(observe.mock.invocationCallOrder[0] ?? 0);
      expect(observe.mock.invocationCallOrder[0]).toBeLessThan(archive.mock.invocationCallOrder[0] ?? 0);
      expect(archive.mock.invocationCallOrder[0]).toBeLessThan(settle.mock.invocationCallOrder[0] ?? 0);
      const job = await store.getJob(jobId);
      expect(job).toMatchObject({ status: "completed", authMode: mode });
      expect(await store.getObservation(job?.observationId ?? "")).toMatchObject({ receipt: { protocol: mode, status: "settled" } });
      const replay = await app.request(url, paidInit);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ cachedPurchase: true, observationId: job?.observationId });
      expect(observe).toHaveBeenCalledOnce();
      expect(settle).toHaveBeenCalledOnce();
    } finally {
      db.close();
    }
  });

  it("ignores overlapping alarm invocations while a proof is already advancing", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      const store = new MemoryStore();
      const keyHash = await sha256Hex(apiKey);
      await store.seedApiKey({ keyHash, label: "Fleet", quotaLimit: 2, quotaUsed: 0, disabled: false, createdAtMs: Date.now() });
      const queue = new FleetQueue(storageFor(db));
      const started = deferred<void>();
      const resume = deferred<void>();
      const observe = vi.fn(async () => {
        started.resolve();
        await resume.promise;
        return { ok: true, envelope: zkFixture, durationMs: 65_000, stages: { enclaveMs: 120, proofMs: 64_880 } } as const;
      });
      const deps: GatewayDependencies = {
        store, queue, proofs: testProofs(), runtime: "cloudflare-worker", pricing: DEFAULT_PRICING,
        nowMs: () => fixtureTime,
        prover: { configured: true, observe, health: async () => healthy },
        claimPurchase: async () => true,
      };
      const control: FleetControl = {
        status: vi.fn(async () => "running" as const),
        start: vi.fn(async () => "pending" as const),
        stop: vi.fn(async () => "stopping" as const),
      };
      const app = createApp(deps);
      const jobId = "job_" + crypto.randomUUID();
      const accepted = await app.request(`/v1/observe?jobId=${jobId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
        body: JSON.stringify({ feed, challenge: fixtureChallenge }),
      });
      expect(accepted.status).toBe(202);

      const firstAdvance = queue.advance(deps, control);
      await started.promise;

      // Simulate a watchdog alarm firing while proveObservation() is still awaiting EC2.
      await queue.advance(deps, control);
      // Status check must not have been called a second time and fleet_ready must remain "ok" (not overwritten back to "running").
      expect(control.status).toHaveBeenCalledTimes(1);
      const midJob = await store.getJob(jobId);
      expect(midJob?.steps.find((s) => s.name === "fleet_ready")?.status).toBe("ok");
      expect(midJob?.steps.find((s) => s.name === "prover_dispatched")?.status).toBe("running");

      resume.resolve();
      await firstAdvance;
      expect(observe).toHaveBeenCalledTimes(1);
      expect((await store.getJob(jobId))?.status).toBe("completed");
    } finally {
      db.close();
    }
  });
});
