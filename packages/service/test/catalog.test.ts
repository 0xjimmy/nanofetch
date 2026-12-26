import { test } from "bun:test";
import assert from "node:assert/strict";
import { hashPolicy, parsePolicy } from "@nanofetch/sdk";
import { catalog } from "../src/catalog.ts";

test("catalog has distinct public requests and valid V1 policies", async () => {
  const symbols = new Set<string>();
  const hashes = new Set<string>();
  const urls = new Set<string>();
  for (const { symbol, policy, example, intervalSeconds } of catalog) {
    assert.deepEqual(parsePolicy(policy), policy, symbol);
    const { transport } = policy;
    const url = new URL(transport.url);
    assert.equal(url.href, transport.url);
    assert.equal(url.username + url.password + url.hash + url.port, "");
    assert.equal(transport.method, symbol === "BTCHL" ? "POST" : "GET");
    assert.deepEqual(transport.headers ?? [], url.hostname === "api.github.com"
      ? [{ k: "user-agent", v: "NanoFetch" }] : []);
    assert.ok(Buffer.byteLength(JSON.stringify(example)) < transport.maxBodyBytes);
    assert.ok(Number.isSafeInteger(intervalSeconds) && intervalSeconds > 0);
    symbols.add(symbol);
    hashes.add(await hashPolicy(policy));
    urls.add(url.href);
  }
  assert.equal(symbols.size, catalog.length);
  assert.equal(hashes.size, catalog.length);
  assert.equal(urls.size, catalog.length);
  assert.deepEqual([...symbols], [
    "BTC", "ETH", "SOL", "BNB", "EUR", "GBP", "JPY", "AUD", "AAPL", "MSFT", "NVDA", "TSLA",
    "XAU", "XAG", "WTI", "BRENT", "NYC", "LON", "TYO", "AKL", "GITHUB", "ETHBLOCK", "USGS",
    "BTCBLOCK", "BTCSPOT", "BTCMARK", "BTCHL",
  ]);
});

test("examples contain the response fields used in outputs and guards", () => {
  for (const { symbol, policy: { program }, example } of catalog) {
    for (const expr of [...program.requires, ...program.outputs.map(output => output.expr)]) {
      const paths = expr.match(/\$(?:\.\w+|\[\d+\])+/g);
      assert.ok(paths, symbol);
      for (const path of paths) {
        let value = example;
        for (const key of path.match(/\w+/g) ?? []) {
          assert.ok(value && typeof value === "object" && Object.hasOwn(value, key), symbol + " " + path);
          value = Reflect.get(value, key);
        }
        assert.ok(typeof value === "string" || typeof value === "number", symbol);
      }
    }
  }
});
