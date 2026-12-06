import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createVerifierLambda } from "./handler.ts";
import type { VerifyRunnerInput } from "./handler.ts";

const obsPin = "a".repeat(64);
const caHash = "c".repeat(64);
const challenge = "d".repeat(64);

describe("native verifier AWS Lambda handler", () => {
  it("enforces bearer auth and reports health when artifacts exist", async () => {
    const fn = createVerifierLambda({
      token: "verifier-secret",
      proofDir: "/var/task/proof",
      measurementsPath: "/var/task/measurements.json",
      vkSha256: obsPin,
      trustedCaHashes: [caHash],
      caWindows:{[caHash]:{activeFromMs:1,retireAtMs:0,distrustFromMs:0}},
      checkBinary: async () => true,
    });

    const unauth = await fn({ rawPath: "/health", requestContext: { http: { method: "GET" } } });
    assert.equal(unauth.statusCode, 401);

    const ok = await fn({
      rawPath: "/health",
      requestContext: { http: { method: "GET" } },
      headers: { Authorization: "Bearer verifier-secret" },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(JSON.parse(ok.body).ok, true);
  });

  it("rejects untrusted CA hashes and forwards valid payloads to nitro-proof", async () => {
    let captured: VerifyRunnerInput | undefined;
    const fn = createVerifierLambda({
      token: "verifier-secret",
      proofDir: "/var/task/proof",
      measurementsPath: "/var/task/measurements.json",
      vkSha256: obsPin,
      trustedCaHashes: [caHash],
      caWindows:{[caHash]:{activeFromMs:1,retireAtMs:0,distrustFromMs:0}},
      checkBinary: async () => true,
      runner: async (input) => {
        captured = input;
        return { ok: true, stdout: JSON.stringify({ verified: true, observedAtMs: 12345 }) };
      },
    });

    const badCa = await fn({
      rawPath: "/verify",
      requestContext: { http: { method: "POST" } },
      headers: { Authorization: "Bearer verifier-secret" },
      body: JSON.stringify({ policy: { name: "x" }, evidence: {}, caHash: "e".repeat(64), challenge }),
    });
    assert.equal(badCa.statusCode, 422);

    const ok = await fn({
      rawPath: "/verify",
      requestContext: { http: { method: "POST" } },
      headers: { Authorization: "Bearer verifier-secret" },
      body: JSON.stringify({ policy: { name: "x" }, evidence: { ok: 1 }, caHash, challenge, historical: true }),
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(JSON.parse(ok.body).verified, true);
    assert.equal(captured?.historical, true);
    assert.equal(captured?.caHash, caHash);
    assert.equal(captured?.vkSha256, obsPin);

    const customCaHash = "e".repeat(64);
    const customOk = await fn({
      rawPath: "/verify",
      requestContext: { http: { method: "POST" } },
      headers: { Authorization: "Bearer verifier-secret" },
      body: JSON.stringify({ policy: { name: "x" }, evidence: { ok: 1 }, caHash: customCaHash, challenge, customCa: true }),
    });
    assert.equal(customOk.statusCode, 200);
    assert.equal(captured?.caHash, customCaHash);
    assert.deepEqual(captured?.caWindow, { activeFromMs: 0, retireAtMs: 0, distrustFromMs: 0 });
  });
});
