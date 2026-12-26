import { test } from "bun:test";
import assert from "node:assert/strict";
import { hashPolicy } from "@nanofetch/sdk";
import { catalog } from "../src/catalog";
import { consumerCode } from "../src/routes/playground/consumers";
import { integrationCode } from "../src/routes/playground/integrate";

test("request examples bind a tracked hash or send the complete edited policy", async () => {
  const policy = catalog[0]!.policy;
  const hash = await hashPolicy(policy);
  for (const payment of ["API key", "MPP", "x402"]) {
    for (const http of [false, true]) {
      const props = { policy, ageMs: 1500, payment };
      const tracked = integrationCode(props, hash, http);
      assert.ok(tracked.includes(hash));
      assert.ok(tracked.includes("{ policyHash, observedAfterMs }"));
      assert.equal(tracked.includes("api.observe("), !http);
      assert.equal(tracked.includes("parseObservation("), http);
      assert.equal(tracked.includes("paidFetch"), payment !== "API key");
      assert.ok(tracked.includes("api.getSession(result.keyHash)"));
      const edited = integrationCode(props, undefined, http);
      assert.ok(edited.includes(policy.transport.url));
      assert.ok(edited.includes("{ policy, observedAfterMs }"));
      assert.doesNotMatch(edited, /mock-local|Payment mock/);
    }
  }
});

test("each consumer pins the edited policy and configured age", async () => {
  const policy = catalog[0]!.policy;
  const hash = await hashPolicy({ ...policy, time: { maxRequestDurationMs: 12000 } });
  assert.notEqual(hash, await hashPolicy(policy));
  const { ts, evm, svm } = consumerCode(hash, 1500);
  assert.ok(ts.includes(hash) && evm.includes(hash));
  assert.ok(ts.includes("maxLiveAgeMs: 1500"));
  assert.match(ts, /if \(session.mock\) throw/);
  assert.match(evm, /MAX_AGE_MS = 1500/);
  assert.match(evm, /atMs <= lastObservedMs/);
  assert.match(svm, /MAX_AGE_MS: u64 = 1500/);
  assert.match(svm, /at <= self.last_observed_ms\(\)/);
  assert.equal(svm.match(/0x[0-9a-f]{2}/g)?.map(byte => byte.slice(2)).join(""), hash.slice(2));
});
