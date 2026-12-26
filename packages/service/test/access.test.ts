import { test } from "bun:test";
import assert from "node:assert/strict";
import { parseAccess } from "@nanofetch/sdk";
import { handleApiRequest } from "../src/routes/api/index.ts";

const terms = { version: 1, methods: { api: { units: 5, windowSeconds: 60 } } };
function request(binding: unknown, method = "GET", query = "") {
  return handleApiRequest(new Request("https://example.org/api/access" + query, {
    method, headers: { "X-API-Key": "private" },
  }), undefined, binding);
}

test("serve access without a store, credential reflection or payment", async () => {
  const response = await request(terms);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.has("Payment-Response"), false);
  assert.deepEqual(parseAccess(await response.json()), terms);
});

test("reject unexpected inputs and fail closed on missing or private bindings", async () => {
  for (const binding of [undefined, { ...terms, secret: "private" }, { version: 1, methods: {} }]) {
    const response = await request(binding);
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /private/);
  }
  assert.equal((await request(terms, "GET", "?key=private")).status, 400);
  const post = await request(terms, "POST");
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("Allow"), "GET");
});
