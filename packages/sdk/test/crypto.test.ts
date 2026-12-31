/// <reference types="bun" />
import { BLS, GNARK } from "../src/suites.ts";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { bls12_381 as bls } from "@noble/curves/bls12-381.js";
import { bytesToHex, concatHex, isHex, numberToHex, sliceHex } from "viem";
import observation from "../../../docs/examples/observation.json";
import registration from "../../../docs/examples/registration.json";
import { createProofVerifier, validProofEncoding, validPublicKey, verifySignature } from "../src/crypto.ts";
import type { Hex } from "../src/index.ts";

function hex(value: string): Hex {
  assert.ok(isHex(value));
  return value;
}

const publicKey = hex(registration.session.publicKey);
const sessionId = hex(registration.sessionId);
const digest = hex(observation.expected.message);
const signature = hex(observation.result.signature);
const fixtures = new URL("../../contracts/testdata/", import.meta.url);
const key = bytesToHex(readFileSync(new URL("compact.key", fixtures)));
const proof = bytesToHex(readFileSync(new URL("proof.bin", fixtures)));
const verifyProof = createProofVerifier(key, GNARK);
const { Fp, Fp2 } = bls.fields;

function zeros(length: number): Hex {
  return `0x${"00".repeat(length)}`;
}

function replace(value: Hex, offset: number, part: Hex): Hex {
  return `0x${value.slice(2, 2 + offset * 2)}${part.slice(2)}${value.slice(offset * 2 + part.length)}`;
}

function swapG2(value: Hex, offset: number, width: number): Hex {
  const limb = (i: number) => sliceHex(value, offset + i * width, offset + (i + 1) * width);
  return replace(value, offset, concatHex([limb(1), limb(0), limb(3), limb(2)]));
}

function malformed(value: Hex): Hex[] {
  return [sliceHex(value, 1), `${value}00`, `0x${value.slice(3)}`, `0xzz${value.slice(4)}`];
}

test("the example signature verifies only for the raw receipt digest", () => {
  assert.ok(validPublicKey(publicKey));
  assert.ok(verifySignature(publicKey, digest, signature, BLS));
  for (const bad of [sessionId, ...malformed(digest)]) assert.equal(verifySignature(publicKey, bad, signature, BLS), false);
});

test("EIP-2537 rejects wrong lengths, padding, field aliases, infinity and reversed G2 limbs", () => {
  const alias = (value: Hex) => numberToHex(BigInt(sliceHex(value, 0, 64)) + Fp.ORDER, { size: 64 });
  for (const bad of [
    ...malformed(publicKey), zeros(256), swapG2(publicKey, 0, 64),
    replace(publicKey, 192, "0x01"), replace(publicKey, 0, alias(publicKey)),
  ]) {
    assert.equal(validPublicKey(bad), false);
    assert.equal(verifySignature(bad, digest, signature, BLS), false);
  }
  for (const bad of [
    ...malformed(signature), zeros(128), replace(signature, 64, "0x01"), replace(signature, 0, alias(signature)),
  ]) assert.equal(verifySignature(publicKey, digest, bad, BLS), false);
});

test("on-curve points outside the prime-order subgroups fail decoding", () => {
  // G1 has (0, 2). On G2, x = i gives y² = 4 + 3i.
  const g1 = numberToHex(2n, { size: 96 });
  const y = Fp2.sqrt({ c0: 4n, c1: 3n });
  const g2 = (size: number) => concatHex([0n, 1n, y.c0, y.c1].map(n => numberToHex(n, { size })));
  assert.equal(validPublicKey(g2(64)), false);
  assert.equal(validProofEncoding(replace(proof, 288, g1)), false);
  assert.equal(validProofEncoding(replace(proof, 96, swapG2(g2(48), 0, 48))), false);
  assert.throws(() => createProofVerifier(replace(key, 1344, g1), GNARK));
  assert.throws(() => createProofVerifier(replace(key, 96, g2(48)), GNARK));
});

test("invalid compact keys fail when the verifier is created", () => {
  for (const bad of [
    ...malformed(key), swapG2(key, 96, 48), replace(key, 0, "0x80"),
    replace(key, 864, zeros(192)), replace(key, 1056, zeros(96)),
  ]) assert.throws(() => createProofVerifier(bad, GNARK));
});

test("the contract proof binds both session limbs in high-first order", () => {
  assert.ok(validProofEncoding(proof));
  assert.ok(verifyProof(sessionId, proof));
  const reversed = concatHex([sliceHex(sessionId, 16), sliceHex(sessionId, 0, 16)]);
  for (const bad of [...malformed(sessionId), reversed, replace(sessionId, 0, zeros(16)), replace(sessionId, 16, zeros(16))]) {
    assert.equal(verifyProof(bad, proof), false);
  }
});

test("both proof paths reject malformed fields, flags, reversed limbs and infinity in any position", () => {
  const infinity = [0, 96, 288, 384, 480].map(offset => replace(proof, offset, zeros(offset === 96 ? 192 : 96)));
  for (const bad of [
    ...malformed(proof), ...infinity, swapG2(proof, 96, 48), replace(proof, 0, "0x80"),
    replace(proof, 144, numberToHex(Fp.ORDER, { size: 48 })), replace(proof, 480, "0x40"),
  ]) {
    assert.equal(validProofEncoding(bad), false);
    assert.equal(verifyProof(sessionId, bad), false);
  }
});

test("valid point encodings cannot replace the commitment, knowledge proof or Groth16 points", () => {
  const ar = sliceHex(proof, 0, 96);
  const commitment = sliceHex(proof, 384, 480);
  for (const changed of [replace(proof, 384, ar), replace(proof, 480, commitment), replace(proof, 288, ar)]) {
    assert.ok(validProofEncoding(changed));
    assert.equal(verifyProof(sessionId, changed), false);
  }
});

test("low-level verification also requires explicit algorithms", () => {
  assert.throws(() => Reflect.apply(createProofVerifier, null, [key]));
  assert.equal(Reflect.apply(verifySignature, null, [publicKey, digest, signature]), false);
});
