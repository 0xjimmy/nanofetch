/// <reference types="bun" />
import assert from "node:assert/strict";
import { test } from "bun:test";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { hexToBytes, sha256, stringToHex } from "viem";
import vector from "../../tee/tests/vectors/dual-key-v1.json";
import example from "../../../docs/examples/policy.json";
import {
  BLS, GNARK, HYBRID, ML_DSA, canonicalJson, computeKeyHash, createPolicyVerifier, createVerifierTrust,
  parseManifest, parsePolicy, sessionId, siblingLeafHashes, solanaPriceInstruction, type Hex,
} from "../src/index.ts";
import { dualFixture } from "./dual-fixture.ts";

const { body, pins, result, session } = dualFixture();
const keys = session.publicKeys!;
const trust = createVerifierTrust(body, pins);
const options = { sigSuite: HYBRID, proofScheme: GNARK } as const;
const limits = { observedAfterMs: result.observedAtMs - 1, nowMs: result.observedAtMs };

test("Rust and the SDK agree on both leaves, registration and pure ML-DSA context", async () => {
  assert.equal(computeKeyHash("keyset-v1", HYBRID, keys), session.keyHash);
  assert.deepEqual(siblingLeafHashes(HYBRID, keys, BLS), [vector.leafMlDsa]);
  assert.deepEqual(siblingLeafHashes(HYBRID, keys, ML_DSA), [vector.leafBls]);
  assert.equal(sessionId(session), vector.sessionId);
  assert.equal(trust.verifyRegistration(session), false);
  assert.ok(trust.verifyRegistration(session, GNARK));
  assert.equal(trust.verifyRegistration(session), false);
  const verifier = await createPolicyVerifier(parsePolicy(example), trust);
  for (const sigSuite of [BLS, ML_DSA, HYBRID] as const) {
    const check = { ...options, sigSuite };
    assert.ok(verifier.verifyLive(result, session, limits, check).ok);
    assert.ok(verifier.verifyHistory(result, session, check).ok);
  }
  assert.equal(ml_dsa65.verify(hexToBytes(result.signatures![ML_DSA]!), hexToBytes(vector.receiptDigest as Hex),
    hexToBytes(keys[ML_DSA]!), { context: new TextEncoder().encode("wrong") }), false);
  const packet = solanaPriceInstruction(body.consumers.solana[0]!.programId, "11111111111111111111111111111112",
    verifier.feedId!, session, result, { kind: "inline" });
  assert.equal(packet.data.length, 529);
  assert.deepEqual(packet.data.slice(433, 465), hexToBytes(vector.leafMlDsa as Hex));
});

test("no missing, duplicate, unpinned or altered selection can reuse a cached registration", async () => {
  const verifier = await createPolicyVerifier(parsePolicy(example), trust);
  for (const bad of [undefined, {}, { sigSuite: BLS }, { ...options, proofScheme: "other" },
    ...[[], [ML_DSA, ML_DSA], [BLS, "other"], "", "other", Array(1)].map(sigSuite => ({ ...options, sigSuite }))]) {
    assert.equal(Reflect.apply(verifier.verifyHistory, null, [result, session, bad]).ok, false);
    assert.equal(Reflect.apply(verifier.verifyLive, null, [result, session, limits, bad]).ok, false);
  }
  const flip = (value: Hex): Hex => `0x${value[2] === "0" ? "1" : "0"}${value.slice(3)}`;
  const altered = { ...result, signatures: { ...result.signatures, [ML_DSA]: flip(result.signatures![ML_DSA]!) } };
  assert.ok(verifier.verifyHistory(altered, session, { ...options, sigSuite: BLS }).ok);
  assert.equal(verifier.verifyHistory(altered, session, options).ok, false);
  const changed = { ...session, publicKeys: { ...keys, [ML_DSA]: flip(keys[ML_DSA]!) } };
  assert.equal(verifier.verifyHistory(result, changed, { ...options, sigSuite: BLS }).ok, false);
  assert.equal(trust.verifyRegistration(changed, GNARK), false);
});

test("a modular single-key manifest only authorizes its own Stellar suite", () => {
  for (const suite of body.session.sigSuites) {
    const raw = {
      ...body,
      session: { ...body.session, keyBinding: "single-keccak256", sigSuites: [suite] },
      consumers: { ...body.consumers, stellar: [{ ...body.consumers.stellar[0]!, sigSuite: suite.id }] },
    };
    const parse = () => parseManifest(raw, { ...pins, manifestDigest: sha256(stringToHex(canonicalJson(raw))) });
    assert.deepEqual(parse().session.sigSuites, [suite]);
    raw.consumers.stellar[0]!.sigSuite = suite.id === BLS ? ML_DSA : BLS;
    assert.throws(parse);
  }
});

test("re-pinning cannot authorize malformed descriptors, an ambiguous proof or an invalid artifact", () => {
  const proof = body.proofs[GNARK];
  for (const change of [
    { proof }, { proofs: {} }, { proofs: { ...body.proofs, other: proof } },
    { proofs: { [GNARK]: { ...proof, artifacts: { ...proof.artifacts, "compact.key": session.keyHash } } } },
    ...[[], [body.session.sigSuites[0]], body.session.sigSuites.toReversed(),
      [body.session.sigSuites[0], { ...body.session.sigSuites[1], context: "wrong" }]]
      .map(sigSuites => ({ session: { ...body.session, sigSuites } })),
  ]) {
    const raw = { ...body, ...change };
    assert.throws(() => parseManifest(raw, { ...pins, manifestDigest: sha256(stringToHex(canonicalJson(raw))) }));
  }
});
