import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import type { D1Database, ExecutionContext, R2Bucket } from "@cloudflare/workers-types";
import { describe, expect, it, vi } from "vitest";

import { createApp } from "../src/gateway/index.ts";
import { createPaymentGate } from "../src/payments/index.ts";
import { findFeedByName, sha256Hex } from "../src/protocol/index.ts";
import { ProofRejected, Proofs, VerifierUnavailable, ZK_EVIDENCE } from "../src/prover/index.ts";
import { testProofs, zkFixture as fixture } from "./proof-fixture.ts";
import type { ProverClient, ProverObserveResult } from "../src/prover/index.ts";
import { D1R2Store, MemoryStore } from "../src/store/index.ts";
import type { ServiceStore } from "../src/store/index.ts";
import type { ObserveGatewayResponse } from "../src/types.ts";
import worker from "../src/worker-runtime.ts";

const feed = "hyperliquid-perp-btc-mark";
const challenge = "39c13fc2ccace33f86ce3d808dc8756cfb34ba032ea368cca32f403d1351308d";
const apiKey = "test-demo-api-key";

function post(body: unknown, headers: Record<string, string> = { "x-api-key": apiKey }): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) };
}

async function setup(
  result: ProverObserveResult = { ok: true, envelope: fixture, durationMs: 6 },
  store: ServiceStore = new MemoryStore(),
  extra?: Partial<Parameters<typeof createApp>[0]>,
) {
  const keyHash = await sha256Hex(apiKey);
  await store.seedApiKey({
    keyHash, label: "Test", quotaLimit: 1, quotaUsed: 0, disabled: false, createdAtMs: Date.now(),
  });
  const observe = vi.fn<ProverClient["observe"]>(async () => result);
  const app = createApp({
    store, runtime: store instanceof MemoryStore ? "node-dev" : "cloudflare-worker",
    contracts: { chainId: 84532 }, proofs: testProofs(),
    nowMs: () => 1796434290500,
    prover: {
      observe, configured: true,
      async health() {
        return { ok: true, version: 2, activeJobs: 1, zkEnabled: true, supportedEvidenceKinds: [ZK_EVIDENCE] };
      },
    },
    ...extra,
  });
  return { app, store, keyHash, observe };
}

describe("gateway", () => {
  it("checks API keys and spends quota only on success", async () => {
    const { app, store, keyHash, observe } = await setup();
    await store.seedApiKey({
      keyHash: await sha256Hex("disabled"), label: "Disabled", quotaLimit: 10,
      quotaUsed: 0, disabled: true, createdAtMs: Date.now(),
    });

    for (const supplied of ["incorrect", "disabled", ""]) {
      const invalid = await app.request("/v1/observe", post({ feed, challenge }, { "x-api-key": supplied }));
      expect(invalid.status).toBe(401);
      expect(await invalid.json()).toMatchObject({ stage: "auth", code: "invalid_api_key", charged: false });
      expect(invalid.headers.get("X-NanoFetch-Job-Id")).toMatch(/^job_/);
    }
    expect(observe).not.toHaveBeenCalled();
    expect((await store.getApiKeyByHash(keyHash))?.quotaUsed).toBe(0);
    const result = await app.request("/v1/observe", post({ feed, challenge }, { Authorization: `Bearer ${apiKey}` }));
    expect(result.status, await result.clone().text()).toBe(200);
    expect(result.headers.get("X-RateLimit-Limit")).toBe("1");
    expect(result.headers.get("X-RateLimit-Remaining")).toBe("0");
    const data: ObserveGatewayResponse = await result.json();
    expect(data).toMatchObject({
      receipt: { protocol: "api-key", status: "quota_used" },
      evidence: fixture,
      timings: { proverMs: 6 },
      commitments: { challenge },
    });
    expect(result.headers.get("X-NanoFetch-Job-Id")).toBe(data.jobId);
    const job = await app.request(`/v1/jobs/${data.jobId}`);
    expect(await job.json()).toMatchObject({
      authMode: "api-key", status: "completed", observationId: data.observationId, steps: data.steps,
    });

    const exhausted = await app.request("/v1/observe", post({ feed, challenge }));
    expect(exhausted.status).toBe(429);
    expect(await exhausted.json()).toMatchObject({ code: "quota_exceeded", charged: false });
    expect((await store.getApiKeyByHash(keyHash))?.quotaUsed).toBe(1);
    expect(observe).toHaveBeenCalledOnce();
  });

  it.each([
    [501, "unsupported_evidence"],
    [429, "rate_limited"],
    [502, "prover_unreachable"],
  ])("keeps API key quota intact on HTTP %i from the prover", async (httpStatus, code) => {
    const { app, store, keyHash } = await setup({
      ok: false, httpStatus, durationMs: 0, failure: { stage: "prover", code, message: "The prover is unavailable." },
    });
    const result = await app.request("/v1/observe", post({ feed, challenge }));
    expect(result.status).toBe(httpStatus);
    expect(await result.json()).toMatchObject({ code, charged: false });
    expect((await store.getApiKeyByHash(keyHash))?.quotaUsed).toBe(0);
    expect(await store.listObservations()).toHaveLength(0);
  });

  it("rejects invalid inputs before auth and prover work", async () => {
    const { app, observe, store, keyHash } = await setup();
    for (const invalid of [
      {}, { feed, policy: {} }, { feed, challenge: challenge.toUpperCase() }, { feed, caDate: "2026-02-30" },
      { feed, expectedPolicyHash: "0".repeat(64) }, { feed, expectedCaHash: "no hash" }, { feed, evidenceKind: null }, { feed, evidenceKind: "raw-nitro-v2" }, { feed, unrecognized: [] },
    ]) {
      const response = await app.request("/v1/observe", post(invalid, { Authorization: "Payment malformed" }));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ stage: "input", charged: false });
      expect(response.headers.get("X-NanoFetch-Job-Id")).toMatch(/^job_/);
    }
    const duplicate = await app.request("/v1/observe", {
      method: "POST", body: `{"feed":"${feed}","feed":"${feed}"}`,
    });
    expect(duplicate.status).toBe(400);
    const oversized = await app.request("/v1/observe", { method: "POST", body: "x".repeat(131_073) });
    expect(oversized.status).toBe(400);
    expect(observe).not.toHaveBeenCalled();
    expect((await store.getApiKeyByHash(keyHash))?.quotaUsed).toBe(0);
  });

  it("verifies complete ZK bundles and rejects a raw-only verification request", async () => {
    const { app } = await setup();
    const good = await app.request("/v1/verify", post({ feed, evidence: fixture, expectedChallenge: challenge }));
    expect(good.status).toBe(200);
    expect(await good.json()).toMatchObject({
      ok: true, decoded: { header: { challenge } }, checks: expect.arrayContaining([{ name: "nitro_proof", ok: true, detail: expect.any(String) }]),
    });
    const wrong = await app.request("/v1/verify", post({ feed, evidence: fixture, expectedChallenge: "0".repeat(64) }));
    expect(wrong.status).toBe(400);
    const raw = await app.request("/v1/verify", post({ feed, evidence: {evidenceKind:"raw-nitro-v2"}, expectedChallenge: challenge }));
    expect(raw.status).toBe(400);
  });

  const origins = ["https://nanofetch.dev", "https://nanofetch.0xjimmy.xyz"];
  it.each(origins)("returns the catalog, health and discovery documents on %s", async (origin) => {
    const { app, store } = await setup();
    const [health, policies, spec, llms] = await Promise.all(
      ["/v1/health", "/v1/policies", "/openapi.json", "/llms.txt"].map(async (url) => {
        const response = await app.request(origin + url);
        expect(response.status).toBe(200);
        return url === "/llms.txt" ? response.text() : response.json();
      }),
    );
    expect(health).toMatchObject({
      ok: true, storage: { kind: "memory", d1Ready: true, r2Ready: true },
      prover: { reachable: true, version: 2 },
      measurements: { PCR0: expect.stringMatching(/^[0-9a-f]+$/) }, contracts: { chainId: 84532 },
    });
    expect(policies).toMatchObject({ count: 18, pricing: { "zk-nitro-v3": "0.01" } });
    expect(spec).toMatchObject({
      openapi: "3.1.0",
      servers: [{ url: "/" }],
      paths: { "/v1/observe": { post: {
        parameters: [{ name: "jobId", in: "query" }],
        responses: { "202": { headers: { "Retry-After": expect.any(Object) } } },
        "x-payment-info": { offers: [{ price: "$0.01", method: "evm", intent: "charge", protocols: ["mpp", "x402"] }] },
      } } },
    });
    expect(llms).toContain(`npx mppx ${origin}/v1/observe`);
    expect(llms).toContain("PAYMENT-REQUIRED");
    expect(llms).toContain("poll `GET /v1/jobs/{jobId}`");
    expect(llms).toContain("$0.01");
  });

  it("uses Wrangler bindings and seeds the Worker demo quota once", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      for (const file of ["0001_init.sql", "0002_admin_and_auth.sql", "0003_remove_proof_cache.sql"]) {
        db.exec(readFileSync(new URL("../migrations/" + file, import.meta.url), "utf8"));
      }
      const { d1, bucket, objects } = archiveBindings(db);
      const env = {
        SERVICE_DB: d1, EVIDENCE_BUCKET: bucket, DEMO_API_KEY: apiKey, DEMO_API_KEY_QUOTA: "100",
        NANOFETCH_PROVER_URL: "https://test-prover.example", ProverToken: "test-prover-token",
        NANOFETCH_VERIFIER_URL: "https://test-verifier.example",
        NANOFETCH_VERIFIER_TOKEN: "test-verifier-token",
      };
      const requests: unknown[] = [];
      const fetchProver = vi.fn<typeof fetch>(async (input, init) => {
        const wire = JSON.parse(String(init?.body));
        if (String(input) === "https://test-verifier.example/verify") {
          expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-verifier-token");
          expect(wire.evidence).toEqual(fixture);
          return Response.json({ verified: true, observedAtMs: 1796434290163 });
        }
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-prover-token");
        requests.push(wire);
        return Response.json(fixture);
      });
      vi.useFakeTimers();
      vi.setSystemTime(1796434290500);
      vi.stubGlobal("fetch", fetchProver);
      const ctx: ExecutionContext = {
        waitUntil() {},
        passThroughOnException() {},
        props: {},
        tracing: {
          enterSpan() { throw new Error("Unexpected tracing request."); },
          startActiveSpan() { throw new Error("Unexpected tracing request."); },
          Span: class {
            get isTraced() { return false; }
            setAttribute() {}
            end() {}
          },
        },
      };
      for (const remaining of [99, 98]) {
        const response = await worker.fetch(new Request("https://gateway.example/v1/observe",
          post({ feed, challenge })), env, ctx);
        expect(response.status, await response.clone().text()).toBe(200);
        expect(response.headers.get("X-RateLimit-Remaining")).toBe(String(remaining));
      }
      expect(fetchProver.mock.calls.filter(([input]) => String(input) === "https://test-verifier.example/verify")).toHaveLength(2);
      expect(requests).toHaveLength(2);
      expect(objects.size).toBe(2);
      expect(db.prepare("SELECT quota_used FROM api_keys").get()?.["quota_used"]).toBe(2);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      db.close();
    }
  });

  it("round-trips a proof through the D1 and R2 archive", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      for (const file of ["0001_init.sql", "0002_admin_and_auth.sql", "0003_remove_proof_cache.sql"]) {
        db.exec(readFileSync(new URL("../migrations/" + file, import.meta.url), "utf8"));
      }
      const { d1, bucket, objects } = archiveBindings(db);
      const store = new D1R2Store(d1, bucket);
      const opaqueEnvelope = fixture;
      const { app } = await setup(
        { ok: true, envelope: opaqueEnvelope, durationMs: 3 },
        store,
      );
      const response = await app.request("/v1/observe", post({ feed, challenge, evidenceKind: ZK_EVIDENCE }));
      expect(response.status).toBe(200);
      const accepted: ObserveGatewayResponse = await response.json();
      const stored = await store.getObservation(accepted.observationId);
      expect(stored?.r2Key).toMatch(new RegExp("^observations/zk-nitro-v3/" + accepted.observationId + "/"));
      const archivedBytes = objects.get(stored!.r2Key);
      expect(JSON.parse(new TextDecoder().decode(archivedBytes))).toEqual({ schemaVersion: 1, evidence: opaqueEnvelope });
      const archived = await app.request(`/v1/archive/${accepted.observationId}`);
      expect(archived.status).toBe(200);
      expect(await archived.json()).toMatchObject({ receipt: accepted.receipt });
      expect((await store.getObservation(accepted.observationId))?.evidence).toEqual(opaqueEnvelope);
      const metadata =
        db.prepare("SELECT decoded_json FROM observations").get();
      expect(JSON.stringify(metadata).length).toBeLessThan(1024);

      const archive = await app.request(`/v1/archive?feed=${feed}&evidenceKind=zk`);
      expect(archive.status).toBe(200);
      const page = await archive.json();
      expect(page).toMatchObject({ count: 1, observations: [{ observationId: accepted.observationId }] });
      expect(page.observations[0]).not.toHaveProperty("evidence");
    } finally {
      db.close();
    }
  });

  it("adopts unused client-proposed jobId only on credentialed requests", async () => {
    const { app, store } = await setup();
    await store.seedApiKey({
      keyHash: await sha256Hex("second-key"), label: "Second", quotaLimit: 2,
      quotaUsed: 0, disabled: false, createdAtMs: Date.now(),
    });
    const proposed = `job_${crypto.randomUUID()}`;

    // 1. Unauthenticated request does not claim or persist the proposed ID.
    const unpaid = await app.request(`/v1/observe?jobId=${proposed}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ feed, challenge }),
    });
    expect(unpaid.status).toBe(401);
    expect(unpaid.headers.get("X-NanoFetch-Job-Id")).not.toBe(proposed);
    expect((await app.request(`/v1/jobs/${proposed}`)).status).toBe(404);

    // 2. Credentialed request claims the unused proposed ID cleanly.
    const first = await app.request(`/v1/observe?jobId=${proposed}`, post({ feed, challenge }, { "x-api-key": "second-key" }));
    expect(first.status).toBe(200);
    expect(first.headers.get("X-NanoFetch-Job-Id")).toBe(proposed);
    const firstBody: ObserveGatewayResponse = await first.json();
    expect(firstBody.jobId).toBe(proposed);
    const jobRes = await app.request(`/v1/jobs/${proposed}`);
    expect(jobRes.status).toBe(200);
    expect(await jobRes.json()).toMatchObject({ jobId: proposed, observationId: firstBody.observationId });

    // 3. Reusing the same jobId on another request gets a fresh ID and leaves the first job intact.
    const second = await app.request(`/v1/observe?jobId=${proposed}`, post({ feed, challenge }, { "x-api-key": "second-key" }));
    expect(second.status).toBe(200);
    expect(second.headers.get("X-NanoFetch-Job-Id")).not.toBe(proposed);
    const secondBody: ObserveGatewayResponse = await second.json();
    expect(secondBody.jobId).not.toBe(proposed);
    expect(await (await app.request(`/v1/jobs/${proposed}`)).json()).toMatchObject({
      jobId: proposed, observationId: firstBody.observationId,
    });

    // 4. Malformed Bearer/Basic Authorization does not claim client jobId.
    const unused = `job_${crypto.randomUUID()}`;
    const badCred = await app.request(`/v1/observe?jobId=${unused}`, post({ feed, challenge }, { Authorization: "Basic bad" }));
    expect(badCred.status).toBe(401);
    expect(badCred.headers.get("X-NanoFetch-Job-Id")).not.toBe(unused);
    expect((await app.request(`/v1/jobs/${unused}`)).status).toBe(404);
  });

  it("authenticates Nitro evidence before quota deduction and rolls back atomically on DB error", async () => {
    // 1. Forged Nitro attestation is rejected before charging API key quota.
    const forged = { ...fixture, publicPayload:"YWJj" };
    const s1 = await setup({ ok: true, envelope: forged, durationMs: 1 });
    const res1 = await s1.app.request("/v1/observe", post({ feed, challenge }));
    expect(res1.status).toBe(502);
    expect(await res1.json()).toMatchObject({ stage: "proof", code: "invalid_evidence", charged: false });
    expect((await s1.store.getApiKeyByHash(s1.keyHash))?.quotaUsed).toBe(0);
    expect(await s1.store.listObservations()).toHaveLength(0);

    const s2 = await setup(undefined, new MemoryStore(), {
      proofs: new Proofs( async () => { throw new ProofRejected("Invalid ZK proof."); }),
    });
    const res2 = await s2.app.request("/v1/observe", post({ feed, challenge }));
    expect(res2.status).toBe(502);
    expect(await res2.json()).toMatchObject({ stage: "proof", code: "invalid_evidence", charged: false });
    expect((await s2.store.getApiKeyByHash(s2.keyHash))?.quotaUsed).toBe(0);

    // 3. Stale historical fixture is rejected when live clock is outside freshness window.
    const sStale = await setup(undefined, new MemoryStore(), { nowMs: () => 1796434290163 + 420_000 });
    const resStale = await sStale.app.request("/v1/observe", post({ feed, challenge }));
    expect(resStale.status).toBe(502);
    expect(await resStale.json()).toMatchObject({ stage: "proof", code: "invalid_evidence", charged: false });
    expect((await sStale.store.getApiKeyByHash(sStale.keyHash))?.quotaUsed).toBe(0);

    // 4. Omitting challenge dispatches a fresh nonzero 64-hex challenge to the prover.
    const sFresh = await setup();
    await sFresh.app.request("/v1/observe", post({ feed }));
    expect(sFresh.observe.mock.calls[0]?.[0].challenge).toMatch(/^[0-9a-f]{64}$/);
    expect(sFresh.observe.mock.calls[0]?.[0].challenge).not.toBe("0".repeat(64));

    // 5. Complete persistence failure leaves quota untouched and charged=false.
    const s3 = await setup();
    vi.spyOn(s3.store, "completeApiKeyObservation").mockRejectedValue(new Error("D1 unavailable"));
    const res3 = await s3.app.request("/v1/observe", post({ feed, challenge }));
    expect(res3.status).toBe(502);
    expect(await res3.json()).toMatchObject({ stage: "archive", code: "archive_failed", charged: false });
    expect((await s3.store.getApiKeyByHash(s3.keyHash))?.quotaUsed).toBe(0);

    // 6. Post-quota job update and initial job create errors still return 200 to the caller.
    const sJobErr = await setup();
    vi.spyOn(sJobErr.store, "updateJob").mockRejectedValue(new Error("Jobs write failed"));
    const resJobErr = await sJobErr.app.request("/v1/observe", post({ feed, challenge }));
    expect(resJobErr.status).toBe(200);

    const sCreateErr = await setup();
    vi.spyOn(sCreateErr.store, "createJob").mockRejectedValue(new Error("Jobs write failed"));
    const resCreateErr = await sCreateErr.app.request("/v1/observe", post({ feed, challenge }));
    expect(resCreateErr.status).toBe(200);

    // A raw-only request cannot acquire a payment challenge.
    const sPaidZk = await setup(undefined, new MemoryStore(), {
      paymentGate: createPaymentGate({
        recipient: "0x0000000000000000000000000000000000000002",
        secretKey: "test-only-secret-key-for-nanofetch",
        realm: "nanofetch.example",
        facilitator: {
          async verify() { return { isValid: true }; },
          async settle() { return { success: false, transaction: "", network: "eip155:84532" }; },
        },
      }),
    });
    const unauthZk = await sPaidZk.app.request("/v1/observe", post({ feed, challenge, evidenceKind: "raw-nitro-v2" }, {}));
    expect(unauthZk.status).toBe(400);
    expect(await unauthZk.json()).toMatchObject({ stage: "input", charged: false });
    expect(sPaidZk.observe).not.toHaveBeenCalled();
  });

  it("enforces strict integer tokens, nonzero challenge, inline policy archiving, and public archive safety", async () => {
    const entry = await findFeedByName(feed);
    if (!entry) throw new Error("Missing catalog entry");
    const { app, store, keyHash } = await setup();

    // Non-integer token (1e0) and explicit all-zero challenge are rejected at input stage.
    const expRes = await app.request("/v1/observe", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": apiKey },
      body: JSON.stringify({ policy: entry.policy }).replace('"version":1', '"version":1e0'),
    });
    expect(expRes.status).toBe(400);
    const zeroChallenge = await app.request("/v1/observe", post({ feed, challenge: "0".repeat(64) }));
    expect(zeroChallenge.status).toBe(400);
    expect((await store.getApiKeyByHash(keyHash))?.quotaUsed).toBe(0);

    // Custom inline policy observation records signed Nitro observedAtMs and preserves policy in R2.
    const customRes = await app.request("/v1/observe", post({ policy: entry.policy, challenge }));
    expect(customRes.status, await customRes.clone().text()).toBe(200);
    const customBody: ObserveGatewayResponse = await customRes.json();
    expect(customBody.observedAtMs).toBe(1796434290163);
    expect(customBody.header.startedAtMs).toBe(1796434289838);

    // Add 60 unsettled observations newer than customBody and check /v1/archive still surfaces customBody.
    for (let i = 0; i < 60; i++) {
      await store.saveObservation({
        observationId: `obs-pending-${i}`, feedName: feed, feedId: customBody.header.feedId,
        policyHash: customBody.header.policyHash, requestHash: customBody.header.requestHash,
        caBundleHash: customBody.header.caBundleHash, observedAtMs: 9_000_000_000_000 + i,
        sourceTimestampMs: null, evidenceKind: ZK_EVIDENCE, profileId: null, protocolVersion: 2,
        decoded: {}, receipt: null, createdAtMs: 1, r2Key: `observations/obs-pending-${i}.json`, evidence: fixture,
      });
    }
    const page = await (await app.request("/v1/archive?limit=50")).json();
    expect(page).toMatchObject({ count: 1, observations: [{ observationId: customBody.observationId }] });

    const detailRes = await app.request(`/v1/archive/${customBody.observationId}`);
    const detail = await detailRes.json();
    expect(detail.policy?.name).toBe(entry.policy.name);

    // Public archive strips private payer/purchaseId/headerValue on settled external purchases.
    await store.saveObservation({
      ...detail, observationId: "obs-external-paid",
      receipt: {
        protocol: "mpp", status: "settled", amount: "0.001", asset: "USDC", network: "eip155:84532",
        payer: "0xsensitive", purchaseId: "pur_secret", headerName: "Payment-Receipt", headerValue: "opaque-token",
        reference: "0xtxhash",
      },
    });
    const publicDetail = await (await app.request("/v1/archive/obs-external-paid")).json();
    expect(publicDetail.receipt).toEqual({
      protocol: "mpp", status: "settled", amount: "0.001", asset: "USDC", network: "eip155:84532", reference: "0xtxhash",
    });

    // POST /v1/verify enforces TRUSTED_CA_HASHES even when caller supplies matching expectedCaHash.
    const untrusted = await setup(undefined, new MemoryStore(), {
      nitroTrust: {
        expectedPcrs: [
          "55b674bbcef8a35241a415064c79107d50bb7257d9e9ab0443c300f83dfc8f7ecc4b27163029011377d9225a0f958399",
          "4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493",
          "3303cc6d00666bbd9807c69cbc00a3207ffee77365150383729b5d05bf019e60df61114b30ce4e96aa4fb59d40cd9f16",
        ],
        trustedCaHashes: ["0".repeat(64)],
      },
    });
    const caCheck = await (await untrusted.app.request("/v1/verify", post({
      policy: detail.policy, evidence: fixture,
      expectedCaHash: customBody.header.caBundleHash, expectedChallenge: challenge,
    }, {}))).json();
    expect(caCheck.ok).toBe(false);
    expect(caCheck.error).toMatch(/Untrusted HTTPS CA/);

    const verified = await (await app.request("/v1/verify", post({
      policy: detail.policy, evidence: fixture, expectedChallenge: challenge,
    }, {}))).json();
    expect(verified.ok).toBe(true);
    expect(verified.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "nitro_proof", ok: true }),
    ]));
  });

  it("reports verifier outages as unhealthy in /v1/health and HTTP 503 in /v1/verify and /v1/observe", async () => {
    const downProofs = new Proofs(
      async () => { throw new VerifierUnavailable("The native proof verifier is unavailable."); },
      async () => ({ ok: false, error: "The native proof verifier is unavailable." }),
    );
    const { app, store, keyHash } = await setup(undefined, new MemoryStore(), { proofs: downProofs });

    const healthRes = await app.request("/v1/health");
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({
      ok: false,
      verifier: { reachable: false, error: "The native proof verifier is unavailable." },
    });

    const verifyRes = await app.request("/v1/verify", post({
      feed, evidence: fixture, expectedChallenge: challenge,
    }, {}));
    expect(verifyRes.status).toBe(503);
    expect(await verifyRes.json()).toMatchObject({
      ok: false,
      error: "The native proof verifier is unavailable.",
    });

    const obsRes = await app.request("/v1/observe", post({ feed, challenge }));
    expect(obsRes.status).toBe(503);
    expect(await obsRes.json()).toMatchObject({
      stage: "proof", code: "verifier_unavailable", charged: false,
    });
    expect((await store.getApiKeyByHash(keyHash))?.quotaUsed).toBe(0);
  });

  it("updates GET /v1/jobs/:id with Fetch and attest completion before ZK proving finishes", async () => {
    let releaseProof!: () => void;
    const proofGate = new Promise<void>((resolve) => { releaseProof = resolve; });
    let sawFetchedSaved!: () => void;
    const fetchedSaved = new Promise<void>((resolve) => { sawFetchedSaved = resolve; });

    const store = new MemoryStore();
    const keyHash = await sha256Hex(apiKey);
    await store.seedApiKey({ keyHash, label: "Stream", quotaLimit: 2, quotaUsed: 0, disabled: false, createdAtMs: Date.now() });

    const app = createApp({
      store,
      runtime: "node-dev",
      proofs: testProofs(),
      nowMs: () => 1796434290500,
      prover: {
        configured: true,
        async health() { return { ok: true, supportedEvidenceKinds: [ZK_EVIDENCE] }; },
        async observe(_req, options) {
          await options?.onStage?.({ name: "fetched", enclaveMs: 280 });
          sawFetchedSaved();
          await proofGate;
          return { ok: true, envelope: fixture, durationMs: 18500, stages: { enclaveMs: 280, proofMs: 18220 } };
        },
      },
    });

    const jobId = `job_${crypto.randomUUID()}`;
    const inFlight = app.request(`/v1/observe?jobId=${jobId}`, post({ feed, challenge }));
    await fetchedSaved;

    // While ZK proof is still running, GET /v1/jobs/:id must already report Fetch and attest = ok and Generate ZK proof = running.
    const midRes = await app.request(`/v1/jobs/${jobId}`);
    expect(midRes.status).toBe(200);
    const midJob = await midRes.json();
    expect(midJob.status).toBe("running");
    expect(midJob.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "nitro_fetched", status: "ok", durationMs: 280 }),
      expect.objectContaining({ name: "proof_generated", status: "running" }),
    ]));

    releaseProof();
    const done = await inFlight;
    expect(done.status).toBe(200);
    const finalBody: ObserveGatewayResponse = await done.json();
    expect(finalBody.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "nitro_fetched", status: "ok", durationMs: 280 }),
      expect.objectContaining({ name: "proof_generated", status: "ok", durationMs: 18220 }),
    ]));
  });

  it("supports unrestricted public demo key and no-auth observe when demoKeyEnabled is true", async () => {
    const { app, store } = await setup(undefined, new MemoryStore(), { demoKey: "nf_demo_public_key" });

    // 1. /v1/health exposes demoKey and publicDemoNoAuth while demoKeyEnabled is true.
    const healthRes = await app.request("/v1/health");
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({
      auth: {
        demoKeyEnabled: true,
        demoKey: "nf_demo_public_key",
        publicDemoNoAuth: true,
      },
    });

    // 2. Unauthenticated observe succeeds when demoKeyEnabled is true and no payment gate is configured.
    const noAuthRes = await app.request("/v1/observe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ feed, challenge }),
    });
    expect(noAuthRes.status).toBe(200);

    // 3. Observe with X-API-Key set to the public demo key succeeds unrestricted.
    const demoKeyRes = await app.request("/v1/observe", post({ feed, challenge }, { "x-api-key": "nf_demo_public_key" }));
    expect(demoKeyRes.status).toBe(200);

    // 4. Disabling demoKeyEnabled in runtime settings immediately hides demoKey and blocks both paths.
    const current = (await (await app.request("/v1/health")).json()).auth;
    await store.saveGatewaySettings({
      allowInlinePolicies: true,
      demoKeyEnabled: false,
      auth: {
        apiKey: { enabled: true },
        x402: { enabled: true, priceUsd: current.x402PriceUsd },
        mpp: { enabled: true, priceUsd: current.mppPriceUsd },
      },
      payments: {
        network: current.paymentNetwork,
        recipient: "",
        realm: "nanofetch",
        facilitatorUrl: "https://x402.org/facilitator",
        rpcUrl: "",
      },
      updatedAtMs: Date.now(),
    });
    const healthOff = await (await app.request("/v1/health")).json();
    expect(healthOff.auth.demoKeyEnabled).toBe(false);
    expect(healthOff.auth.demoKey).toBeUndefined();
    expect(healthOff.auth.publicDemoNoAuth).toBe(false);

    const blockedNoAuth = await app.request("/v1/observe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ feed, challenge }),
    });
    expect(blockedNoAuth.status).toBe(401);

    const blockedDemoKey = await app.request("/v1/observe", post({ feed, challenge }, { "x-api-key": "nf_demo_public_key" }));
    expect(blockedDemoKey.status).toBe(401);
  });
});

function archiveBindings(db: DatabaseSync) {
  const d1 = {
    prepare(query: string) {
      const indexes: number[] = [];
      const stmt = db.prepare(query.replace(/\?(\d+)/g, (_, index: string) => {
        indexes.push(Number(index) - 1);
        return "?";
      }));
      let values: SQLInputValue[] = [];
      const getArgs = () => indexes.length ? indexes.map((index) => values[index] ?? null) : values;
      return {
        bind(...args: SQLInputValue[]) {
          values = args;
          return this;
        },
        async first(column?: string) {
          const row = stmt.get(...getArgs());
          return (column === undefined ? row : row?.[column]) ?? null;
        },
        async all() {
          return { success: true, results: stmt.all(...getArgs()) };
        },
        async run() {
          const result = stmt.run(...getArgs());
          return { success: true, meta: { changes: Number(result.changes) } };
        },
      };
    },
    async batch(statements: { all(): Promise<{ results: unknown[]; success: boolean }> }[]) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const results = [];
        for (const stmt of statements) results.push(await stmt.all());
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;

  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  const bucket = {
    async put(key: string, body: string | Uint8Array) {
      objects.set(key, typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body));
      return null;
    },
    async get(key: string) {
      const body = objects.get(key);
      return body === undefined ? null : {
        async text() { return new TextDecoder().decode(body); },
        async arrayBuffer() { return body.slice().buffer; },
      };
    },
  } as R2Bucket;
  return { d1, bucket, objects };
}
