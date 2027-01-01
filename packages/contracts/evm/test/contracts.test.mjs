import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bls12_381 as bls } from "@noble/curves/bls12-381.js";
import { concat, getAddress, getBytes, getCreateAddress, hexlify, keccak256, toBeHex, ZeroAddress, ZeroHash } from "ethers";
import { prepareEvmRelease, scheme, schemeId } from "../release.mjs";
import { address, chain, now, verifierHash } from "./evm.mjs";

const example = (name) => JSON.parse(readFileSync(`../../../docs/examples/${name}.json`, "utf8"));
const { session, publicInputs, sessionId } = example("registration");
const { expected, request, result } = example("observation");
const { deploymentId, keyHash, publicKey, issuedAtMs, expiresAtMs } = session;
const { startedAtMs, observedAtMs, signature, payload } = result;
const proof = hexlify(readFileSync("../testdata/proof.bin"));
const registration = [keyHash, issuedAtMs, expiresAtMs, proof];
const packet = concat([expected.receipt, publicKey, payload]);
const price = [400000100n, BigInt(now * 1000), BigInt(observedAtMs)];

test("release bytecode deploys with the pinned strict verifier", async t => {
  const dir = mkdtempSync(join(tmpdir(), "nf-evm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const artifacts = {};
  for (const name of ["Verifier.sol", "compact.key"]) {
    const bytes = readFileSync("../testdata/" + name);
    writeFileSync(join(dir, name), bytes);
    artifacts[name] = "0x" + createHash("sha256").update(bytes).digest("hex");
  }
  const manifest = {
    collector: { deploymentId, maxSessionTtlSeconds: 86400 },
    activation: { activeFromMs: issuedAtMs, retireAtMs: expiresAtMs },
    proofs: { [scheme]: { scheme, artifacts } },
  };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  const { vm, send, sender } = await chain();
  const revoker = getAddress(sender);
  const verifierAddress = getCreateAddress({ from: sender, nonce: 0 });
  const first = prepareEvmRelease({ dir, revoker });
  assert.equal(first.registryDeployData, null);
  const adapterAddress = getCreateAddress({ from: sender, nonce: 1 });
  const release = prepareEvmRelease({ dir, revoker, verifierAddress, adapterAddress });
  assert.equal(first.verifierBytecode, release.verifierBytecode);
  assert.equal(release.verifierCodeHash, verifierHash);
  const target = await send(undefined, release.verifierBytecode);
  assert.equal(getAddress(target), verifierAddress);
  assert.equal(hexlify(await vm.stateManager.getCode(address(target))), release.verifierDeployedBytecode);
  assert.equal(getAddress(await send(undefined, release.adapterDeployData)), adapterAddress);
  assert.equal(keccak256(await vm.stateManager.getCode(address(adapterAddress))), release.adapterCodeHash);
  assert.deepEqual(release.constructorArgs, [deploymentId, [[schemeId, adapterAddress, release.adapterCodeHash]], 86400, issuedAtMs, expiresAtMs, revoker]);
  assert.ok(await send(undefined, release.registryDeployData));
  assert.throws(() => prepareEvmRelease({ dir, revoker: ZeroAddress }), /revoker/);
  assert.throws(() => prepareEvmRelease({ dir, revoker, verifierAddress: ZeroAddress }), /verifier/);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...manifest, activation: { activeFromMs: 1, retireAtMs: 1 } }));
  assert.throws(() => prepareEvmRelease({ dir, revoker }), /activation/);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(dir, "Verifier.sol"), "tampered");
  assert.throws(() => prepareEvmRelease({ dir, revoker }), /digest.*Verifier.sol/);
  writeFileSync(join(dir, "compact.key"), "tampered");
  assert.throws(() => prepareEvmRelease({ dir, revoker }), /digest.*compact.key/);
});

async function setup(dual = false) {
  const { vm, sender, deploy } = await chain();
  const verifier = await deploy(dual ? "Dual.sol" : "Verifier.sol", "Verifier");
  const hash = async target => keccak256(await vm.stateManager.getCode(address(target)));
  const adapter = await deploy("src/GnarkGroth16VerifierAdapter.sol", "GnarkGroth16VerifierAdapter",
    [verifier.target, await hash(verifier.target)]);
  const pins = [deploymentId, [[schemeId, adapter.target, await hash(adapter.target)]], 86400, issuedAtMs, expiresAtMs + 1000, sender];
  const registry = (args = pins, options) => deploy("src/SessionRegistry.sol", "SessionRegistry", args, options);
  const sessions = await registry();
  const consumer = (age = 30000, skew = 1000, cutoff = request.observedAfterMs) =>
    deploy("src/PriceConsumer.sol", "PriceConsumer", [sessions.target, dual ? 1 : 0, age, skew, cutoff]);
  const harness = (spec = expected.specId, duration = 10000) =>
    deploy("test/Harness.sol", "Harness", [sessions.target, spec, duration]);
  return { vm, deploy, verifier, pins, registry, sessions, consumer, harness };
}

test("shared proof, session and live price in separate transactions", async () => {
  const { deploy, sessions, consumer } = await setup();
  const raw = await deploy("Raw.sol", "Verifier");
  await raw.call("verifyProof", [proof, publicInputs]);
  await sessions.call("register", registration, { measure: "registration" });
  assert.deepEqual(await sessions.call("sessions", [keyHash]), [BigInt(issuedAtMs), BigInt(expiresAtMs)]);
  assert.deepEqual(await sessions.call("liveSession", [keyHash, startedAtMs, observedAtMs]), [sessionId]);
  const app = await consumer();
  assert.deepEqual(await app.call("feedId"), [expected.feedId]);
  assert.deepEqual(await app.call("verifyLive", [packet, request.observedAfterMs], { measure: "receipt" }), [price]);
  assert.deepEqual(await app.call("latest"), [0n, 0n, 0n]);
  await app.call("update", [packet], { measure: "first write including verification" });
  await app.call("update", [packet], { error: "StaleObservation()" });
  assert.deepEqual(await app.call("latest"), price);
});

function replaceBytes(input, offset, bytes) {
  const data = getBytes(input);
  data.set(getBytes(bytes), offset);
  return hexlify(data);
}

function flip(input, offset) {
  return replaceBytes(input, offset, toBeHex(getBytes(input)[offset] ^ 1, 1));
}

test("registration enforces time bounds, deployment, public inputs and conflicts", async () => {
  const { verifier, sessions, registry, pins } = await setup();
  const reject = (args, error, time = now) => sessions.call("register", args, { error, time });
  for (const [start, end] of [
    [0, 1000], [issuedAtMs, issuedAtMs], [issuedAtMs, issuedAtMs - 1],
    [issuedAtMs, expiresAtMs - 1], [issuedAtMs, expiresAtMs + 1000],
    [2n ** 53n - 1000n, 2n ** 53n],
  ]) await reject([keyHash, start, end, proof], "InvalidLifetime()");
  await reject(registration, "OutsideSession()", issuedAtMs / 1000 - 1);
  await reject(registration, "OutsideSession()", expiresAtMs / 1000);
  const changed = await registry(pins.with(0, flip(deploymentId, 0)));
  await changed.call("register", registration, { error: "InvalidProof()" });
  await reject(registration.with(0, flip(keyHash, 1)), "InvalidProof()");
  await reject(registration.with(2, expiresAtMs - 1000), "InvalidProof()");
  await verifier.call("verifyProof", [proof, publicInputs.toReversed()], { error: "ProofInvalid()" });
  await sessions.call("register", registration, { time: issuedAtMs / 1000 });
  await sessions.call("register", registration);
  await reject(registration.with(2, expiresAtMs - 1000), "SessionConflict()");
  await reject(registration.with(3, flip(proof, 95)), "InvalidProof()");
  assert.deepEqual(await sessions.call("sessions", [keyHash]), [BigInt(issuedAtMs), BigInt(expiresAtMs)]);
});

test("registration rejects malformed and altered Groth16 points, commitment and PoK", async () => {
  const { sessions } = await setup();
  const reject = (bytes, error = "InvalidEncoding()") => sessions.call("register", registration.with(3, bytes), { error });
  await reject(proof.slice(0, -2));
  await reject(proof + "00");
  for (const [offset, size] of [[0, 96], [96, 192], [288, 96], [384, 96], [480, 96]]) {
    await reject(replaceBytes(proof, offset, toBeHex(0, size)));
    await reject(flip(proof, offset + size - 1), "InvalidProof()");
  }
  for (let offset = 0; offset < 576; offset += 48) {
    await reject(replaceBytes(proof, offset, toBeHex(bls.fields.Fp.ORDER, 48)));
  }
  // Swap in a valid G1 point. This tests the pairing equations after decoding.
  for (const offset of [288, 384, 480]) {
    await reject(replaceBytes(proof, offset, getBytes(proof).slice(0, 96)), "InvalidProof()");
  }
  assert.deepEqual(await sessions.call("sessions", [keyHash]), [0n, 0n]);
});

test("registration pins the verifier address, runtime code hash and empty return ABI", async () => {
  const { vm, sessions, pins, registry, verifier, deploy } = await setup();
  await registry(pins.with(1, [[schemeId, pins[5], verifierHash]]), { error: "InvalidVerifier()" });
  await registry(pins.with(1, [[schemeId, pins[1][0][1], ZeroHash]]), { error: "InvalidVerifier()" });
  const target = address(verifier.target);
  await vm.stateManager.putCode(target, new Uint8Array());
  await sessions.call("register", registration, { error: "InvalidVerifier()" });
  // A runtime that returns a word violates the gnark ABI, even if pinned.
  const badCode = getBytes("0x60205ff3");
  await vm.stateManager.putCode(target, badCode);
  const bad = await registry(pins.with(1, [[schemeId, verifier.target, keccak256(badCode)]]));
  await bad.call("register", registration, { error: "InvalidProof()" });
  const adapter = await deploy("src/GnarkGroth16VerifierAdapter.sol", "GnarkGroth16VerifierAdapter",
    [verifier.target, keccak256(badCode)]);
  await adapter.call("verifyRegistration", [sessionId, proof], { error: "InvalidProof()" });
});

test("activation, trust expiry and irreversible key and deployment cutoffs", async () => {
  const { pins, registry, sessions, consumer } = await setup();
  const unauthorized = await registry(pins.with(5, sessions.target));
  await unauthorized.call("revokeKey", [keyHash, issuedAtMs], { error: "InvalidRevocation()" });
  await unauthorized.call("revokeDeployment", [issuedAtMs], { error: "InvalidRevocation()" });
  const inactive = await registry(pins.with(3, issuedAtMs + 1));
  await inactive.call("register", registration, { error: "Untrusted()" });
  const ending = await registry(pins.with(4, observedAtMs));
  await ending.call("register", registration);
  await ending.call("liveSession", [keyHash, startedAtMs, observedAtMs], { error: "Untrusted()" });
  await ending.call("register", registration, { time: now + 1, error: "Untrusted()" });
  for (const [method, args] of [["revokeKey", [keyHash]], ["revokeDeployment", []]]) {
    const reg = await registry();
    await reg.call("register", registration);
    await reg.call(method, [...args, observedAtMs]);
    await reg.call("liveSession", [keyHash, startedAtMs, observedAtMs - 1]);
    await reg.call("liveSession", [keyHash, startedAtMs, observedAtMs], { error: "Untrusted()" });
    await reg.call(method, [...args, observedAtMs + 1], { error: "InvalidRevocation()" });
    await reg.call(method, [...args, now * 1000]);
    await reg.call("register", registration, { error: "Untrusted()" });
  }
  await sessions.call("register", registration);
  const app = await consumer();
  await sessions.call("revokeKey", [keyHash, now * 1000]);
  await app.call("update", [packet], { error: "Untrusted()" });
  assert.deepEqual(await app.call("latest"), [0n, 0n, 0n]);
});

test("live age, skew, cutoff, duration and session endpoints", async () => {
  const { sessions, consumer, harness } = await setup();
  const app = await consumer(600, 400);
  await app.call("update", [packet], { error: "OutsideSession()" });
  await sessions.call("register", registration);
  await app.call("verifyLive", [packet, observedAtMs - 1]);
  await app.call("verifyLive", [packet, observedAtMs], { error: "StaleObservation()" });
  await app.call("verifyLive", [packet, 0], { time: now + 1 });
  await app.call("verifyLive", [packet, 0], { time: now + 2, error: "StaleObservation()" });
  const cutoff = await consumer(600, 400, observedAtMs);
  await cutoff.call("update", [packet], { error: "StaleObservation()" });
  const strict = await consumer(600, 399);
  await strict.call("update", [packet], { error: "StaleObservation()" });
  const slow = await harness(expected.specId, 299);
  await slow.call("checkReceipt", [packet], { error: "InvalidDuration()" });
  for (const [start, end] of [[issuedAtMs - 1, observedAtMs], [observedAtMs + 1, observedAtMs], [startedAtMs, expiresAtMs]]) {
    await sessions.call("liveSession", [keyHash, start, end], { error: "OutsideSession()" });
  }
  const longWindow = await consumer(86400000);
  await longWindow.call("update", [packet], { time: expiresAtMs / 1000, error: "OutsideSession()" });
  assert.deepEqual(await longWindow.call("latest"), [0n, 0n, 0n]);
});

test("live receipts bind the key, payload, policy and both signed timestamps", async () => {
  const { sessions, consumer, harness } = await setup();
  await sessions.call("register", registration);
  const app = await consumer();
  for (const offset of [0, 176]) await app.call("update", [flip(packet, offset)], { error: "InvalidKey()" });
  for (const offset of [39, 47, 463, 495]) await app.call("update", [flip(packet, offset)], { error: "InvalidSignature()" });
  const other = await harness(flip(expected.specId, 0));
  await other.call("checkReceipt", [packet], { error: "InvalidSignature()" });
  for (const invalid of [packet + "00", packet.slice(0, -2)]) {
    await app.call("update", [invalid], { error: "InvalidPayload()" });
  }
  for (const offset of [432, 464]) await app.call("update", [flip(packet, offset)], { error: true });
  assert.deepEqual(await app.call("latest"), [0n, 0n, 0n]);
});

test("RFC 9380 output matches noble and the example signature", async () => {
  const { harness } = await setup();
  const blsContract = await harness();
  const domain = "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_";
  for (const digest of [expected.message, ZeroHash, "0x" + "ff".repeat(32)]) {
    const { x, y } = bls.shortSignatures.hash(getBytes(digest), domain).toAffine();
    assert.deepEqual(await blsContract.call("hashToG1", [digest]), [concat([toBeHex(x, 64), toBeHex(y, 64)])]);
  }
  await blsContract.call("verify", [expected.message, signature, publicKey]);
  await blsContract.call("verify", [ZeroHash, signature, publicKey], { error: "InvalidSignature()" });
});

test("BLS rejects infinity, bad fields, padding, curve and subgroup errors", async () => {
  const { harness } = await setup();
  const contract = await harness();
  const reject = (sig, key, error = "InvalidEncoding()") =>
    contract.call("verify", [expected.message, sig, key], { error });
  await reject(signature.slice(0, -2), publicKey);
  await reject(signature, publicKey + "00");
  await reject(toBeHex(0, 128), publicKey);
  await reject(signature, toBeHex(0, 256));
  for (const offset of [0, 64, 128, 192]) {
    for (const invalid of [toBeHex(bls.fields.Fp.ORDER, 64), "0x01"]) {
      if (offset < 128) await reject(replaceBytes(signature, offset, invalid), publicKey);
      await reject(signature, replaceBytes(publicKey, offset, invalid));
    }
  }
  const failed = "PrecompileFailed(address)";
  await reject(flip(signature, 127), publicKey, failed);
  await reject(signature, flip(publicKey, 255), failed);
  // (0, 2) is on G1's curve but has order three.
  await reject(toBeHex(2, 128), publicKey, failed);
  const fp2 = bls.fields.Fp2;
  const x = { c0: 0n, c1: 1n };
  const y = fp2.sqrt(fp2.add(fp2.mul(fp2.sqr(x), x), { c0: 4n, c1: 4n }));
  assert.equal(bls.G2.Point.fromAffine({ x, y }).isTorsionFree(), false);
  const wrongGroup = concat([x.c0, x.c1, y.c0, y.c1].map((v) => toBeHex(v, 64)));
  await reject(signature, wrongGroup, failed);
});

test("missing and oversized precompile outputs fail closed", async () => {
  const { vm, sessions, harness } = await setup();
  const contract = await harness();
  const table = vm.evm.precompiles;
  for (const number of [2, 5, 11, 12, 15, 16]) {
    const slot = number.toString(16).padStart(40, "0");
    const original = table.get(slot);
    assert.equal(typeof original, "function");
    // Run with no code, then append a byte to the real result. Never replace
    // a failed proof or signature with a successful result.
    for (const missing of [true, false]) {
      if (missing) table.delete(slot);
      else table.set(slot, async (opts) => {
        const actual = await original(opts);
        return { ...actual, returnValue: Uint8Array.from([...actual.returnValue, 0]) };
      });
      const error = "PrecompileFailed(address)";
      if (number !== 12) await contract.call("verify", [expected.message, signature, publicKey], { error });
      if ([2, 12, 15].includes(number)) {
        await sessions.call("register", registration, { error: number === 2 ? error : "InvalidProof()" });
      }
    }
    table.set(slot, original);
  }
  assert.deepEqual(await sessions.call("sessions", [keyHash]), [0n, 0n]);
});

test("gnark uses the compact key, raw commitment challenge and two separate pairing checks", async () => {
  const { sessions, vm } = await setup();
  const calls = [];
  vm.evm.events.on("beforeMessage", ({ to, data }) => {
    if (to && [12, 15].includes(Number(to.toString()))) calls.push(hexlify(data));
  });
  await sessions.call("register", registration);
  const key = readFileSync("../testdata/compact.key");
  const raw = getBytes(proof);
  const field = (bytes, start) => concat([toBeHex(0, 16), bytes.slice(start, start + 48)]);
  const g1 = (bytes, start) => concat([field(bytes, start), field(bytes, start + 48)]);
  const g2 = (start) => concat([g1(key, start), g1(key, start + 96)]);
  const commitment = g1(raw, 384);
  const challenge = BigInt(keccak256(raw.slice(384, 480))) % bls.fields.Fr.ORDER;
  const [knowledge, msm, main] = calls;
  assert.equal(calls.length, 3);
  assert.equal(knowledge, concat([commitment, g2(864), g1(raw, 480), g2(672)]));
  assert.equal(msm, concat([
    g1(key, 1056), toBeHex(1, 32), g1(key, 1152), toBeHex(publicInputs[0], 32),
    g1(key, 1248), toBeHex(publicInputs[1], 32), g1(key, 1344), toBeHex(challenge, 32),
    commitment, toBeHex(1, 32),
  ]));
  // The proof alone serializes each Fp2 value with c1 first.
  const bs = [144, 96, 240, 192].map((offset) => field(raw, offset));
  assert.equal(hexlify(getBytes(main).slice(0, 1152)), concat([
    g1(raw, 0), ...bs, g1(raw, 288), g2(480), g1(key, 0), g2(96),
  ]));
  assert.equal(hexlify(getBytes(main).slice(1280)), g2(288));
});

test("a multi-scheme registry requires an explicit pinned adapter and checks its code again", async () => {
  const { registry, pins, vm, deploy } = await setup();
  const other = keccak256(Buffer.from("second-test-scheme"));
  const second = await deploy("Dual.sol", "Verifier");
  const codeHash = async target => keccak256(await vm.stateManager.getCode(address(target)));
  const adapter = await deploy("src/GnarkGroth16VerifierAdapter.sol", "GnarkGroth16VerifierAdapter",
    [second.target, await codeHash(second.target)]);
  const pin = [other, adapter.target, await codeHash(adapter.target)];
  await registry(pins.with(1, []), { error: "InvalidConfiguration()" });
  await registry(pins.with(1, [pin, pin]), { error: "InvalidVerifier()" });
  const multi = await registry(pins.with(1, [...pins[1], pin]));
  await multi.call("register", registration, { error: "InvalidVerifier()" });
  await multi.call("register", [ZeroHash, ...registration], { error: "InvalidVerifier()" });
  await multi.call("register", [other, ...registration], { error: "InvalidProof()" });
  await multi.call("register", [schemeId, ...registration], { measure: "explicit registration" });
  await multi.call("register", [other, ...dualRegistration()]);
  await vm.stateManager.putCode(address(adapter.target), new Uint8Array());
  await multi.call("register", [other, ...dualRegistration()], { error: "InvalidVerifier()" });
});

const dual = JSON.parse(readFileSync("../../tee/tests/vectors/dual-key-v1.json", "utf8"));
function dualRegistration() {
  return [dual.session.keyHash, dual.session.issuedAtMs, dual.session.expiresAtMs,
    hexlify(readFileSync("../testdata/dual/proof.bin"))];
}

test("dual-key prices bind the ML-DSA sibling to the registered hash", async () => {
  const { sessions, consumer } = await setup(true);
  const { result: r, session: s } = dual;
  const data = concat([s.keyHash, toBeHex(r.startedAtMs, 8), toBeHex(r.observedAtMs, 8),
    r.signature, s.publicKey, dual.leafMlDsa, r.payload]);
  await sessions.call("register", [schemeId, ...dualRegistration()], { measure: "dual registration" });
  const app = await consumer();
  await app.call("update", [flip(data, 432)], { error: "InvalidKey()" });
  await app.call("update", [packet], { error: "InvalidPayload()" });
  assert.deepEqual(await app.call("verifyLive", [data, 0], { measure: "dual receipt" }), [price]);
  await app.call("update", [data], { measure: "dual first write" });
  assert.deepEqual(await app.call("latest"), price);
});
