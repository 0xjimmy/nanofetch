/// <reference types="bun" />
import { BLS, GNARK, ML_DSA } from "../src/suites.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "bun:test";
import { keccak256, bytesToHex, decodeFunctionData, isHash, sha256, stringToHex } from "viem";
import example from "../../../docs/examples/policy.json";
import observation from "../../../docs/examples/observation.json";
import registration from "../../../docs/examples/registration.json";
import {
  canonicalJson, createNanoFetchClient, createPolicyVerifier, createVerifierTrust, encodePriceUpdate,
  encodeReceipt, parseObservation, parsePolicy, parseSession, registryAbi, sessionId, solanaPriceInstruction, submitRegistration,
  verifyHistory, verifyLive, type Publisher, type RegistryEntry, type RegistryTarget, type TrustedRegistry,
} from "../src/index.ts";
import { testManifest } from "./manifest-fixture.ts";

const verification = { sigSuite: BLS, proofScheme: GNARK } as const;
const fixture = (name: string) => bytesToHex(readFileSync(new URL("../../contracts/testdata/" + name, import.meta.url)));
const { body, pins } = testManifest(fixture("compact.key"));
const session = parseSession({ ...registration.session, registrationProof: fixture("proof.bin") });
const { keyHash, issuedAtMs, expiresAtMs } = session;
const result = parseObservation(observation.result);
const { observedAtMs: now } = result;
const limits = { nowMs: now, observedAfterMs: now - 1 };
const policy = parsePolicy(example);
const trust = createVerifierTrust(body, pins, { proofScheme: GNARK });
const evm: RegistryTarget = { kind: "evm", chainId: 1, registryAddress: "0x1111111111111111111111111111111111111111" };
const solana = { kind: "solana", ...body.consumers.solana[0]!, payer: "11111111111111111111111111111112" } as const;

test("one registration verifies a live price and history under the same feed", async () => {
  const verifier = await createPolicyVerifier(policy, trust);
  assert.equal(sessionId(session), registration.sessionId);
  assert.equal(verifier.feedId, observation.expected.feedId);
  assert.equal(encodeReceipt(result), observation.expected.receipt);
  const values = { price: 400000100n, tradeTimeMs: 1800000000000n };
  assert.deepEqual(verifier.verifyLive(result, session, limits, verification), { ok: true, mode: "live", values });
  assert.deepEqual(verifier.verifyHistory(result, session, verification), { ok: true, mode: "history", values });
  assert.deepEqual(verifier.verifyHistory(result, session, { ...verification, sigSuite: ML_DSA }),
    { ok: false, error: "INVALID_SIGNATURE_SUITE" });
  const { requestHash } = observation.expected;
  assert.ok(isHash(requestHash));
  const price = { trust, requestHash, ...verification };
  assert.ok(verifyLive(result, session, verifier.policyHash, limits, price).ok);
  assert.ok(verifyHistory(result, session, verifier.policyHash, price).ok);
  assert.equal(verifyHistory(result, session, keyHash, price).ok, false);
  for (const bad of [{ nowMs: expiresAtMs }, { nowMs: issuedAtMs - 1 }, { observedAfterMs: now }]) {
    assert.equal(verifier.verifyLive(result, session, { ...limits, ...bad }, verification).ok, false);
  }
  const changed = structuredClone(policy);
  changed.program.requires[0] = "tradeTime > 1";
  assert.equal((await createPolicyVerifier(changed, trust)).verifyHistory(result, session, verification).ok, false);
  for (const row of [{ ...result, signature: keyHash }, { ...result, observedAtMs: now + 1 },
    { ...result, payload: `${result.payload}00` as const }, { ...result, keyHash: session.deploymentId }]) {
    assert.equal(verifier.verifyHistory(row, session, verification).ok, false);
    assert.equal(verifier.verifyLive(row, session, limits, verification).ok, false);
  }
  for (const change of [{ deploymentId: keyHash }, { expiresAtMs: expiresAtMs - 1 }, { publicKey: keyHash },
    { registrationProof: keyHash }, { keyHash: session.deploymentId }]) {
    assert.equal(trust.verifyRegistration({ ...session, ...change }), false);
  }
});

test("authenticated history must cover the session and effective revocation cutoff", async () => {
  for (const revoked of [true, false]) {
    const copy = structuredClone(body);
    if (revoked) copy.offline.revokedKeys.push({ keyHash, revokedAtMs: now + 10, effectiveCutoffMs: now });
    else copy.activation.historicalIntervals = [];
    const context = createVerifierTrust(copy, { ...pins, manifestDigest: sha256(stringToHex(canonicalJson(copy))) });
    const verifier = await createPolicyVerifier(policy, context);
    assert.equal(verifier.verifyHistory(result, session, verification).ok, false);
    assert.equal(verifier.verifyLive(result, session, limits, verification).ok, !revoked);
  }
});

test("confirmed times replace only proof verification and never cross trust contexts", async () => {
  // Replacing Ar with Krs preserves the point encoding but breaks the proof equation.
  const proof = fixture("proof.bin").slice(2);
  const record = parseSession({ ...registration.session, registrationProof: "0x" + proof.slice(576, 768) + proof.slice(192) });
  for (const target of [evm, solana]) {
    let confirmed = true;
    let reads = 0;
    const fetchSession = async () => { reads++; return record; };
    const context = createVerifierTrust(body, pins, { proofScheme: GNARK, target, async lookup(pin, deployment, hash) {
      assert.equal(pin.kind, target.kind);
      assert.equal(deployment, session.deploymentId);
      assert.equal(hash, keyHash);
      return { issuedAtMs, expiresAtMs, isConfirmed: () => confirmed };
    } });
    await assert.rejects(context.resolveSession(keyHash, async () => parseSession(registration.session)), /MISSING_REGISTRATION_PROOF/);
    await assert.rejects(context.resolveSession(keyHash, async () =>
      parseSession({ ...registration.session, registrationProof: "0x" + "00".repeat(576) })), /INVALID_REGISTRATION_PROOF/);
    const cached = await context.resolveSession(keyHash, fetchSession);
    assert.equal(await context.resolveSession(keyHash, fetchSession), cached);
    assert.equal(reads, 1);
    const verifier = await createPolicyVerifier(policy, context);
    assert.ok(verifier.verifyHistory(result, cached, verification).ok);
    assert.equal(verifier.verifyHistory({ ...result, signature: keyHash }, cached, verification).ok, false);
    assert.equal(createVerifierTrust(body, pins).verifyRegistration(cached, GNARK), false);
    confirmed = false;
    assert.equal(verifier.verifyHistory(result, cached, verification).ok, false);
    await assert.rejects(context.resolveSession(keyHash, fetchSession), /INVALID_REGISTRATION_PROOF/);
    assert.ok(await context.resolveSession(keyHash, async () => session));
  }
});

test("unavailable and unconfirmed registries require local proof, conflicts are fatal", async () => {
  const entry: RegistryEntry = { issuedAtMs, expiresAtMs: expiresAtMs + 1000, isConfirmed: () => true };
  const remote = (lookup: TrustedRegistry["lookup"]) => createVerifierTrust(body, pins, { proofScheme: GNARK, target: evm, lookup });
  await assert.rejects(remote(async () => entry).resolveSession(keyHash, async () => session), /CONFLICT/);
  for (const lookup of [async () => undefined, async () => { throw new Error("offline"); },
    async () => ({ ...entry, isConfirmed: () => false })]) {
    const context = remote(lookup);
    await assert.rejects(context.resolveSession(keyHash, async () => ({ ...session, registrationProof: keyHash })));
    assert.ok(await context.resolveSession(keyHash, async () => session));
  }
  assert.throws(() => createVerifierTrust(body, pins, { target: { ...evm, chainId: 2 }, lookup: async () => undefined }));
});

test("clients reject missing or unpinned suites before they make a paid request", async () => {
  const { policyHash } = await createPolicyVerifier(policy);
  for (const options of [{}, { verification: { ...verification, sigSuite: ML_DSA } }] as const) {
    const client = createNanoFetchClient({ baseUrl: "https://example.org", trust, ...options,
      requestFetch: async () => { throw new Error("unexpected network request"); } });
    await assert.rejects(client.observe({ policy, observedAfterMs: now }), /INVALID_SIGNATURE_SUITE/);
    await assert.rejects(client.getHistory({ policyHash, from: now - 1, to: now + 1 }), /INVALID_SIGNATURE_SUITE/);
  }
});

test("HTTP clients reuse local proofs and retain the live cutoff", async () => {
  const context = createVerifierTrust(body, pins, { proofScheme: GNARK });
  let reads = 0;
  const client = createNanoFetchClient({ baseUrl: "https://example.org", trust: context, verification, async requestFetch(url) {
    if (url.pathname.startsWith("/api/sessions/")) { reads++; return Response.json(session); }
    if (url.pathname.startsWith("/api/policies/")) return Response.json(policy);
    if (url.pathname === "/api/observe") return Response.json(result);
    return Response.json({ items: [result], nextCursor: null });
  } });
  const { policyHash } = await createPolicyVerifier(policy);
  const query = { policyHash, from: now - 1, to: now + 1 };
  for (let i = 0; i < 2; i++) assert.deepEqual((await client.getHistory(query)).items, [result]);
  await assert.rejects(client.observe({ policy, observedAfterMs: now }), /INVALID_CUTOFF/);
  assert.equal(reads, 1);
});

test("publishers skip confirmed entries and check full Solana packet size before broadcast", async () => {
  const publisher: Publisher = {
    target: evm, read: async () => undefined,
    async sign(tx) {
      assert.equal(tx.kind, "evm");
      assert.deepEqual(decodeFunctionData({ abi: registryAbi, data: tx.data }).args,
        [keccak256(stringToHex(GNARK)), keyHash, BigInt(issuedAtMs), BigInt(expiresAtMs), session.registrationProof]);
      return new Uint8Array(900);
    },
    broadcast: async () => "id",
  };
  const submit = (p: Publisher) => submitRegistration(trust, session, p, now);
  assert.deepEqual(await submit(publisher), { status: "submitted", transaction: "id" });
  assert.deepEqual(await submit({ ...publisher, read: async () => session }), { status: "registered" });
  await assert.rejects(submit({ ...publisher, read: async () => ({ issuedAtMs, expiresAtMs: now }) }), /CONFLICT/);
  assert.ok(encodePriceUpdate(result, session).endsWith(result.payload.slice(2) + "0".repeat(32)));
  for (const length of [1232, 1233]) {
    const pending = submit({ ...publisher, target: solana, async sign(tx) {
      assert.equal(tx.kind, "solana");
      assert.equal(tx.data.length, 625);
      assert.equal(bytesToHex(tx.data.slice(49)), session.registrationProof);
      return new Uint8Array(length);
    } });
    if (length === 1232) assert.equal((await pending).status, "submitted");
    else await assert.rejects(pending, /transaction size/);
  }
});

test("Solana price instructions preserve the same receipt and key for all payload sources", () => {
  // The local Solana test program uses [35; 32]. Check against Rust Address::find_program_address.
  const program = "3NAM1YJMhSPvtAkmGTRABe1hYZN3aE2hZHKy3JZy9fHk";
  const { feedId } = observation.expected;
  assert.ok(isHash(feedId));
  for (const source of [{ kind: "inline" }, { kind: "verify" }, { kind: "values" },
    { kind: "account", address: "11111111111111111111111111111113", offset: 5 }] as const) {
    const ix = solanaPriceInstruction(program, solana.payer, feedId, session, result, source);
    assert.equal(ix.accounts[source.kind === "verify" ? 0 : 3]?.address, "C897sg2r8kwCNrsoTUKov9rc1keaLHFENeXmUrdjU2co");
    if (source.kind !== "verify") assert.equal(ix.accounts[1]?.address, "AinNTHQDK7D9tCy42bHZJWs8sdutbWhY88nSJDBisaWL");
    assert.equal(bytesToHex(ix.data.slice(1, 177)), observation.expected.receipt);
    assert.equal(bytesToHex(ix.data.slice(177, 433)), session.publicKey);
    assert.equal(ix.accounts.length, source.kind === "account" ? 5 : source.kind === "verify" ? 1 : 4);
    assert.equal(ix.data.length, 433 + ({ inline: 64, verify: 64, account: 8, values: 24 })[source.kind]);
  }
});
