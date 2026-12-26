import assert from "node:assert/strict";
import { test } from "node:test";
import example from "../../docs/examples/config.v1.json" with { type: "json" };
import { loadConfig, parseV1Config, publicAccess, validateConfig } from "./config.ts";

const { gateway, collector, tracked } = example;

test("beta and V1 configs use separate loaders", () => {
  const beta = loadConfig().config;
  assert.equal(validateConfig(beta).valid, true);
  assert.throws(() => parseV1Config(beta));
  assert.equal(validateConfig(example).valid, false);
  assert.deepEqual(parseV1Config(example), example);
});

test("publish only the enabled access methods, without operator settings", () => {
  const raw = structuredClone(example);
  const config = parseV1Config(raw);
  raw.gateway.limits.maxSteps = 1;
  assert.equal(config.gateway.limits.maxSteps, gateway.limits.maxSteps);
  const terms = publicAccess(config);
  assert.deepEqual(terms, { version: 1, methods: gateway.access });
  config.gateway.access.api!.units++;
  assert.equal(terms.methods.api?.units, 100);
  const access = { api: gateway.access.api };
  const onDemand = parseV1Config({
    ...example, tracked: [{ policyHash: gateway.approvedSources[0] }], gateway: { ...gateway, access },
  });
  assert.deepEqual(publicAccess(onDemand), { version: 1, methods: access });
});

test("reject bad references, schedules, excessive or contradictory limits and private settings", () => {
  for (const patch of [
    { version: 2 }, { schemaVersion: 1 }, { $schema: undefined }, { verifier: { manifest: "latest" } },
    { collector: { ...collector, sessionTtlSeconds: 86401 } },
    { collector: { ...collector, image: "latest" } },
    { tracked: [...tracked, { ...tracked[0], intervalSeconds: 15 }] },
    { tracked: [{ ...tracked[0], intervalSeconds: 0 }] },
    { tracked: [{ ...tracked[0], intervalSeconds: undefined }] },
    { tracked: [{ policyHash: collector.image }] },
  ]) assert.throws(() => parseV1Config({ ...example, ...patch }));
  for (const patch of [
    { limits: { maxSteps: 16385 } }, { limits: { maxBodyBytes: 1048577 } }, { limits: { extra: true } },
    { limits: { timeoutMs: 20000, maxRequestDurationMs: 10000 } },
    { deadlineSeconds: 0 }, { maxFutureSkewMs: -1 }, { maxLiveAgeSeconds: 1.2 },
    { approvedSources: [] }, { approvedSources: [...gateway.approvedSources, ...gateway.approvedSources] },
    { approvedSources: ["https://localhost"] }, { access: {} }, { admin: "private" },
    { access: { api: { ...gateway.access.api, token: "private" } } },
  ]) assert.throws(() => parseV1Config({ ...example, gateway: { ...gateway, ...patch } }),
    error => error instanceof Error && !error.message.includes("private"));
});
