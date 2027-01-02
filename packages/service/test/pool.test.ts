import { test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  GNARK, HYBRID, ML_DSA, canonicalJson, createNanoFetchClient, createVerifierTrust, hashPolicy, parseObservation, parsePolicy, parseSession,
} from "@nanofetch/sdk";
import { bytesToHex, concatHex, keccak256, sha256, stringToHex, toHex } from "viem";
import observation from "../../../docs/examples/observation.json";
import registration from "../../../docs/examples/registration.json";
import policyExample from "../../../docs/examples/policy.json";
import { dualFixture } from "../../sdk/test/dual-fixture.ts";
import { archiveScope, feedId, observationId, workKey } from "../src/cloudflare/archive.ts";
import { CollectionQueue, PoolCoordinator } from "../src/cloudflare/collector.ts";
import { readPoolConfig } from "../src/cloudflare/config.ts";
import { fallback, newLease, Renewal } from "../src/cloudflare/renewal.ts";
import { verifierReady, verifyCollectedObservation, verifyRegistration } from "../src/cloudflare/verifier.ts";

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

test("the gateway and SDK verify the registration proof and both signatures after renewal", async () => {
  const { session, result, ...verifier } = dualFixture();
  verifier.body.activation.retireAtMs = result.observedAtMs + 1;
  verifier.pins.manifestDigest = sha256(stringToHex(canonicalJson(verifier.body)));
  const policy = parsePolicy(policyExample);
  const policyHash = await hashPolicy(policy);
  const livePool = readPoolConfig(JSON.stringify({
    manifestDigest: verifier.pins.manifestDigest, deploymentId: session.deploymentId,
    releaseTag: observation.inputs.releaseTag, caHash: observation.inputs.caHash, ttlSeconds: 86400,
    renewBeforeSeconds: 900, market: "spot", fleetUrl: "https://fleet.example", sharingGroup: "renewal-e2e",
  }));
  const { bindings, config, origin } = await import("./bindings.ts");
  const { gatewayConfig } = await import("../../../scripts/nf/config.ts");
  const settings = { ...gatewayConfig(config, { collectorUrl: "https://proxy.example" }), pool: livePool, approvedSources: [policyHash] };
  await using service = await bindings({ settings });

  const parts = Buffer.from(JSON.stringify(verifier)).toString("base64").match(/.{1,4096}/g)!;
  const verifierEnv = Object.fromEntries([
    ["NANOFETCH_VERIFIER_PARTS", String(parts.length)],
    ...parts.map((part, i) => [`NANOFETCH_VERIFIER_PART_${i}`, part]),
  ]);
  Object.assign(service.env, verifierEnv, { NANOFETCH_FLEET_TOKEN: "fleet", NANOFETCH_COLLECTOR_TOKEN: "collector" });

  const slot = { state: "none" as "none" | "pending" | "active" };
  let tamperSignature = false;
  const rawDoc = new Uint8Array([0xd2, 0x84, 0x01, 0x02]);
  const attestationDocument = Buffer.from(rawDoc).toString("base64");
  const bootUserData = sha256(concatHex([
    stringToHex("nanofetch:boot:v1"), livePool.releaseTag, livePool.caHash, session.keyHash, toHex(86400, { size: 4 }),
  ]));
  const store = new Map<string, unknown>();
  const pendingWork: Promise<unknown>[] = [];
  const doState = {
    waitUntil(p: Promise<unknown>) { pendingWork.push(p); },
    storage: {
      async get<T>(key: string) { return structuredClone(store.get(key)) as T; },
      async put(key: string, value: unknown) { store.set(key, structuredClone(value)); },
      async setAlarm(time: number) { assert.ok(time > 0); },
    },
  } as unknown as ConstructorParameters<typeof PoolCoordinator>[0];
  let coordinator = new PoolCoordinator(doState, service.env);
  let bootGeneration = 7;
  const starts: string[] = [];
  const releases: string[] = [];
  let releaseStatus = "lost";
  let retireAfterCollection = false;
  Object.defineProperty(service.env, "POOL_COORDINATOR", {
    configurable: true,
    value: { getByName: () => ({ async fetch(url: string, init?: RequestInit) {
      const reply = await coordinator.fetch(new Request(url, init));
      if (retireAfterCollection) Date.now = () => verifier.body.activation.retireAtMs;
      return reply;
    } }) },
  });

  const apiKey = crypto.randomUUID();
  const keyDigest = new Bun.CryptoHasher("sha256").update(apiKey).digest("hex");
  await service.db.prepare("INSERT INTO api_keys (id, label, key_hash, created_at_ms) VALUES (?, 'renewal', ?, ?)")
    .bind(crypto.randomUUID(), keyDigest, result.observedAtMs).run();

  const realNow = Date.now;
  const realFetch = globalThis.fetch;
  try {
    Date.now = () => result.observedAtMs;
    assert.equal(verifierReady(service.env, livePool.manifestDigest), true);
    assert.equal(await verifyRegistration(service.env, session), true);
    assert.equal(await verifyRegistration(service.env, {
      ...session, registrationProof: `0x${"00".repeat(576)}`,
    }), false);
    assert.equal((await verifyCollectedObservation({
      env: service.env, policy, policyHash, result, session,
    })).ok, true);
    assert.equal((await verifyCollectedObservation({
      env: service.env, policy, policyHash,
      result: { ...result, signature: ("0x" + "00".repeat(128)) as `0x${string}` }, session,
    })).ok, false);

    globalThis.fetch = (async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (url.origin === "https://fleet.example") {
        if (body.command === "release") {
          releases.push(body.jobId);
          if (releaseStatus === "offline") return new Response(null, { status: 503 });
          return Response.json({ ok: true, state: releaseStatus });
        }
        if (body.command === "start") starts.push(body.jobId);
        if (starts.length > 1) return Response.json({ ok: true, state: "pending" });
        return Response.json({ ok: true, state: "running", ticket: "renewal-ticket" });
      }
      assert.equal(url.origin, "https://proxy.example");
      if (url.pathname === "/health") {
        const keys = slot.state === "none" ? [] : [{
          sessionGeneration: 1, keyHash: session.keyHash, issuedAtMs: session.issuedAtMs,
          expiresAtMs: session.expiresAtMs, state: slot.state, inFlight: 0,
        }];
        return Response.json({
          ok: true, ready: true, protocolVersion: 2, replicaId: "i-0123456789abcdef0", bootGeneration,
          enclaveCid: 16, releaseTag: livePool.releaseTag, caHash: livePool.caHash, activeJobs: 0, keys,
        });
      }
      if (url.pathname === "/prover/health") {
        return Response.json({ ok: true, ready: true, manifestDigest: livePool.manifestDigest, keyLoaded: true, busy: false });
      }
      if (url.pathname === "/prover/prove") {
        assert.equal(body.manifestDigest, livePool.manifestDigest);
        assert.equal(body.keyHash, session.keyHash);
        assert.deepEqual(body.publicKeys, session.publicKeys);
        assert.equal(body.evidenceDigest, sha256(rawDoc));
        return Response.json({
          ok: true, jobId: body.jobId, manifestDigest: livePool.manifestDigest, session, metrics: { proveAndVerifyMs: 12 },
        });
      }
      if (url.pathname === "/observe") {
        if (body.command === "boot") {
          slot.state = "pending";
          return Response.json({
            ok: true, replicaId: body.replicaId, bootGeneration: body.bootGeneration, sessionGeneration: body.sessionGeneration,
            deploymentId: session.deploymentId, keyHash: session.keyHash, publicKey: session.publicKey, publicKeys: session.publicKeys,
            issuedAtMs: session.issuedAtMs, expiresAtMs: session.expiresAtMs, ttlSeconds: 86400,
            bootUserData, attestationDocument,
          });
        }
        if (body.command === "activate") {
          slot.state = "active";
          return Response.json({ ok: true });
        }
        if (body.command === "collect") {
          const observed = tamperSignature
            ? { ...result, signatures: { ...result.signatures, [ML_DSA]: "0x" + "11".repeat(3309) } }
            : result;
          return Response.json({
            ok: true, replicaId: body.replicaId, bootGeneration: body.bootGeneration,
            sessionGeneration: body.sessionGeneration, jobId: body.jobId, attemptGeneration: body.attemptGeneration,
            result: observed,
          });
        }
      }
      throw new Error(`Unexpected fetch: ${url.href}`);
    }) as typeof fetch;

    // An unknown release status does not authorize activation.
    await coordinator.alarm();
    assert.equal(slot.state, "pending");
    assert.deepEqual(releases, starts);
    assert.equal(starts.length, 1);
    // EC2 accepted termination. Activate the verified session before EC2 removes the prover.
    releaseStatus = "pending";
    await coordinator.alarm();
    coordinator = new PoolCoordinator(doState, service.env);
    await coordinator.alarm();
    assert.equal(slot.state, "active");
    releaseStatus = "offline";
    await coordinator.alarm();
    assert.equal((await (await service.request("health")).json()).ready, true);

    // Verify tamper fails closed before charging or archiving.
    tamperSignature = true;
    const bad = await service.request("observe", {
      method: "POST",
      headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ policy, observedAfterMs: result.observedAtMs - 1 }),
    });
    assert.equal(bad.status, 502);
    assert.equal((await bad.json()).error.code, "INVALID_RECEIPT");
    assert.equal(await service.db.prepare("SELECT count(*) AS n FROM observations").first("n"), 0);

    // Real end-to-end observation + history verification through @nanofetch/sdk client.
    tamperSignature = false;
    const trust = createVerifierTrust(verifier.body, verifier.pins);
    const client = createNanoFetchClient({
      baseUrl: origin, apiKey, trust, verification: { sigSuite: HYBRID, proofScheme: GNARK },
      async requestFetch(url, init) { return service.gateway(new Request(url, init)); },
    });
    const request = { policy, observedAfterMs: result.observedAtMs - 1 };
    retireAfterCollection = true;
    await assert.rejects(client.observe(request), { code: "DEADLINE_EXCEEDED" });
    assert.equal(await service.db.prepare("SELECT count(*) AS n FROM purchases").first("n"), 0);
    assert.equal(await service.db.prepare("SELECT count(*) AS n FROM observations").first("n"), 0);
    retireAfterCollection = false;
    Date.now = () => result.observedAtMs;
    const live = await client.observe(request);
    assert.deepEqual(live, result);
    const page = await client.getHistory({ policyHash, from: result.observedAtMs - 1, to: result.observedAtMs + 1 });
    assert.deepEqual(page.items, [result]);
    await Promise.all(pendingWork);

    // A reboot invalidates the key but must preserve the outstanding cleanup.
    ++bootGeneration;
    slot.state = "none";
    releaseStatus = "pending";
    await coordinator.alarm();
    coordinator = new PoolCoordinator(doState, service.env);
    await coordinator.alarm();
    assert.equal(starts.length, 1);
    assert.equal((await (await service.request("health")).json()).ready, false);
    releaseStatus = "released";
    await coordinator.alarm();
    await coordinator.alarm();
    assert.deepEqual(releases, Array(6).fill(starts[0]));
    assert.equal(starts.length, 2);
    assert.notEqual(starts[0], starts[1]);
  } finally {
    Date.now = realNow;
    globalThis.fetch = realFetch;
  }
});
