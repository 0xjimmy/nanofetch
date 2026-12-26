import { test } from "bun:test";
import assert from "node:assert/strict";
import { catalog } from "../src/catalog";
import { createPreviewHandler } from "../src/routes/api/preview";
import { handleApiRequest } from "../src/routes/api";
import { createMemoryGatewayStore } from "../src/cloudflare/store";
import { reading } from "../src/feed-meta";
import { matchesFeed } from "../src/ui/lib/feeds";

const url = catalog[0]!.policy.transport.url;
function preview(body: unknown, headers?: Record<string, string>) {
  return new Request("https://local.test/api/preview", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

test("preview only accepts an exact public catalog request", async () => {
  let count = 0;
  const serve = createPreviewHandler(async () => { count++; return Response.json({}); });
  for (const body of [
    { method: "GET", url: "https://localhost/" }, { method: "POST", url },
    { method: "GET", url, headers: [] }, { method: "GET", url: url + "&private=1" },
    { method: "GET", url, body: "" }, '{"method":"GET","url":"ignored","url":"' + url + '"}',
  ]) assert.equal((await serve(preview(body))).status, 400);
  assert.equal((await serve(preview(" ".repeat(8193)))).status, 413);
  assert.equal((await serve(preview({ method: "GET", url }, { Origin: "https://other.test" }))).status, 403);
  assert.equal(count, 0);
});

test("preview strips credentials and upstream headers and caches by full URL for 24 hours", async () => {
  let now = 1_800_000_000_000;
  const calls: string[] = [];
  const serve = createPreviewHandler(async (target, init) => {
    calls.push(target);
    assert.equal(init.redirect, "manual");
    assert.equal(init.credentials, "omit");
    assert.deepEqual([...new Headers(init.headers).keys()].sort(), ["accept", "user-agent"]);
    return Response.json({ price: 42, nested: { token: "secret" } }, { headers: { "Set-Cookie": "private" } });
  }, () => now);
  const get = (target = url) => serve(preview({ method: "GET", url: target }, { Authorization: "private", Cookie: "private" }));
  const result = await get();
  assert.equal(result.headers.get("Set-Cookie"), null);
  assert.equal(result.headers.get("Cache-Control"), "private, no-store");
  const saved = { fetchedAtMs: now, data: { price: 42, nested: {} } };
  assert.deepEqual(await result.json(), saved);
  now += 86_399_999;
  assert.deepEqual(await (await get()).json(), saved);
  const other = catalog[1]!.policy.transport.url;
  await get(other);
  now += 1;
  await get();
  assert.deepEqual(calls, [url, other, url]);
});

test("preview stops at redirects and rejects invalid or oversized responses", async () => {
  for (const response of [
    Response.redirect("https://other.test"), new Response("not JSON"),
    Response.json({ message: "x".repeat(65536) }), new Response("private error", { status: 500 }),
  ]) {
    const serve = createPreviewHandler(async () => response);
    const result = await serve(preview({ method: "GET", url }));
    assert.equal(result.status, 502);
    assert.doesNotMatch(await result.text(), /other.test|private error/);
  }
});

test("public summaries preserve signed temperatures and omit receipt material", async () => {
  const store = await createMemoryGatewayStore();
  const response = await handleApiRequest(new Request("https://local.test/api/feeds/summary"), store);
  const summaries = await response.json();
  assert.equal(summaries.length, catalog.length);
  assert.doesNotMatch(JSON.stringify(summaries), /keyHash|signature|registrationProof/);
  const { items, feed } = summaries[16];
  assert.equal(reading(items[0].payload, feed).value, -2.4);
  assert.deepEqual(store.feeds.filter(f => matchesFeed(f, "binance btc futures mark", "All")).map(f => f.label),
    ["Binance BTC/USDT perpetual mark"]);
});

test("series includes observations beyond the first page and bounds the bucket count", async () => {
  const from = 1_800_000_000_000;
  let now = from;
  const store = await createMemoryGatewayStore(() => now);
  for (let i = 0; i < 104; i++) { now += 10_000; store.tick(); }
  const get = (bucket: number) => handleApiRequest(new Request("https://local.test/api/feeds/" +
    store.feeds[0]!.policyHash + "/series?from=" + from + "&to=" + (now + 1) + "&bucket=" + bucket), store);
  assert.equal((await get(1)).status, 400);
  const { items } = await (await get(10_000)).json();
  assert.equal(items.length, 105);
  assert.equal(items[0].time, from);
  assert.equal(items.at(-1).time, now);
});

test("only the catalog read-only POST body can reach Hyperliquid", async () => {
  const { method, url, body } = catalog.find(entry => entry.symbol === "BTCHL")!.policy.transport;
  let calls = 0;
  const serve = createPreviewHandler(async (target, init) => {
    calls++;
    assert.equal(target, url);
    assert.equal(init.method, "POST");
    assert.equal(init.body, body);
    return Response.json([{ coin: "BTC", px: "50000" }]);
  });
  assert.equal((await serve(preview({ method, url, body: "{}" }))).status, 400);
  assert.equal((await serve(preview({ method, url, body }))).status, 200);
  assert.equal(calls, 1);
});
