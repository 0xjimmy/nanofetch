import { test } from "bun:test";
import assert from "node:assert/strict";
import { createNanoFetchClient } from "@nanofetch/sdk";
import { createMemoryGatewayStore } from "../src/cloudflare/store.ts";
import { reading } from "../src/feed-meta.ts";
import { handleApiRequest } from "../src/routes/api/index.ts";

test("the SDK verifies live observations and paid history for every curated feed", async () => {
  const store = await createMemoryGatewayStore();
  const client = createNanoFetchClient({
    baseUrl: "https://local.test",
    requestFetch: (url, init) => handleApiRequest(new Request(url, init), store),
  });
  const feeds = await client.getFeeds();
  assert.equal(feeds.length, 27);
  for (const feed of feeds) {
    const live = await client.observe({ policyHash: feed.policyHash, observedAfterMs: Date.now() - 60_000 });
    const page = await client.getHistory({ policyHash: feed.policyHash, from: 1, to: live.observedAtMs + 1, limit: 2 });
    assert.equal(page.items.length, 2);
    assert.deepEqual(page.items[0], live);
    const display = reading(live.payload, feed);
    assert.ok(Number.isFinite(display.value));
    if (feed.label === "New York temperature") assert.ok(display.value < 0);
  }
});
