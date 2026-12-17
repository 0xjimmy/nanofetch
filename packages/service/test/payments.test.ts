import { Challenge, Credential, Receipt } from "mppx";
import { evm, Mppx } from "mppx/client";
import { Header } from "mppx/x402";
import { keccak256, pad, toBytes, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";

import { createApp } from "../src/gateway/index.ts";
import { createPaymentGate, PAYMENT_ASSET } from "../src/payments/index.ts";
import type { FacilitatorLike, OnChainSettlementCheck, OnChainSettlementResult } from "../src/payments/index.ts";
import { testProofs, zkFixture as fixture } from "./proof-fixture.ts";
import type { ProverObserveResult } from "../src/prover/index.ts";
import { MemoryStore } from "../src/store/index.ts";
import type { ObserveGatewayResponse } from "../src/types.ts";

const account = privateKeyToAccount("0x0000000000000000000000000000000000000000000000000000000000000001");
const recipient = "0x0000000000000000000000000000000000000002";
const url = "https://nanofetch.dev/v1/observe";
const paymentUrls = [url, "https://nanofetch.0xjimmy.xyz/v1/observe"];
const init = {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    feed: "hyperliquid-perp-btc-mark", challenge: "39c13fc2ccace33f86ce3d808dc8756cfb34ba032ea368cca32f403d1351308d",
  }),
};
const success = { ok: true, envelope: fixture, durationMs: 4 } satisfies ProverObserveResult;

function setup(
  result: ProverObserveResult = success,
  store = new MemoryStore(),
  extra?: Partial<Parameters<typeof createApp>[0]> & {
    verifyOnChainSettlement?: (p: OnChainSettlementCheck) => Promise<OnChainSettlementResult | null>;
    rpcUrl?: string;
  },
) {
  const verify = vi.fn<FacilitatorLike["verify"]>(async () => ({ isValid: true, payer: account.address }));
  const settle = vi.fn<FacilitatorLike["settle"]>(async (_payload, requirements) => ({
    success: true, transaction: `0x${"f".repeat(64)}`, network: requirements.network, payer: account.address,
  }));
  const observe = vi.fn(async () => result);
  const app = createApp({
    store, proofs: testProofs(), runtime: "node-dev", nowMs: () => 1796434290500,
    prover: {
      configured: true, observe,
      async health() {
        return { ok: true, supportedEvidenceKinds: ["zk-nitro-v3"] };
      },
    },
    paymentGate: createPaymentGate({
      facilitator: { verify, settle }, recipient, realm: "nanofetch", secretKey: "test-only-secret-key-for-nanofetch",
      ...(extra?.verifyOnChainSettlement ? { verifyOnChainSettlement: extra.verifyOnChainSettlement } : {}),
      ...(extra?.rpcUrl ? { rpcUrl: extra.rpcUrl } : {}),
    }),
    ...extra,
  });
  const requests: Request[] = [];
  const client = Mppx.create({
    methods: [evm.charge({ account, maxAmount: "0.01" })],
    polyfill: false,
    maxPaymentRetries: 1,
    async fetch(input, options) {
      const request = new Request(input, options);
      requests.push(request.clone());
      return app.fetch(request);
    },
  });
  return { app, store, client, observe, verify, settle, requests };
}

async function mppCredential(client: ReturnType<typeof setup>["client"]): Promise<string> {
  const prepared = await client.prepareRequest(url, init, { requirePayment: true });
  expect(prepared.response.status).toBe(402);
  return prepared.payment.createCredential();
}

describe("payment gate", () => {
  it.each(paymentUrls)("issues genuine MPP and x402 challenges without calling the prover on %s", async (url) => {
    const { app, observe, settle, verify } = setup();
    const response = await app.request(url, {
      ...init, headers: { ...init.headers, Origin: "https://demo.example" },
    });
    expect(response.status).toBe(402);
    expect(response.headers.get("X-NanoFetch-Job-Id")).toMatch(/^job_/);
    const challenge = Challenge.fromResponse(response);
    expect(challenge).toMatchObject({ method: "evm", intent: "charge", request: { amount: "10000", recipient } });
    const terms = Header.decodePaymentRequired(response.headers.get("PAYMENT-REQUIRED") ?? "");
    expect(terms.resource.url).toBe(url);
    expect(challenge.realm).toBe("nanofetch");
    expect(terms.accepts[0]).toMatchObject({ amount: "10000", network: "eip155:84532", payTo: recipient });
    const exposed = response.headers.get("Access-Control-Expose-Headers") ?? "";
    for (const name of ["WWW-Authenticate", "Payment-Receipt", "PAYMENT-REQUIRED", "PAYMENT-RESPONSE",
      "X-NanoFetch-Job-Id", "X-RateLimit-Remaining", "X-RateLimit-Limit"]) {
      expect(exposed).toContain(name);
    }
    expect(verify).not.toHaveBeenCalled();
    expect(observe).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  it.each(paymentUrls)("charges a real MPP client after the proof is saved and replays without a second settlement on %s", async (url) => {
    const { app, store, client, observe, verify, settle, requests } = setup();
    const save = vi.spyOn(store, "saveObservation");
    const response = await client.fetch(url, init);
    expect(response.status, await response.clone().text()).toBe(200);
    const data: ObserveGatewayResponse = await response.json();
    expect(data.receipt).toMatchObject({ protocol: "mpp", status: "settled", amount: "0.01", payer: account.address });
    const header = response.headers.get("Payment-Receipt");
    expect(Receipt.fromResponse(response).reference).toBe(data.receipt?.reference);
    const [verifyAt] = verify.mock.invocationCallOrder;
    const [observeAt] = observe.mock.invocationCallOrder;
    const [archiveAt] = save.mock.invocationCallOrder;
    const [settleAt] = settle.mock.invocationCallOrder;
    expect(verifyAt).toBeLessThan(observeAt ?? 0);
    expect(observeAt).toBeLessThan(archiveAt ?? 0);
    expect(archiveAt).toBeLessThan(settleAt ?? 0);

    const paidRequest = requests.find((request) => request.headers.has("Authorization"));
    expect(paidRequest).toBeDefined();
    if (!paidRequest) throw new Error("The client did not send a paid request.");
    const credential = paidRequest.headers.get("Authorization") ?? "";
    expect(data.receipt?.purchaseId).toMatch(/^pur_[0-9a-f]{64}$/);
    const reencoded = "Payment   " + credential.slice("Payment ".length);

    // Replay returns the archived observation without hitting facilitator.verify or settle again.
    verify.mockClear();
    verify.mockResolvedValue({ isValid: false, invalidReason: "authorization_already_used" });
    const replay = await app.fetch(new Request(paidRequest.url, {
      ...init, headers: { ...init.headers, Authorization: reencoded },
    }));
    expect(replay.status).toBe(200);
    expect(replay.headers.get("Payment-Receipt")).toBe(header);
    expect(await replay.json()).toMatchObject({ cachedPurchase: true, observationId: data.observationId });
    expect(verify).not.toHaveBeenCalled();
    expect(observe).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it.each(paymentUrls)("accepts a real x402 EIP-3009 credential and returns PAYMENT-RESPONSE on %s", async (url) => {
    const { app, client, settle, observe } = setup();
    const challenge = await app.request(url, init);
    const headers = new Headers(challenge.headers);
    headers.delete("WWW-Authenticate");
    const payment = await client.preparePayment(new Response(null, { status: 402, headers }), { request: init });
    const credential = await payment.createCredential();
    const paidInit = payment.setCredential(init, credential);
    const response = await app.request(url, paidInit);
    expect(response.status, await response.clone().text()).toBe(200);
    const receipt = Header.decodePaymentResponse(response.headers.get("PAYMENT-RESPONSE") ?? "");
    expect(receipt).toMatchObject({ success: true, payer: account.address, network: "eip155:84532" });
    const data: ObserveGatewayResponse = await response.json();
    expect(data.receipt).toMatchObject({ protocol: "x402", reference: receipt.transaction });
    const replay = await app.request(url, paidInit);
    expect(replay.status).toBe(200);
    for (const name of ["PAYMENT-RESPONSE", "Payment-Receipt"]) {
      expect(replay.headers.get(name)).toBe(response.headers.get(name));
    }
    expect(settle).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it("replays a standard x402 credential that re-encodes the same authorization without calling facilitator again", async () => {
    const { app, client, verify, settle } = setup();
    const challenge = await app.request(url, init);
    const headers = new Headers(challenge.headers);
    headers.delete("WWW-Authenticate");
    const payment = await client.preparePayment(new Response(null, { status: 402, headers }), { request: init });
    const signed = Header.decodePaymentSignature(await payment.createCredential());
    const { extensions: _extensions, ...standard } = signed;
    const response = await app.request(url, {
      ...init, headers: { ...init.headers, "PAYMENT-SIGNATURE": Header.encodePaymentSignature(standard) },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(settle).toHaveBeenCalledOnce();

    verify.mockClear();
    const reencoded = Header.encodePaymentSignature(signed);
    const replay = await app.request(url, {
      ...init, headers: { ...init.headers, "PAYMENT-SIGNATURE": reencoded },
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ cachedPurchase: true });
    expect(verify).not.toHaveBeenCalled();
    expect(settle).toHaveBeenCalledOnce();
  });

  it.each([
    [501, "unsupported_evidence"],
    [429, "rate_limited"],
    [502, "prover_unreachable"],
    [504, "prover_timeout"],
  ])("does not settle on HTTP %i from the prover", async (httpStatus, code) => {
    const { app, client, observe, settle, store } = setup({
      ok: false, httpStatus, durationMs: 1, failure: { stage: "prover", code, message: "Prover unavailable." },
    });
    const credential = await mppCredential(client);
    const response = await app.request(url, { ...init, headers: { ...init.headers, Authorization: credential } });
    expect(response.status).toBe(httpStatus);
    expect(await response.json()).toMatchObject({ code, charged: false });
    const jobId = response.headers.get("X-NanoFetch-Job-Id") ?? "";
    expect(await store.getJob(jobId)).toMatchObject({ status: "failed", error: { charged: false } });
    expect(observe).toHaveBeenCalledOnce();
    expect(settle).not.toHaveBeenCalled();
  });

  it("rejects a tampered MPP challenge before the facilitator or prover", async () => {
    const { app, client, observe, verify, settle } = setup();
    const original = Credential.deserialize(await mppCredential(client));
    const credential = Credential.serialize({
      ...original, challenge: { ...original.challenge, id: "not-a-challenge-issued-by-this-server" },
    });
    const response = await app.request(url, { ...init, headers: { ...init.headers, Authorization: credential } });
    expect(response.status).toBe(402);
    expect(verify).not.toHaveBeenCalled();
    expect(observe).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  it("rejects a failing facilitator check before the prover", async () => {
    const { app, client, observe, verify, settle } = setup();
    verify.mockResolvedValue({ isValid: false, invalidReason: "insufficient_funds" });
    const credential = await mppCredential(client);
    const response = await app.request(url, { ...init, headers: { ...init.headers, Authorization: credential } });
    expect(response.status).toBe(402);
    expect(verify).toHaveBeenCalledOnce();
    expect(observe).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  it("does not settle when the evidence does not decode or the archive fails", async () => {
    const malformed = setup({ ...success, envelope: { ...fixture, publicPayload: "bad" } });
    const unavailable = setup();
    vi.spyOn(unavailable.store, "saveObservation").mockRejectedValue(new Error("R2 is unavailable"));
    for (const { app, client, settle, store } of [malformed, unavailable]) {
      const credential = await mppCredential(client);
      const response = await app.request(url, { ...init, headers: { ...init.headers, Authorization: credential } });
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ charged: false });
      expect(settle).not.toHaveBeenCalled();
      expect(await store.listObservations()).toEqual([]);
    }
  });

  it("settles once when paid requests arrive at the same time", async () => {
    const { app, client, settle } = setup();
    const credential = await mppCredential(client);
    const paidInit = { ...init, headers: { ...init.headers, Authorization: credential } };
    const responses = await Promise.all([app.request(url, paidInit), app.request(url, paidInit)]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it("does not retry an uncertain settlement", async () => {
    const { app, client, settle, observe } = setup();
    settle.mockRejectedValue(new Error("Facilitator lost its connection after broadcast"));
    const credential = await mppCredential(client);
    const paidInit = { ...init, headers: { ...init.headers, Authorization: credential } };
    const first = await app.request(url, paidInit);
    expect(first.status).toBe(502);
    expect(await first.json()).toMatchObject({ code: "settlement_unknown" });
    const jobId = first.headers.get("X-NanoFetch-Job-Id") ?? "";
    const job = await app.request(`/v1/jobs/${jobId}`);
    const { observationId } = await job.json();
    expect(observationId).toMatch(/^obs_/);
    expect((await app.request(`/v1/archive/${observationId}`)).status).toBe(404);
    expect(await (await app.request("/v1/archive")).json()).toEqual({ observations: [], count: 0 });
    const retry = await app.request(url, paidInit);
    expect(retry.status).toBe(409);
    expect(await retry.json()).toMatchObject({ code: "purchase_pending" });
    expect(settle).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it("rejects tampered Nitro attestations before settlement and preserves paid 200 on DB blip", async () => {
    const forged = { ...fixture, proof: "YWJj" };
    const { app: forgedApp, client: forgedClient, settle: forgedSettle, store: forgedStore } = setup({
      ok: true, envelope: forged, durationMs: 1,
    });
    const forgedRes = await forgedApp.request(url, {
      ...init, headers: { ...init.headers, Authorization: await mppCredential(forgedClient) },
    });
    expect(forgedRes.status).toBe(502);
    expect(await forgedRes.json()).toMatchObject({ stage: "proof", code: "invalid_evidence", charged: false });
    expect(forgedSettle).not.toHaveBeenCalled();
    expect(await forgedStore.listObservations()).toEqual([]);

    const { app, client, settle, store } = setup();
    vi.spyOn(store, "recordSettledPurchase").mockRejectedValue(new Error("Transient D1 write failure"));
    const paid = await app.request(url, {
      ...init, headers: { ...init.headers, Authorization: await mppCredential(client) },
    });
    expect(paid.status).toBe(200);
    expect(paid.headers.get("Payment-Receipt")).toBeTruthy();
    expect(settle).toHaveBeenCalledOnce();
  });

  it("rejects unsigned replay spoofing and reconciles settled pending purchases on-chain", async () => {
    const txHash = ("0x" + "a".repeat(64)) as `0x${string}`;
    const verifyOnChainSettlement = vi.fn(async () => ({ transaction: txHash }));
    const store = new MemoryStore();
    const { app, client, settle } = setup(success, store, { verifyOnChainSettlement });
    const credential = await mppCredential(client);
    const decoded = Credential.deserialize(credential);

    // First run: facilitator loses connection after broadcast -> pending purchase left in DB.
    settle.mockRejectedValueOnce(new Error("Facilitator lost its connection after broadcast"));
    const first = await app.request(url, { ...init, headers: { ...init.headers, Authorization: credential } });
    expect(first.status).toBe(502);
    expect(await first.json()).toMatchObject({ code: "settlement_unknown" });

    // Spoofed signature copying same EIP-3009 tuple MUST NOT bypass auth or retrieve/reconcile pending purchase.
    const spoofed = Credential.serialize({
      ...decoded,
      payload: { ...(decoded.payload as Record<string, unknown>), signature: "0x" + "11".repeat(65) },
    });
    const proposedSpoof = `job_${crypto.randomUUID()}`;
    const spoofRes = await app.request(`${url}?jobId=${proposedSpoof}`, {
      ...init, headers: { ...init.headers, Authorization: spoofed },
    });
    expect(spoofRes.status).toBe(402);
    expect(spoofRes.headers.get("X-NanoFetch-Job-Id")).not.toBe(proposedSpoof);
    expect(verifyOnChainSettlement).not.toHaveBeenCalled();

    // Persistence failure during recovery must return 502 instead of 200 with missing archive receipt.
    const persistSpy = vi.spyOn(store, "recordSettledPurchase").mockRejectedValueOnce(new Error("DB write failed"));
    const failedPersist = await app.request(url, { ...init, headers: { ...init.headers, Authorization: credential } });
    expect(failedPersist.status).toBe(502);
    expect(await failedPersist.json()).toMatchObject({ code: "archive_failed", charged: true });
    persistSpy.mockRestore();

    // Legitimate payer replay reconciles via on-chain settlement proof with real Payment-Receipt headers.
    const validReplay = await app.request(url, { ...init, headers: { ...init.headers, Authorization: credential } });
    expect(validReplay.status).toBe(200);
    expect(Receipt.fromResponse(validReplay).reference).toBe(txHash);
    const validBody: ObserveGatewayResponse = await validReplay.json();
    expect(validBody.cachedPurchase).toBe(true);
    expect(validBody.receipt).toMatchObject({ status: "settled", reference: txHash });
    expect(verifyOnChainSettlement).toHaveBeenCalledTimes(2);
    expect(settle).toHaveBeenCalledTimes(1);
    expect((await app.request(`/v1/archive/${validBody.observationId}`)).status).toBe(200);
  });

  it("verifies AuthorizationUsed + USDC Transfer receipt via JSON-RPC and ignores canceled authorizations", async () => {
    const store = new MemoryStore();
    const { app, client, settle } = setup(success, store, { rpcUrl: "https://rpc.example" });
    const challenge = await app.request(url, init);
    const headers = new Headers(challenge.headers);
    headers.delete("WWW-Authenticate");
    const payment = await client.preparePayment(new Response(null, { status: 402, headers }), { request: init });
    const credential = await payment.createCredential();
    const paidInit = payment.setCredential(init, credential);
    const parsed = Header.decodePaymentSignature(credential);
    const auth = (parsed.payload as { authorization: { from: `0x${string}`; nonce: `0x${string}` } }).authorization;

    settle.mockRejectedValueOnce(new Error("Facilitator lost its connection after broadcast"));
    const first = await app.request(url, paidInit);
    expect(first.status).toBe(502);

    const txHash = ("0x" + "b".repeat(64)) as `0x${string}`;
    const authUsedTopic = keccak256(toBytes("AuthorizationUsed(address,bytes32)"));
    const transferTopic = keccak256(toBytes("Transfer(address,address,uint256)"));
    const paddedFrom = pad(auth.from, { size: 32 });
    const paddedRecipient = pad(recipient, { size: 32 });
    let mode: "empty" | "wrong-recipient" | "reverted" | "settled" = "empty";

    try {
      vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, reqInit?: RequestInit) => {
        const rpc = JSON.parse(String(reqInit?.body)) as { id: number; method: string };
        let rpcResult: unknown = null;
        if (rpc.method === "eth_blockNumber") rpcResult = "0x100";
        else if (rpc.method === "eth_getLogs") {
          rpcResult = mode === "empty" ? [] : [{ address: PAYMENT_ASSET.address, transactionHash: txHash, removed: false }];
        } else if (rpc.method === "eth_getTransactionReceipt") {
          if (mode === "reverted") {
            rpcResult = { status: "0x0", logs: [] };
          } else {
            const transferTo = mode === "wrong-recipient"
              ? pad("0x000000000000000000000000000000000000dead", { size: 32 })
              : paddedRecipient;
            rpcResult = {
              status: "0x1",
              logs: [
                { address: PAYMENT_ASSET.address, removed: false, topics: [authUsedTopic, paddedFrom, auth.nonce], data: "0x" },
                { address: PAYMENT_ASSET.address, removed: false, topics: [transferTopic, paddedFrom, transferTo], data: toHex(10000n, { size: 32 }) },
              ],
            };
          }
        }
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: rpcResult });
      }));

      for (const badMode of ["empty", "reverted", "wrong-recipient"] as const) {
        mode = badMode;
        const res = await app.request(url, paidInit);
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ code: "purchase_pending" });
      }

      mode = "settled";
      const replay = await app.request(url, paidInit);
      expect(replay.status, await replay.clone().text()).toBe(200);
      expect(Header.decodePaymentResponse(replay.headers.get("PAYMENT-RESPONSE") ?? "")).toMatchObject({
        success: true, transaction: txHash, network: "eip155:84532", payer: account.address,
      });
      expect(Receipt.fromResponse(replay).reference).toBe(txHash);
      const body: ObserveGatewayResponse = await replay.json();
      expect(body.cachedPurchase).toBe(true);
      expect((await app.request(`/v1/archive/${body.observationId}`)).status).toBe(200);
      expect(settle).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("resumes a stale pre-settlement reservation without getting stuck at HTTP 409", async () => {
    let now = 1796434290500;
    const store = new MemoryStore();
    const { app, client, settle } = setup(success, store, { nowMs: () => now });
    const credential = await mppCredential(client);
    const paidInit = { ...init, headers: { ...init.headers, Authorization: credential } };

    // Simulate a Worker crash right after claiming "reserved" and before transitioning to "pending" / calling settleMppx.
    const crashSpy = vi.spyOn(store, "saveObservation").mockRejectedValueOnce(new Error("Simulated abrupt termination"));
    const failed = await app.request(url, paidInit);
    expect(failed.status).toBe(502);
    crashSpy.mockRestore();

    // Force the purchase back to "reserved" at `now` as if the isolate died before the catch block ran.
    const existing = [...((store as unknown as { purchases: Map<string, { purchaseId: string; observationId: string }> }).purchases.values())][0]!;
    await store.upsertPurchase({
      purchaseId: existing.purchaseId, payer: account.address, protocol: "mpp", amount: "0.01", asset: "USDC",
      txHash: null, receipt: null, observationId: existing.observationId, status: "reserved", createdAtMs: now,
    });
    expect(settle).not.toHaveBeenCalled();

    // Immediately retrying while the reservation lease is still fresh returns 409 (charged: false).
    const freshRetry = await app.request(url, paidInit);
    expect(freshRetry.status).toBe(409);
    expect(await freshRetry.json()).toMatchObject({ code: "purchase_pending", charged: false });
    expect(settle).not.toHaveBeenCalled();

    // After the reservation TTL elapses (31s), the retry reclaims the stale reservation, saves, and settles cleanly.
    now += 31_000;
    const resumed = await app.request(url, paidInit);
    expect(resumed.status, await resumed.clone().text()).toBe(200);
    expect(settle).toHaveBeenCalledTimes(1);
    const body: ObserveGatewayResponse = await resumed.json();
    expect(await store.getObservation(body.observationId)).toMatchObject({ receipt: { status: "settled" } });
  });
});
