import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isValidStageName, loadConfig, publicAccess, validateConfig } from "./config.ts";

describe("nanofetch.config.json schema validation", () => {
  it("accepts the repository's default nanofetch.config.json", () => {
    const { config } = loadConfig();
    assert.equal(config.schemaVersion, 1);
    assert.equal(config.variant.id, "nanofetch");
    assert.equal(config.cloudflare.productionDomain, "nanofetch.dev");
  });

  it("rejects unknown fields, bad prices, invalid VK hashes, and incomplete custom payment assets", () => {
    const { config } = loadConfig();
    const res1 = validateConfig({ ...config, extraField: true });
    assert.equal(res1.valid, false);
    assert.ok(res1.errors.some((e) => e.includes("extraField")));

    const badPay = structuredClone(config);
    badPay.gateway.payments.preset = "custom";
    assert.ok(badPay.gateway.access.x402);
    badPay.gateway.access.x402.observation.amount = "not-a-number";
    badPay.trust.proofRelease.vkSha256 = "short";
    const res2 = validateConfig(badPay);
    assert.equal(res2.valid, false);
    assert.ok(res2.errors.some((e) => e.includes("gateway.payments.custom")));
    assert.ok(res2.errors.some((e) => e.includes("gateway.access")));
    assert.ok(res2.errors.some((e) => e.includes("vkSha256")));
  });

  it("validates stage names strictly", () => {
    assert.equal(isValidStageName("production"), true);
    assert.equal(isValidStageName("dev-alice-1"), true);
    assert.equal(isValidStageName("BadStage"), false);
    assert.equal(isValidStageName("1starts-digit"), false);
    assert.equal(isValidStageName("a".repeat(33)), false);
  });
});

const hash = "0x" + "ab".repeat(32);
const deployment = {
  name: "test",
  collector: { provider: "nitro", image: "0x" + "aa".repeat(32), sessionTtlSeconds: 86400 },
  verifier: { manifest: "0x" + "bb".repeat(32) },
};

it("checks artifact pins and schedules with the same loader as the repository config", () => {
  const { config } = loadConfig();
  const gateway = { ...config.gateway, approvedSources: [hash], limits: { maxSteps: 8192 } };
  const raw = { ...config, deployment, gateway, tracked: [{ policyHash: hash }] };
  const parsed = validateConfig(raw);
  assert.ok(parsed.valid);
  assert.deepEqual(parsed.config, raw);
  gateway.limits.maxSteps = 1;
  assert.equal(parsed.config.gateway.limits.maxSteps, 8192);
  assert.ok(validateConfig({ ...raw, tracked: [{ policyHash: hash, intervalSeconds: 10 }] }).valid);

  for (const patch of [
    { schemaVersion: 2 }, { version: 1 }, { $schema: undefined },
    { deployment: { ...deployment, verifier: { manifest: "latest" } } },
    { deployment: { ...deployment, collector: { ...deployment.collector, sessionTtlSeconds: 86401 } } },
    { deployment: { ...deployment, collector: { ...deployment.collector, image: "latest" } } },
    { tracked: [...raw.tracked, { policyHash: hash, intervalSeconds: 15 }] },
    { tracked: [{ policyHash: hash, intervalSeconds: 0 }] },
    { tracked: [{ policyHash: hash, intervalSeconds: undefined }] },
    { tracked: [{ policyHash: deployment.collector.image }] },
  ]) assert.equal(validateConfig({ ...raw, ...patch }).valid, false);
});

it("publishes only enabled methods and keeps operator settings private", () => {
  const { config } = loadConfig();
  const terms = publicAccess(config);
  assert.deepEqual(terms, { version: 1, methods: config.gateway.access });
  const api = { units: 5, windowSeconds: 60 };
  config.gateway.access = { api };
  assert.deepEqual(publicAccess(config), { version: 1, methods: { api } });
  assert.equal(terms.methods.api?.units, 100);
});

it("rejects invalid gateway limits, sources, and access settings", () => {
  const { config } = loadConfig();
  for (const patch of [
    { limits: { maxSteps: 16385 } }, { limits: { maxBodyBytes: 1048577 } }, { limits: { extra: true } },
    { limits: { timeoutMs: 20000, maxRequestDurationMs: 10000 } },
    { deadlineSeconds: 0 }, { maxFutureSkewMs: -1 }, { maxLiveAgeSeconds: 1.2 },
    { approvedSources: [hash, hash] }, { approvedSources: ["https://localhost"] },
    { auth: {} }, { access: {} }, { admin: "private" },
    { access: { api: { units: 5, windowSeconds: 60, token: "private" } } },
  ]) {
    const result = validateConfig({ ...config, gateway: { ...config.gateway, ...patch } });
    assert.equal(result.valid, false);
    assert.doesNotMatch(result.errors.join(" "), /private/);
  }
});
