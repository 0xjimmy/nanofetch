import assert from "node:assert/strict";
import { test } from "bun:test";
import { join } from "node:path";
import { ensureBuild } from "./bindings.ts";
import policy from "../../../docs/examples/policy.json";
import example from "../../../docs/examples/observation.json";
import { verifyInWorkerPayload, type VerifyPayload } from "../src/routes/playground/verify-worker.ts";
import { badProof, body, pins, session } from "./registration.ts";

const observation = example.result;
const nowMs = observation.observedAtMs;
const payload = { suite: "bls", id: 42, manifest: body, pins, session, policy, observation, nowMs, mode: "live" } satisfies VerifyPayload;

test("the browser verifier authenticates a live receipt and decodes the same historical value", async () => {
  for (const request of [payload, { ...payload, mode: "history" as const, nowMs: session.expiresAtMs,
    manifest: JSON.stringify(body), pins: JSON.stringify(pins), session: JSON.stringify(session),
    observation: JSON.stringify(observation) }]) {
    const result = await verifyInWorkerPayload(request);
    assert.equal(result.id, payload.id);
    assert.ok(result.ok);
    assert.equal(result.decoded.price, 400000100n);
    assert.equal(result.decoded.tradeTimeMs, 1800000000000n);
    assert.equal(result.observedAtMs, nowMs);
    assert.equal(result.keyHash, session.keyHash);
    assert.ok(result.durationMs >= 0);
  }
});

test("invalid proofs, signatures, timing and JSON never return decoded values", async () => {
  for (const change of [
    { session: badProof }, { observation: { ...observation, signature: "0x" + "00".repeat(128) } },
    { observedAfterMs: nowMs }, { nowMs: session.expiresAtMs }, { nowMs: nowMs - 1, maxFutureSkewMs: 0 },
    { nowMs: nowMs + 2, maxAgeMs: 1 }, { pins: "{" }, { observation: '{"a":1,"a":2}' },
    { session: " ".repeat(140_001) + JSON.stringify(session) }, { manifest: { ...body, releaseAuthority: "other" } },
  ]) {
    const result = await verifyInWorkerPayload({ ...payload, ...change });
    assert.equal(result.id, payload.id);
    assert.ok(!result.ok && result.error);
    assert.ok(!("decoded" in result));
  }
});

test("the production Worker asset accepts a message and returns structured ABI integers", async () => {
  await ensureBuild();
  const dist = join(import.meta.dir, "../dist");
  const { assets } = await Bun.file(join(dist, "manifest.json")).json();
  const worker = new Worker(join(dist, "public", assets.verifier), { type: "module" });
  try {
    const result = await new Promise<Awaited<ReturnType<typeof verifyInWorkerPayload>>>((resolve, reject) => {
      worker.onmessage = event => resolve(event.data);
      worker.onerror = reject;
      worker.postMessage(payload);
    });
    assert.ok(result.ok);
    assert.equal(result.id, payload.id);
    assert.equal(result.decoded.price, 400000100n);
  } finally {
    worker.terminate();
  }
});

test("the browser verifies each explicit dual-key choice", async () => {
  const { dualFixture } = await import("../../sdk/test/dual-fixture.ts");
  const { body: manifest, pins, session, result: observation } = dualFixture();
  for (const suite of ["bls", "ml", "both"] as const) {
    assert.ok((await verifyInWorkerPayload({ ...payload, manifest, pins, session, observation, suite })).ok);
  }
  assert.equal((await verifyInWorkerPayload({ ...payload, suite: "both" })).ok, false);
});
