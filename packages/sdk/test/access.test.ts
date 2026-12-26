import { test } from "bun:test";
import assert from "node:assert/strict";
import { authorizationTerms, parseAccess } from "../src/index.ts";

const observation = { asset: "USDC", network: "eip155:8453", amount: "1", expiresInSeconds: 30 };
const prices = { observation, historyPage: { ...observation, amount: "2" } };
const api = { units: 10, windowSeconds: 60 };
const methods = { api, x402: prices, mpp: prices };
const access = parseAccess({ version: 1, methods });

test("reject unsupported versions, disabled methods, invalid quotas and incomplete prices", () => {
  assert.throws(() => parseAccess({ version: 2, methods }));
  for (const invalid of [
    {}, { card: prices }, { api: false }, { api: { ...api, units: 0 } },
    { api: { ...api, windowSeconds: 1.5 } }, { mpp: { observation } }, { x402: { historyPage: observation } },
  ]) assert.throws(() => parseAccess({ version: 1, methods: invalid }));
  const disabled = parseAccess({ version: 1, methods: { api } });
  assert.throws(() => authorizationTerms(disabled, "x402", "observation"));
});

test("reject unsupported terms and credentials", () => {
  for (const patch of [
    { asset: "BTC" }, { network: "unknown" }, { recipient: "0x" + "0".repeat(40) },
    { recipient: "bad" }, { expiresInSeconds: 0 }, { expiresInSeconds: 2 ** 53 },
    { secret: "private" }, ...["0", "-1", "01", "1.1", "1e2", (2n ** 256n).toString(), 1].map(amount => ({ amount })),
  ]) assert.throws(() => parseAccess({
    version: 1, methods: { mpp: { ...prices, observation: { ...observation, ...patch } } },
  }));
});

test("bind authorization to the method, product and selected terms", () => {
  const original = authorizationTerms(access, "x402", "observation");
  assert.notEqual(original, authorizationTerms(access, "mpp", "observation"));
  for (const patch of [
    { network: "eip155:84532" }, { amount: "2" }, { recipient: "0x" + "1".repeat(40) }, { expiresInSeconds: 31 },
  ]) {
    const x402 = { ...prices, observation: { ...observation, ...patch } };
    const updated = parseAccess({ version: 1, methods: { x402 } });
    assert.notEqual(original, authorizationTerms(updated, "x402", "observation"));
    assert.equal(authorizationTerms(updated, "x402", "historyPage"), authorizationTerms(access, "x402", "historyPage"));
  }
  const changed = parseAccess({ version: 1, methods: { api: { ...api, units: 20 } } });
  assert.notEqual(authorizationTerms(access, "api", "observation"), authorizationTerms(changed, "api", "observation"));
});
