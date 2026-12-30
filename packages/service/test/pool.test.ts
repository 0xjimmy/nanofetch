import { test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { parseObservation, parsePolicy, parseSession } from "@nanofetch/sdk";
import { keccak256 } from "viem";
import observation from "../../../docs/examples/observation.json";
import registration from "../../../docs/examples/registration.json";
import policyExample from "../../../docs/examples/policy.json";
import { archiveScope, feedId, observationId, workKey } from "../src/cloudflare/archive.ts";
import { CollectionQueue } from "../src/cloudflare/collector.ts";
import { readPoolConfig } from "../src/cloudflare/config.ts";
import { fallback, newLease, Renewal } from "../src/cloudflare/renewal.ts";

const pool = readPoolConfig(JSON.stringify({
  manifestDigest: "0x" + "11".repeat(32), deploymentId: observation.expected.deploymentId,
  releaseTag: observation.inputs.releaseTag, caHash: observation.inputs.caHash, ttlSeconds: 86400,
  renewBeforeSeconds: 900, market: "spot", fleetUrl: "https://fleet.example", sharingGroup: "group",
}));

test("work and archive identifiers use the protocol bytes", async () => {
  const policy = parsePolicy(policyExample);
  const feed = await feedId(pool.deploymentId, policy);
  assert.equal(feed, observation.expected.feedId);
  const result = parseObservation(observation.result);
  const hex = (s: string) => Buffer.from(s.slice(2), "hex");
  const scope = createHash("sha256").update("nanofetch:scope:v1group").digest();
  const key = createHash("sha256").update("nanofetch:work:v1").update(hex(feed)).update(hex(pool.manifestDigest)).update(scope);
  assert.equal((await workKey(pool, policy)).toHex(), key.digest("hex"));
  assert.notDeepEqual(await workKey(pool, policy), await workKey({ ...pool, sharingGroup: "other" }, policy));
  const times = Buffer.alloc(16);
  times.writeBigUInt64BE(BigInt(result.startedAtMs));
  times.writeBigUInt64BE(BigInt(result.observedAtMs), 8);
  const id = createHash("sha256").update("nanofetch:observation:v1").update(hex(feed)).update(hex(result.keyHash))
    .update(times).update(hex(keccak256(result.payload)));
  assert.equal(observationId(feed, result).toHex(), id.digest("hex"));
});

test("the queue coalesces only equal work, caps concurrent jobs and rejects overflow", async () => {
  const queue = new CollectionQueue();
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const run = async () => {
    calls++;
    await gate.promise;
    return { status: 502, code: "FAILED", message: "Failed." };
  };
  const jobs = Array.from({ length: 32 }, (_, i) => queue.enqueue(String(i), run));
  assert.equal(calls, 2);
  assert.equal(queue.enqueue("31", run), jobs[31]);
  assert.equal(queue.enqueue("0", run), jobs[0]);
  const overflow = await queue.enqueue("overflow", run);
  assert.ok("status" in overflow && overflow.status === 503);
  gate.resolve();
  await Promise.all(jobs);
  assert.equal(calls, 32);
});

test("a restart preserves one fallback job, one generation, and the original evidence digest", () => {
  const generation = { replicaId: "collector", bootGeneration: 1, sessionGeneration: 3 };
  const lease = newLease(pool, generation, 1);
  assert.equal(lease.attemptDeadline, 600001);
  assert.equal(fallback(pool, lease, 1), undefined);
  lease.evidence = { session: parseSession(registration.session), evidenceDigest: pool.caHash };
  lease.phase = "release";
  lease.next = "fallback";
  assert.equal(fallback({ ...pool, onDemandFallback: false }, lease, 600001), undefined);
  assert.equal(fallback(pool, lease, lease.deadline), undefined);
  const next = fallback(pool, lease, 600001)!;
  const restored = structuredClone(next);
  assert.deepEqual(restored.evidence, lease.evidence);
  assert.deepEqual(restored.generation, generation);
  assert.deepEqual(restored.cancelled, lease.attempt);
  assert.equal(restored.attempt.market, "on-demand");
  assert.equal(restored.attempt.jobId, next.attempt.jobId);
  assert.notEqual(restored.attempt.jobId, lease.attempt.jobId);
  assert.equal(fallback(pool, { ...restored, phase: "release", next: "fallback" }, 600002), undefined);
});

test("renewal recovery waits for Spot release and blocks paid launches after losing trust", async () => {
  const { bindings } = await import("./bindings.ts");
  await using service = await bindings();
  const settings = { ...service.settings, collectorUrl: "https://proxy.example", pool };
  const generation = { replicaId: "host", bootGeneration: 2, sessionGeneration: 1 };
  const lease = newLease(pool, generation, Date.now() - 601000);
  const state = {
    scope: archiveScope(settings), inventory: { ...generation, keys: [] }, lease,
    generation: 1, nextStart: 0, nextPublication: 0,
  };
  const storage = {
    async get() { return structuredClone(state); },
    async put(key: string, value: typeof state) {
      assert.equal(key, "pool");
      Object.assign(state, structuredClone(value));
      if (!value.lease) delete (state as Partial<typeof state>).lease;
    },
    async setAlarm(time: number) { assert.ok(time > 0); },
  } as unknown as ConstructorParameters<typeof Renewal>[0];
  const env = Object.assign(service.env, { NANOFETCH_FLEET_TOKEN: "fleet", NANOFETCH_COLLECTOR_TOKEN: "collector" });
  const calls: string[] = [];
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async (url, init) => {
      assert.equal(url, "https://fleet.example/");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fleet");
      const data = JSON.parse(String(init?.body));
      assert.equal(data.command, "release");
      calls.push(data.jobId);
      return Response.json({ ok: true, state: calls.length === 1 ? "pending" : "released" });
    }) as typeof fetch;
    const cold = () => new Renewal(storage, env, settings, pool);
    const first = cold();
    await Promise.all([first.tick(), first.tick()]);
    assert.equal(state.lease.phase, "release");
    assert.equal(calls.length, 1);
    await cold().tick();
    assert.equal(state.lease.attempt.market, "on-demand");
    const fallbackId = state.lease.attempt.jobId;
    await cold().tick();
    assert.equal(state.lease, undefined);
    assert.deepEqual(calls, [lease.attempt.jobId, lease.attempt.jobId, fallbackId]);
  } finally {
    globalThis.fetch = original;
  }
});
