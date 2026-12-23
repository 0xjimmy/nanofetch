import assert from "node:assert/strict";
import { exampleObservation, examplePolicy, exampleRegistration, mockSession } from "../src/gateway/fixtures.ts";
import { handleGatewayRequest } from "../src/gateway/router.ts";
import { createMemoryGatewayStore } from "../src/gateway/store.ts";
import {
  createNanoFetchClient, decodePayload, hashPolicy, verifyHistory, verifyLive, type HistoryPage, type ObservationResult,
  type PublicFeedValue, type TrackedFeed,
} from "../src/sdk/index.ts";

// The beta package also discovers this nested test suite.
const { test }: { test: (name: string, run: () => Promise<void>) => void } = typeof Bun === "undefined" ? await import("vitest") : await import("bun:test");
const { policyHash } = exampleObservation.request;
const unknown = "0x" + "ff".repeat(32);
const now = 1_800_000_010_000;
const range = `from=1&to=${now + 100}&limit=2`;
const history = `/history?policyHash=${policyHash}&${range}`;
const feed = "/feeds/" + policyHash;

function gateway() {
  const store = createMemoryGatewayStore(() => now);
  const get = (path: string, init?: RequestInit) =>
    handleGatewayRequest(new Request("https://local.test/v1" + path, init), { store });
  const observe = (body: unknown, headers: Record<string, string> = {}) =>
    get("/observe", { method: "POST", headers, body: JSON.stringify(body) });
  return { get, observe };
}

async function json<T>(response: Response): Promise<T> {
  assert.equal(response.status, 200);
  return response.json() as Promise<T>;
}

test("health, feeds, policy and session lookup", async () => {
  const { get } = gateway();
  const health = await json<Record<string, unknown>>(await get("/health"));
  assert.equal(health.mode, "mock-local");
  assert.equal(health.ready, true);
  assert.equal(health.awsConnected, false);
  assert.equal(health.teeConnected, false);
  const feeds = await json<TrackedFeed[]>(await get("/feeds"));
  assert.deepEqual(feeds.map(f => f.label), ["BTC/USD", "ETH/USD", "SOL/USD", "EUR/USD", "AAPL/USD", "XAU/USD", "NYC Temp", "GitHub Stars"]);
  assert.equal(feeds[0]?.policyHash, policyHash);
  assert.deepEqual(await json(await get("/policies/" + policyHash)), examplePolicy);
  assert.deepEqual(await json(await get("/sessions/" + exampleRegistration.session.keyHash)), exampleRegistration.session);
  assert.deepEqual(await json(await get("/sessions/" + mockSession.keyHash)), mockSession);
  assert.equal((await get("/sessions/" + unknown)).status, 404);
  assert.equal((await get("/policies/" + unknown)).status, 404);
});

test("public pages contain exactly two fields per value", async () => {
  const { get } = gateway();
  const latest = await json<PublicFeedValue>(await get(feed + "/latest"));
  const page = await json<HistoryPage<PublicFeedValue>>(await get(feed + "/history?" + range));
  assert.deepEqual(page.items[0], latest);
  assert.equal(page.items.length, 2);
  for (const value of page.items) assert.deepEqual(Object.keys(value).sort(), ["observedAtMs", "payload"]);
  assert.ok(page.nextCursor);
  assert.equal((await get(history + "&cursor=" + page.nextCursor)).status, 400);
  assert.equal((await get("/feeds/" + unknown + "/latest")).status, 404);
});

test("observe reuses eligible values and enforces the exclusive cutoff", async () => {
  const { observe } = gateway();
  const first = await json<ObservationResult>(await observe({ policy: examplePolicy, observedAfterMs: now - 1 }));
  const cached = await json(await observe({ policyHash, observedAfterMs: now - 1 }));
  assert.deepEqual(cached, first);
  const response = await observe({ policyHash, observedAfterMs: first.observedAtMs }, { "X-API-Key": "fixture" });
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("x-api-key"), "mock-local");
  const next = await json<ObservationResult>(response);
  assert.ok(next.observedAtMs > first.observedAtMs);
  assert.ok(verifyLive(next, mockSession, policyHash, { observedAfterMs: now, nowMs: now }).ok);
  assert.equal(verifyLive(next, mockSession, policyHash, { observedAfterMs: next.observedAtMs, nowMs: now }).ok, false);
});

test("inline mock policy enters paid history only", async () => {
  const { get, observe } = gateway();
  const policy = structuredClone(examplePolicy);
  policy.transport.url = "https://oracle.example/price?asset=ADA";
  const hash = await hashPolicy(policy);
  assert.equal((await get("/policies/" + hash)).status, 404);
  const result = await json(await observe({ policy, observedAfterMs: now - 1 }));
  assert.deepEqual(await json(await get("/policies/" + hash)), policy);
  assert.equal((await get("/feeds/" + hash + "/latest")).status, 404);
  assert.deepEqual(await json(await get(history.replace(policyHash, hash))), { items: [result], nextCursor: null });
});

test("invalid bodies, cutoffs and unknown hashes fail without a receipt", async () => {
  const { get, observe } = gateway();
  for (const observedAfterMs of [0, -1, 1.25, 2 ** 53, undefined, null, "42"]) {
    assert.equal((await observe({ policyHash, observedAfterMs })).status, 400);
  }
  for (const body of [null, [], {}, { policyHash, policy: examplePolicy }, { policy: {} }, { policyHash, extra: 0 }]) {
    assert.equal((await observe({ ...body, observedAfterMs: now })).status, 400);
  }
  const duplicate = `{"policyHash":"${policyHash}","observedAfterMs":1,"observedAfterMs":2}`;
  for (const body of [duplicate, "{", "null", "[]"]) {
    assert.equal((await get("/observe", { method: "POST", body })).status, 400);
  }
  const response = await observe({ policyHash: unknown, observedAfterMs: now });
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal((await response.json() as { error: { code: string } }).error.code, "POLICY_NOT_FOUND");
  const oversized = await get("/observe", { method: "POST", body: "x".repeat(66_561) });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.headers.get("cache-control"), "private, no-store");
  assert.equal((await oversized.json() as { error: { code: string } }).error.code, "PAYLOAD_TOO_LARGE");
});

test("SDK rejects malformed HTTP response structures", async () => {
  const client = createNanoFetchClient({
    baseUrl: "https://local.test",
    requestFetch: async () => Response.json({ items: "", nextCursor: 3 }),
  });
  await assert.rejects(client.getHistory({ policyHash, from: 1, to: 10 }), /Invalid history page/);
});

test("paid history binds cursor, range and snapshot across new observations", async () => {
  const { get, observe } = gateway();
  const response = await get(history);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const first = await json<HistoryPage>(response);
  assert.ok(first.nextCursor);
  assert.equal(first.items.length, 2);
  assert.ok(first.items.every(item => verifyHistory(item, mockSession, policyHash).ok));
  await observe({ policyHash, observedAfterMs: now });
  const path = history + "&cursor=" + first.nextCursor;
  const second = await json<HistoryPage>(await get(path));
  assert.deepEqual(second.items.map(row => row.observedAtMs), [now - 20_000, now - 30_000]);
  assert.deepEqual(await json(await get(`/history?policyHash=${policyHash}&from=1&to=2`)), { items: [], nextCursor: null });
  for (const invalid of [path.replace("limit=2", "limit=1"), history + "&cursor=bad", history + "&to=2",
    history + "&extra=1", history.replace("limit=2", "limit=101"), history.replace("from=1", "from=" + (now + 100))]) {
    assert.equal((await get(invalid)).status, 400);
  }
});

test("payment markers and idempotent retries", async () => {
  const { get, observe } = gateway();
  const body = { policyHash, observedAfterMs: now };
  const headers = { "Payment-Signature": "fixture" };
  const first = await observe(body, headers);
  assert.equal(first.headers.get("Payment-Response"), "mock-local");
  await observe({ policyHash, observedAfterMs: now + 1 });
  assert.deepEqual(await json(await observe(body, headers)), await json(first));
  assert.equal((await observe({ ...body, observedAfterMs: now + 1 }, headers)).status, 409);
  const page = await get(history, { headers: { Authorization: "Payment fixture" } });
  assert.equal(page.headers.get("Payment-Receipt"), "mock-local");
});

test("unknown routes and wrong methods return JSON errors", async () => {
  const { get } = gateway();
  for (const [path, status] of [["/unknown", 404], ["/observe", 405], ["/health?extra=1", 400]] as const) {
    const response = await get(path);
    assert.equal(response.status, status);
    assert.match(await response.text(), /"error":\{"code":".+","message":".+"\}/);
  }
});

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
  const { observe } = gateway();
  const result = await json<ObservationResult>(await observe({ policyHash, observedAfterMs: now - 1 }));
  const session = { ...mockSession, expiresAtMs: now + 1 };
  const outcome = verifyHistory(result, session, policyHash);
  assert.ok(outcome.ok && outcome.mock && outcome.mode === "history");
  assert.equal(verifyLive(result, session, policyHash, { nowMs: now + 1, observedAfterMs: now - 1 }).ok, false);
  assert.equal(verifyHistory(result, session, unknown).ok, false);
  assert.equal(verifyHistory({ ...result, signature: "" }, session, policyHash).ok, false);
});

if (typeof Bun !== "undefined") {
  test("SDK reads public values and verifies both paid routes over HTTP", async () => {
    const store = await createMemoryGatewayStore();
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: request => handleGatewayRequest(request, { store }),
    });
    try {
      const client = createNanoFetchClient({ baseUrl: server.url.href, apiKey: "fixture" });
      assert.ok((await client.getHealth()).ready);
      assert.equal((await client.getFeeds())[0]?.policyHash, policyHash);
      const policy = await client.getPolicy(policyHash);
      const latest = await client.getFeedLatest(policyHash);
      const live = await client.observe({ policy, observedAfterMs: latest.observedAtMs });
      assert.ok((await client.getSession(live.keyHash)).mock);
      const range = { from: latest.observedAtMs, to: live.observedAtMs + 1 };
      const page = await client.getHistory({ ...range, policyHash });
      assert.deepEqual(page.items[0], live);
      const values = await client.getFeedHistory(policyHash, range);
      assert.deepEqual(values.items[1], latest);
      await assert.rejects(client.getPolicy(unknown), { status: 404, code: "POLICY_NOT_FOUND" });
    } finally {
      await server.stop(true);
    }
  });
}
