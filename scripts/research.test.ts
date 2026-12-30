import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import observation from "../docs/examples/observation.json" with { type: "json" };
import registration from "../docs/examples/registration.json" with { type: "json" };
import { inspectToken, trialNonce } from "../packages/research/confidential-space.ts";
import { matrix } from "../packages/research/bench-proving/matrix.ts";
import { g1 } from "../packages/research/signatures.ts";

const hex = (value: string) => Buffer.from(value.slice(2), "hex");

test("the benchmark accepts the Rust BLS receipt and rejects altered bytes", () => {
  const key = hex(registration.session.publicKey);
  const signature = hex(observation.result.signature);
  const message = hex(observation.expected.message);
  assert.ok(g1.verify(signature, message, key));
  message[0] ^= 1;
  assert.equal(g1.verify(signature, message, key), false);
  assert.throws(() => g1.verify(signature.subarray(1), message, key), /length/);
  key[64] = 1;
  assert.throws(() => g1.verify(signature, message, key), /padding/);
});

test("Confidential Space binds the boot and challenge but cannot attest the V1 clock", async () => {
  // Exercise JWS verification with a disposable issuer. This is no evidence of a cloud boot.
  const issuer = await generateKeyPair("RS256");
  const now = 1_800_000_000;
  const trial = {
    issuerKey: issuer.publicKey,
    imageDigest: "sha256:" + "ab".repeat(32),
    osVersion: "260300",
    bootDigest: hex(registration.bootUserData),
    challenge: new Uint8Array(32).fill(1),
    now: new Date(now * 1000),
  };
  const claims = {
    aud: "nanofetch:research:confidential-space-tdx:1",
    iss: "https://confidentialcomputing.googleapis.com",
    iat: now, nbf: now, exp: now + 600,
    eat_nonce: trialNonce(trial),
    hwmodel: "GCP_INTEL_TDX",
    swname: "CONFIDENTIAL_SPACE",
    swversion: [trial.osVersion],
    dbgstat: "disabled-since-boot",
    secboot: true,
    submods: { container: { image_digest: trial.imageDigest, restart_policy: "Never" } },
  };
  const sign = (changes: object) => new SignJWT({ ...claims, ...changes })
    .setProtectedHeader({ alg: "RS256" }).sign(issuer.privateKey);
  const token = await sign({});
  assert.deepEqual(await inspectToken(token, trial), { tokenIssuedAtSeconds: now, supportsV1Clock: false });
  assert.throws(() => trialNonce({ ...trial, challenge: new Uint8Array(31) }));
  for (const change of [
    { challenge: new Uint8Array(32) }, { bootDigest: new Uint8Array(32) },
    { issuerKey: (await generateKeyPair("RS256")).publicKey },
    { imageDigest: "sha256:" + "cd".repeat(32) }, { osVersion: "260301" },
  ]) await assert.rejects(inspectToken(token, { ...trial, ...change }));
  for (const change of [
    { aud: "nitro" }, { iss: "other" }, { iat: now - 61 }, { iat: now + 1 }, { exp: now }, { nbf: now + 1 },
    { hwmodel: "GCP_AMD_SEV" }, { dbgstat: "enabled" }, { secboot: false }, { swname: "GCE" },
    { submods: { container: { ...claims.submods.container, restart_policy: "Always" } } },
  ]) await assert.rejects(inspectToken(await sign(change), trial));
  await assert.rejects(inspectToken(registration.bootUserData, trial));
});

test("full registration reports keep failures, bill retries, and reject unmatched trials", () => {
  const digest = "0x" + "01".repeat(32);
  const metadata = {
    corpus_sha256: digest, statement_sha256: digest, artifacts_sha256: digest,
    scheme: "test", backend_rev: "test", prover_host: "test", setup_type: "test", wrapper_scheme: "none",
    full_chain_private: true, extra_disclosure: "none", zk_hiding_audited: false,
    negative_replay_passed: true, constraints_or_cycles: 1, pk_bytes: 0, vk_bytes: 0, proof_bytes: 1,
    peak_rss_gib: 1, peak_vram_gib: 0, native_verify_ms: 1, wasm_verify_ms: 1,
    evm_register_gas: 1, solana_register_cu: 1, solana_tx_bytes: 1,
  };
  const ready = Array.from({ length: 100 }, (_, i) => ({ outcome: "verified", elapsed_ms: i + 1 }));
  ready.push({ outcome: "timeout", elapsed_ms: 1000 });
  const charge = { billed_seconds: 90, hourly_usd: 2 };
  const cold = Array.from({ length: 10 }, () => ({ outcome: "verified", elapsed_ms: 100, charges: [charge] }));
  cold[0].charges.push({ billed_seconds: 60, hourly_usd: 1 });
  cold.push({ outcome: "interrupted", elapsed_ms: 500, charges: [charge] });
  const trial = { metadata, ready, cold };
  const [header, values] = matrix([trial]).split("\n");
  const row = Object.fromEntries(header.split(",").map((field, i) => [field, values.split(",")[i]]));
  assert.partialDeepStrictEqual(row, {
    ready_attempts: "101", ready_failures: "1", ready_timeouts: "1", ready_p50_ms: "50", ready_p95_ms: "95",
    cold_attempts: "11", cold_failures: "1", cold_p95_ms: "100", billed_seconds: "1050", usd_per_renewal: "0.056667",
  });
  for (const change of [
    { full_chain_private: false }, { negative_replay_passed: false }, { extra_disclosure: "chain" },
    { statement_sha256: "0x" + "ab".repeat(32) }, { corpus_sha256: "0x" + "cd".repeat(32) },
    { proof_bytes: 0 }, { setup_type: "missing,field" },
  ]) assert.throws(() => matrix([trial, { ...trial, metadata: { ...metadata, ...change } }]));
  assert.throws(() => matrix([{ ...trial, ready: ready.slice(0, 99) }]));
  assert.throws(() => matrix([{ ...trial, cold: cold.slice(0, 9) }]));
  cold[0].charges.push(charge);
  assert.throws(() => matrix([trial]));
});
