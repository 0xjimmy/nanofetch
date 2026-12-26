/// <reference types="bun" />
import { test } from "bun:test";
import assert from "node:assert/strict";
import exampleObservation from "../../../docs/examples/observation.json";
import exampleRegistration from "../../../docs/examples/registration.json";
import policy from "../../../docs/examples/policy.json";
import {
  createNanoFetchClient, createPolicyVerifier, decodePayload, encodeAbi, hashPolicy, mockDeploymentId, mockKeyHash, mockPublicKey, mockSignature,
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
    { ...policy.program, outputs: [{ name: "price", expr: "1", type: { array: "uint7" } }] },
  ]) {
    await assert.rejects(respondingWith({ ...policy, program }).getPolicy(policyHash), /Invalid/);
  }
  const feed = { policyHash, label: "BTC", category: "Crypto", source: "oracle.example", intervalSeconds: 1 };
  const schema = [{ name: "price", type: "uint128" }, { name: "data", type: "bytes" }];
  assert.deepEqual(await respondingWith([{ ...feed, schema }]).getFeeds(), [{ ...feed, schema }]);
  for (const type of ["uint0", "uint257", null, { tuple: [] }, { array: "bool", length: -1 }]) {
    const client = respondingWith([{ ...feed, schema: [{ name: "price", type }] }]);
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
      if (url.pathname === "/api/policies/" + policyHash) return Response.json(policy);
      return Response.json(mockSession);
    },
  });
  await assert.rejects(client.getHistory({ policyHash, from: 1, to: now + 1 }), /INVALID_MOCK_RECEIPT/);
  assert.deepEqual(paths, ["/api/history", "/api/policies/" + policyHash, "/api/sessions/" + mockKeyHash]);
});

test("policy verification binds signed values and duration without trusting incomplete sessions", async () => {
  const expected = structuredClone(examplePolicy);
  expected.program.outputs = [{ name: "temperature", type: "int32", expr: "int32(-125)" }];
  expected.time.maxRequestDurationMs = 300;
  expected.transport.timeoutMs = 300;
  const verifierPromise = createPolicyVerifier(expected);
  const payload = encodeAbi(expected.program.outputs, { temperature: -125n });
  expected.program.outputs[0]!.type = "uint32";
  expected.time.maxRequestDurationMs = 10_000;
  const verifier = await verifierPromise;
  const row = { ...mockResult, payload, startedAtMs: now - 300 };
  row.signature = mockSignature(verifier.policyHash, row);
  const limits = { observedAfterMs: now - 1, nowMs: now };
  assert.deepEqual(verifier.verifyLive(row, mockSession, limits),
    { ok: true, mode: "live", mock: true, values: { temperature: -125n } });
  assert.deepEqual(verifier.verifyHistory(row, mockSession),
    { ok: true, mode: "history", mock: true, values: { temperature: -125n } });
  assert.deepEqual(verifier.verifyLive(row, mockSession, { ...limits, observedAfterMs: now }),
    { ok: false, mock: true, error: "INVALID_CUTOFF" });
  assert.deepEqual(verifier.verifyHistory({ ...row, startedAtMs: now - 301 }, mockSession),
    { ok: false, mock: true, error: "INVALID_TIMES" });
  assert.deepEqual(verifier.verifyHistory(row, exampleRegistration.session),
    { ok: false, mock: false, error: "MISSING_REGISTRATION_PROOF" });
  assert.deepEqual(verifier.verifyLive(row, { ...mockSession, publicKey: exampleRegistration.session.publicKey }, limits),
    { ok: false, mock: false, error: "MISSING_REGISTRATION_PROOF" });
  await assert.rejects(createPolicyVerifier({ ...examplePolicy, time: { maxRequestDurationMs: Number.NaN } }), /maxRequestDurationMs/);
  await assert.rejects(createPolicyVerifier({ ...examplePolicy, time: { maxRequestDurationMs: 30_001 } }), /maxRequestDurationMs/);
  await assert.rejects(createPolicyVerifier({
    ...examplePolicy, program: { ...examplePolicy.program, outputs: [{ name: "bad", type: "uint7", expr: "1" }] },
  }), /Invalid ABI/);
});

test("paid client routes validate cutoffs, selectors and policy hashes before sending requests", async () => {
  let calls = 0;
  const client = createNanoFetchClient({
    baseUrl: "https://local.test",
    async requestFetch() { calls++; return Response.json({}); },
  });
  for (const observedAfterMs of [0, -1, 1.5, 2 ** 53]) {
    await assert.rejects(client.observe({ policyHash, observedAfterMs }), /observedAfterMs/);
  }
  await assert.rejects(
    client.observe({ policy: examplePolicy, policyHash, observedAfterMs: now } as never),
    /exactly one/,
  );
  await assert.rejects(client.observe({ observedAfterMs: now } as never), /exactly one/);
  await assert.rejects(client.getHistory({ policyHash: "0x1234", from: 1, to: 10 }), /32-byte hash/);
  assert.equal(calls, 0);
});

test("both paid routes reject a different policy or a payload outside the expected schema", async () => {
  const row = { ...mockResult, observedAtMs: Date.now(), startedAtMs: Date.now() - 100,
    payload: "0x" + "00".repeat(32) };
  row.signature = mockSignature(policyHash, row);
  for (const mismatch of [true, false]) {
    const client = createNanoFetchClient({
      baseUrl: "https://local.test",
      async requestFetch(url) {
        if (url.pathname.startsWith("/api/policies/")) {
          return Response.json(mismatch ? { ...policy, time: { maxRequestDurationMs: 15_000 } } : policy);
        }
        if (url.pathname.startsWith("/api/sessions/")) return Response.json(mockSession);
        return Response.json(url.pathname === "/api/observe" ? row : { items: [row], nextCursor: null });
      },
    });
    const error = mismatch ? /Policy hash mismatch/ : /INVALID_PAYLOAD/;
    await assert.rejects(client.observe({ policyHash, observedAfterMs: row.observedAtMs - 1 }), error);
    await assert.rejects(client.getHistory({ policyHash, from: 1, to: row.observedAtMs + 1 }), error);
  }
});
