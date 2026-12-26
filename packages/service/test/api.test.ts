import { test } from "bun:test";
import assert from "node:assert/strict";
import { createMemoryGatewayStore, exampleObservation, examplePolicy, exampleRegistration, mockSession } from "../src/cloudflare/store.ts";
import { handleApiRequest } from "../src/routes/api/index.ts";
import {
  createNanoFetchClient, hashPolicy, verifyHistory, verifyLive, type HistoryPage, type ObservationResult,
  type PublicFeedValue, type TrackedFeed,
} from "@nanofetch/sdk";

const { policyHash } = exampleObservation.request;
const unknown = "0x" + "ff".repeat(32);
const now = 1_800_000_010_000;
const range = `from=1&to=${now + 100}&limit=2`;
const history = `/history?policyHash=${policyHash}&${range}`;
const feed = "/feeds/" + policyHash;

// The verifier test vector has two fields. Curated policies have their own output schemas.
function verificationStore(clock = Date.now) {
  const feed: TrackedFeed = {
    policyHash, category: "Crypto", label: "BTC/USD", source: "oracle.example", intervalSeconds: 10,
    schema: examplePolicy.program.outputs.map(({ name, solType }) => ({ name, solType })),
  };
  return createMemoryGatewayStore(clock, Promise.resolve([{ feed, policy: examplePolicy, price: 4.000001 }]));
}

function gateway() {
  const store = verificationStore(() => now);
  const get = (path: string, init?: RequestInit) =>
    handleApiRequest(new Request("https://local.test/api" + path, init), store);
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
  assert.deepEqual(feeds.map(f => f.label), ["BTC/USD"]);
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

test("observe stops a streamed request at the byte limit and rejects escaped duplicate keys", async () => {
  const { get } = gateway();
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(4096)); },
    cancel() { cancelled = true; },
  });
  const response = await get("/observe", { method: "POST", body });
  assert.equal(response.status, 413);
  assert.equal(cancelled, true);
  const duplicate = JSON.stringify({ policy: examplePolicy, observedAfterMs: now })
    .replace('"method":"GET"', String.raw`"method":"GET","meth\u006fd":"GET"`);
  assert.equal((await get("/observe", { method: "POST", body: duplicate })).status, 400);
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

test("worker unavailable mode returns consistent 503 across API and pages", async () => {
  if (!await Bun.file(new URL("../dist/server/index.js", import.meta.url)).exists()) {
    await Bun.$`bun run build`.cwd(new URL("..", import.meta.url).pathname);
  }
  const { default: worker } = await import("../src/cloudflare/worker.ts");
  const env = { NANOFETCH_MODE: "disabled" } as never;
  const ctx = {} as never;
  const health = await worker.fetch(new Request("https://local.test/api/health"), env, ctx);
  assert.equal(health.status, 503);
  const obs = await worker.fetch(new Request("https://local.test/api/observe", { method: "POST" }), env, ctx);
  assert.equal(obs.status, 503);
  assert.equal(obs.headers.get("cache-control"), "private, no-store");
  const status = await worker.fetch(new Request("https://local.test/status"), env, ctx);
  assert.equal(status.status, 503);
  const statusBody = await status.text();
  assert.match(statusBody, /Not ready/);
  assert.doesNotMatch(statusBody, />Ready</);
});

test("SDK reads public values and verifies both paid routes over HTTP", async () => {
  const store = await verificationStore();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: request => handleApiRequest(request, store),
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
