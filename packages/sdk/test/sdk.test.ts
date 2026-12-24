/// <reference types="bun" />
import { test } from "bun:test";
import assert from "node:assert/strict";
import exampleObservation from "../../../docs/examples/observation.json";
import exampleRegistration from "../../../docs/examples/registration.json";
import policy from "../../../docs/examples/policy.json";
import {
  createNanoFetchClient, decodePayload, hashPolicy, mockDeploymentId, mockKeyHash, mockPublicKey, mockSignature,
  NanoFetchError, parsePolicy, verifyHistory, verifyLive,
} from "../src/index.ts";

const examplePolicy = parsePolicy(policy);
const { policyHash } = exampleObservation.request;
const unknown = "0x" + "ff".repeat(32);
const now = exampleObservation.result.observedAtMs;
const mockSession = {
  keyHash: mockKeyHash, deploymentId: mockDeploymentId, publicKey: mockPublicKey,
  issuedAtMs: 1, expiresAtMs: Number.MAX_SAFE_INTEGER, mock: true,
} as const;
const mockResult = {
  ...exampleObservation.result, keyHash: mockKeyHash, signature: mockSignature(policyHash, exampleObservation.result),
};

test("decode the review vector and reject incomplete registration", async () => {
  const { result } = exampleObservation;
  assert.equal(await hashPolicy(examplePolicy), policyHash);
  assert.deepEqual(decodePayload(result.payload), { price: 400000100n, priceUsd: "$4.00000100", tradeTimeMs: 1800000000000 });
  assert.throws(() => decodePayload(result.payload.replace("0x0", "0xf")));
  const rejection = { ok: false, mock: false, error: "MISSING_REGISTRATION_PROOF" };
  assert.deepEqual(verifyHistory(result, exampleRegistration.session, policyHash), rejection);
  assert.deepEqual(verifyLive(result, exampleRegistration.session, policyHash, exampleObservation.request), rejection);
});

test("historical mock values remain distinct from live ones", async () => {
  const result = mockResult;
  const live = verifyLive(result, mockSession, policyHash, { nowMs: now, observedAfterMs: now - 1 });
  assert.ok(live.ok && live.mock && live.mode === "live");
  assert.equal(verifyLive(result, mockSession, policyHash, { nowMs: now, observedAfterMs: now }).ok, false);
  const session = { ...mockSession, expiresAtMs: now + 1 };
  const outcome = verifyHistory(result, session, policyHash);
  assert.ok(outcome.ok && outcome.mock && outcome.mode === "history");
  assert.equal(verifyLive(result, session, policyHash, { nowMs: now + 1, observedAfterMs: now - 1 }).ok, false);
  assert.equal(verifyHistory(result, session, unknown).ok, false);
  assert.equal(verifyHistory({ ...result, signature: "" }, session, policyHash).ok, false);
});

test("SDK rejects malformed HTTP response structures", async () => {
  const client = createNanoFetchClient({
    baseUrl: "https://local.test",
    requestFetch: async () => Response.json({ items: "", nextCursor: 3 }),
  });
  await assert.rejects(client.getHistory({ policyHash, from: 1, to: 10 }), /Invalid history page/);
});

function respondingWith(value: unknown, status = 200) {
  return createNanoFetchClient({
    baseUrl: "https://local.test",
    requestFetch: async () => Response.json(value, { status }),
  });
}

test("the client validates nested policy, feed and session fields", async () => {
  assert.deepEqual(await respondingWith(policy).getPolicy(policyHash), policy);
  await assert.rejects(respondingWith(policy).getPolicy(unknown), /hash mismatch/);
  for (const program of [
    { ...policy.program, requires: [42] },
    { ...policy.program, bindings: { trade: false } },
    { ...policy.program, outputs: [{ name: "price", expr: "1", solType: { array: "uint7" } }] },
  ]) {
    await assert.rejects(respondingWith({ ...policy, program }).getPolicy(policyHash), /Invalid/);
  }
  const feed = { policyHash, label: "BTC", category: "Crypto", source: "oracle.example", intervalSeconds: 1 };
  for (const solType of ["uint0", "uint257", null, { tuple: [] }, { array: "bool", length: -1 }]) {
    const client = respondingWith([{ ...feed, schema: [{ name: "price", solType }] }]);
    await assert.rejects(client.getFeeds(), /Invalid/);
  }
  await assert.rejects(respondingWith(mockSession).getSession(unknown), /key hash mismatch/);
  await assert.rejects(respondingWith({ ...mockSession, mock: "yes" }).getSession(mockKeyHash), /Invalid/);
});

test("the client rejects malformed public values and preserves API errors", async () => {
  const value = { payload: mockResult.payload, observedAtMs: now };
  for (const bad of [{ ...value, payload: "0xabc" }, { ...value, observedAtMs: 2 ** 53 }, mockResult]) {
    await assert.rejects(respondingWith(bad).getFeedLatest(policyHash), /Invalid/);
  }
  const api = respondingWith({ error: { code: "UNAVAILABLE", message: "Retry later" } }, 503);
  await assert.rejects(api.getHealth(), error =>
    error instanceof NanoFetchError && error.status === 503 && error.code === "UNAVAILABLE" && error.message === "Retry later");
  await assert.rejects(respondingWith({ error: { code: 503 } }, 503).getHealth(), /Invalid error/);
});

test("paid history checks each receipt and keeps credentials off session requests", async () => {
  const paths: string[] = [];
  const client = createNanoFetchClient({
    baseUrl: "https://local.test",
    apiKey: "fixture",
    async requestFetch(url, init) {
      assert.equal(init.redirect, "error");
      paths.push(url.pathname);
      const headers = new Headers(init.headers);
      if (url.pathname === "/api/history") {
        assert.equal(headers.get("X-API-Key"), "fixture");
        assert.ok(headers.has("Idempotency-Key"));
        return Response.json({ items: [mockResult, { ...mockResult, signature: "0xaa" }], nextCursor: null });
      }
      assert.equal(headers.has("X-API-Key"), false);
      return Response.json(mockSession);
    },
  });
  await assert.rejects(client.getHistory({ policyHash, from: 1, to: now + 1 }), /INVALID_MOCK_RECEIPT/);
  assert.deepEqual(paths, ["/api/history", "/api/sessions/" + mockKeyHash]);
});
