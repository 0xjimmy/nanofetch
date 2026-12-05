import { readFileSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../../src/gateway/index.ts";
import { createPaymentGate } from "../../src/payments/index.ts";
import { sha256Hex } from "../../src/protocol/index.ts";
import { NoopProverCache } from "../../src/prover/index.ts";
import { MemoryStore } from "../../src/store/index.ts";
import type { ProverObserveEnvelope } from "../../src/types.ts";
import * as api from "../src/lib/api.ts";
import { archivedCommitments, archivedStartedAtMs } from "../src/lib/evidence.ts";
import { DEFAULT_VERIFIER_SELECTORS, payAndObserve, replayPaymentAttempt, submitCalldata } from "../src/lib/wallet.ts";
import type { SavedPaymentAttempt } from "../src/lib/wallet.ts";

const gateway = "https://nanofetch.example";
const apiKey = "nf_demo_local_key";
const body = {
  feed: "hyperliquid-perp-btc-mark",
  evidenceKind: "raw-nitro-v2",
  challenge: "39c13fc2ccace33f86ce3d808dc8756cfb34ba032ea368cca32f403d1351308d",
};
const account = privateKeyToAccount("0x0000000000000000000000000000000000000000000000000000000000000001");
const fixture: ProverObserveEnvelope = JSON.parse(readFileSync(
  new URL("../../../tee/verify/testdata/nitro-v2.json", import.meta.url), "utf8",
));

async function setup() {
  const store = new MemoryStore();
  await store.seedApiKey({
    keyHash: await sha256Hex(apiKey), quotaLimit: 2, quotaUsed: 0,
    disabled: false, label: "Web test", createdAtMs: 1,
  });
  const settle = vi.fn(async (_payload: unknown, requirements: { network: string }) => ({
    success: true, network: requirements.network, transaction: "0x" + "f".repeat(64),
  }));
  const observe = vi.fn(async (request: { evidenceKind?: string }) => request.evidenceKind === "raw-nitro-v2"
    ? { ok: true as const, envelope: fixture, durationMs: 0 }
    : {
      ok: false as const, httpStatus: 501, durationMs: 0,
      failure: { stage: "prover", code: "unsupported_evidence", message: "ZK is disabled." },
    });
  const app = createApp({
    store, runtime: "node-dev", cacheAdapter: new NoopProverCache(), nowMs: () => 1796434290500,
    prover: {
      configured: true, observe,
      async health() { return { ok: true, supportedEvidenceKinds: ["raw-nitro-v2"] }; },
    },
    paymentGate: createPaymentGate({
      realm: "nanofetch.example", recipient: "0x0000000000000000000000000000000000000002",
      secretKey: "test-only-secret-key-for-nanofetch",
      facilitator: { async verify() { return { isValid: true, payer: account.address }; }, settle },
    }),
  });
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => app.fetch(new Request(input, init)));
  return { observe, settle };
}

afterEach(() => vi.unstubAllGlobals());

it("reads discovery and unpaid payment terms without calling the prover", async () => {
  const { observe, settle } = await setup();
  expect((await api.getHealth(gateway)).prover.reachable).toBe(true);
  expect(await api.getPolicies(gateway)).toHaveLength(18);
  expect(await api.getCache(gateway)).toEqual([]);
  expect((await api.getOpenApi(gateway)).openapi).toBe("3.1.0");
  expect(await api.getLlmsTxt(gateway)).toMatch(/NanoFetch/);

  const unpaid = await api.postObserveRaw(gateway, body);
  expect(unpaid.status).toBe(402);
  expect(api.parsePaymentAuthenticate(unpaid.headers["WWW-Authenticate"] ?? "")).toMatchObject([
    { request: { amount: "1000" } },
  ]);
  expect(api.decodeBase64Json(unpaid.headers["PAYMENT-REQUIRED"] ?? "")).toMatchObject({
    accepts: [{ network: "eip155:84532", amount: "1000" }],
  });
  expect(observe).not.toHaveBeenCalled();
  expect(settle).not.toHaveBeenCalled();
});

it("tracks the API key quota, reads the job, and verifies the archived payload", async () => {
  const { observe } = await setup();
  const live = await api.postObserveRaw(gateway, body, { "X-API-Key": apiKey });
  expect(live.status, JSON.stringify(live.body)).toBe(200);
  expect(live.headers["X-RateLimit-Remaining"]).toBe("1");
  if (!api.isObservation(live.body)) throw new Error("Missing observation.");
  const job = await api.getJob(gateway, live.body.jobId);
  expect(job.status).toBe("completed");
  expect(job.steps).toHaveLength(6);
  expect(await api.getArchive(gateway)).toHaveLength(1);

  const saved = await api.getArchiveDetail(gateway, live.body.observationId);
  const canonicalPayload = saved.evidence.canonicalPayload;
  if (!canonicalPayload) throw new Error("Missing canonical payload.");
  expect(archivedCommitments(canonicalPayload)).toEqual({
    observationDigest: live.body.commitments.observationDigest, challenge: body.challenge,
  });
  expect(archivedStartedAtMs(canonicalPayload)).toBe(1796434289838);
  const checked = await api.postVerify(gateway, { feed: body.feed, canonicalPayload, expectedChallenge: body.challenge });
  expect(checked.ok).toBe(true);
  expect(checked.checks.map((check) => check.ok)).not.toContain(false);
  expect(observe).toHaveBeenCalledTimes(1);
});

it("signs a wallet payment on Base Sepolia and does not settle a failed ZK request", async () => {
  const { settle } = await setup();
  let chainId = "0x1";
  const request = vi.fn(async ({ method, params }: { method: string; params?: unknown[] }) => {
    switch (method) {
      case "eth_requestAccounts": return [account.address];
      case "eth_chainId": return chainId;
      case "wallet_switchEthereumChain": chainId = "0x14a34"; return null;
      case "eth_signTypedData_v4": return account.signTypedData(JSON.parse(String(params?.[1])));
      default: throw new Error(`Unexpected wallet method: ${method}`);
    }
  });
  vi.stubGlobal("window", { location: { origin: "https://demo.example" }, ethereum: { request } });
  let savedAttempt: SavedPaymentAttempt | undefined;
  const onAttempt = vi.fn((attempt: SavedPaymentAttempt) => { savedAttempt = attempt; });
  const proposedJobId = `job_${crypto.randomUUID()}`;
  const paid = await payAndObserve({
    baseUrl: gateway, body, maxAmount: "0.001", requestId: proposedJobId, onAttempt,
  });
  expect(paid.status, JSON.stringify(paid.body)).toBe(200);
  expect(paid.headers["X-NanoFetch-Job-Id"]).toBe(proposedJobId);
  expect(paid.body).toMatchObject({ jobId: proposedJobId });
  expect(paid.headers["Payment-Receipt"] || paid.headers["PAYMENT-RESPONSE"]).toBeTruthy();
  expect(chainId).toBe("0x14a34");
  expect(onAttempt).toHaveBeenCalledTimes(1);
  expect(settle).toHaveBeenCalledTimes(1);
  if (!savedAttempt) throw new Error("Expected saved payment attempt");

  // Replaying a previously sent signed credential recovers the paid observation with zero extra wallet/settle calls.
  const replayed = await replayPaymentAttempt(savedAttempt);
  expect(replayed.status).toBe(200);
  expect(replayed.body).toMatchObject({ cachedPurchase: true });
  expect(settle).toHaveBeenCalledTimes(1);

  const zk = await payAndObserve({
    baseUrl: gateway, body: { ...body, evidenceKind: "zk" },
    maxAmount: "0.01", requestId: `job_${crypto.randomUUID()}`, onAttempt,
  });
  expect(zk.status, JSON.stringify(zk.body)).toBe(501);
  expect(api.getFailure(zk.status, zk.body).charged).toBe(false);
  expect(settle).toHaveBeenCalledTimes(1);

  // Wallet intent pinning rejects mismatched verifyingContract and unpinned calldata submission.
  const wrongUsd = await payAndObserve({
    baseUrl: gateway, body, maxAmount: "0.0001", requestId: `job_${crypto.randomUUID()}`, onAttempt,
  }).then(() => "ok", (err: Error) => err.message);
  expect(wrongUsd).toMatch(/maxAmount|Exceeds|amount/i);
  await expect(submitCalldata({
    chainId: 84532, verifierAddress: "0x0000000000000000000000000000000000000003",
    trustedVerifierAddress: "0x0000000000000000000000000000000000000004", trustedChainId: 1,
    calldata: `${DEFAULT_VERIFIER_SELECTORS[0]}00`,
  })).rejects.toThrow(/chain/i);
  await expect(submitCalldata({
    chainId: 84532, verifierAddress: "0x0000000000000000000000000000000000000003",
    trustedVerifierAddress: "0x0000000000000000000000000000000000000004", trustedChainId: 84532,
    calldata: `${DEFAULT_VERIFIER_SELECTORS[0]}00`,
  })).rejects.toThrow(/pinned/i);
  await expect(submitCalldata({
    chainId: 84532, verifierAddress: "0x0000000000000000000000000000000000000003",
    trustedVerifierAddress: "0x0000000000000000000000000000000000000003", trustedChainId: 84532,
    calldata: "0xdeadbeef",
  })).rejects.toThrow(/disallowed/i);

  // Valid pinned verifier calldata passes an explicit chain (never chain: null) and submits via wallet.
  const sentTx = ("0x" + "c".repeat(64)) as `0x${string}`;
  let sendCalls = 0;
  let forceWrongChainOnSend = false;
  const txRequest = vi.fn(async ({ method }: { method: string; params?: unknown[] }) => {
    switch (method) {
      case "eth_requestAccounts": return [account.address];
      case "eth_chainId": return forceWrongChainOnSend && sendCalls >= 2 ? "0x1" : "0x14a34";
      case "eth_sendTransaction": sendCalls += 1; return sentTx;
      default: throw new Error(`Unexpected wallet method: ${method}`);
    }
  });
  vi.stubGlobal("window", { location: { origin: "https://demo.example" }, ethereum: { request: txRequest } });
  const txHash = await submitCalldata({
    chainId: 84532, verifierAddress: "0x0000000000000000000000000000000000000003",
    trustedVerifierAddress: "0x0000000000000000000000000000000000000003", trustedChainId: 84532,
    calldata: `${DEFAULT_VERIFIER_SELECTORS[0]}00`,
  });
  expect(txHash).toBe(sentTx);
  expect(txRequest.mock.calls.filter(([req]) => req.method === "eth_chainId").length).toBeGreaterThanOrEqual(2);

  forceWrongChainOnSend = true;
  sendCalls = 2;
  await expect(submitCalldata({
    chainId: 84532, verifierAddress: "0x0000000000000000000000000000000000000003",
    trustedVerifierAddress: "0x0000000000000000000000000000000000000003", trustedChainId: 84532,
    calldata: `${DEFAULT_VERIFIER_SELECTORS[0]}00`,
  })).rejects.toThrow(/chain/i);
});
