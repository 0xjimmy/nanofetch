/// <reference types="bun" />
import { test } from "bun:test";
import assert from "node:assert/strict";
import { sha256, type Hex } from "viem";
import { assertParsedManifest, parseManifest } from "../src/manifest.ts";
import { canonicalJson, utf8 } from "../src/policy-json.ts";
import { testManifest } from "./manifest-fixture.ts";

const compactKey: Hex = `0x${"ab".repeat(1440)}`;
const { body, pins } = testManifest(compactKey);
const { activation, collector, session, proof, consumers, offline } = body;
const { activeFromMs, retireAtMs } = activation;
const digest = collector.imageSha256;
const cutoff = { revokedAtMs: retireAtMs, effectiveCutoffMs: activeFromMs };

// Recompute the pin to test validation independently of digest mismatches.
function repin(input: unknown) {
  return parseManifest(input, { ...pins, manifestDigest: sha256(utf8.encode(canonicalJson(input))) });
}

function reject(change: object) {
  assert.throws(() => repin({ ...body, ...change }), JSON.stringify(change));
}

test("canonical digest binds the full body regardless of field order", () => {
  const reordered = Object.fromEntries(Object.entries(body).reverse());
  const manifest = parseManifest(reordered, pins);
  assert.equal(manifest.manifestDigest, "0x2eed9f572306745824c0fe64e2ec7179e830e52f01225077ede007405962e643");
  assert.equal(manifest.collector.deploymentId, collector.deploymentId);
  assert.equal(manifest.compactKey, compactKey);
  assert.throws(() => parseManifest({ ...body, offline: { ...offline, trustUpdateSource: "other" } }, pins), /digest/);
  assert.throws(() => parseManifest(body, { ...pins, releaseAuthority: "other" }), /authority/);
  assert.throws(() => parseManifest(body, { ...pins, compactKey: `0x${"aa".repeat(1440)}` }), /compact key digest/);
  for (const bytes of [1439, 1441]) {
    const fixture = testManifest(`0x${"ab".repeat(bytes)}`);
    assert.throws(() => parseManifest(fixture.body, fixture.pins), /compact key/);
  }
});

test("only the original frozen snapshot passes the identity check", () => {
  const fixture = testManifest(compactKey);
  const manifest = parseManifest(fixture.body, fixture.pins);
  assertParsedManifest(manifest);
  assert.throws(() => assertParsedManifest({ ...manifest }));
  assert.throws(() => assertParsedManifest(structuredClone(manifest)));
  fixture.body.activation.historicalIntervals.length = 0;
  fixture.body.collector.pcrs.pcr0 = digest;
  assert.equal(manifest.activation.historicalIntervals?.length, 1);
  assert.equal(manifest.collector.pcrs.pcr0, collector.pcrs.pcr0);
  function checkFrozen(value: unknown) {
    if (typeof value !== "object" || value === null) return;
    assert.ok(Object.isFrozen(value));
    Object.values(value).forEach(checkFrozen);
  }
  checkFrozen(manifest);
});

test("all sections reject missing pins and extra fields, including detached signatures", () => {
  const copy = structuredClone(body);
  Reflect.deleteProperty(copy.activation, "historicalIntervals");
  assert.equal(repin(copy).activation.historicalIntervals, undefined);
  for (const section of [
    copy, copy.activation, copy.collector, copy.collector.pcrs, copy.session, copy.session.domains,
    copy.proof, copy.proof.toolchain, copy.proof.setup, copy.proof.artifacts, copy.consumers,
    ...copy.consumers.evm, ...copy.consumers.solana, copy.offline,
  ]) {
    for (const [key, value] of Object.entries(section)) {
      Reflect.deleteProperty(section, key);
      assert.throws(() => repin(copy), `missing ${key}`);
      Reflect.set(section, key, value);
    }
    Reflect.set(section, "experimental", true);
    assert.throws(() => repin(copy));
    Reflect.deleteProperty(section, "experimental");
  }
  repin(copy);
  reject({ signature: digest });
  reject({ manifestDigest: pins.manifestDigest });
  reject({ manifestVersion: 2 });
});

test("the parser rejects accessors and non-JSON properties without reading them", () => {
  let reads = 0;
  const get = () => { reads++; return digest; };
  const fixture = testManifest(compactKey);
  Object.defineProperty(fixture.body.proof.artifacts, "registration.pk", { get });
  assert.throws(() => parseManifest(fixture.body, pins));
  const evm = Object.defineProperty([...consumers.evm], "0", { get });
  const sparse = new Array(1);
  const extra = Object.assign([...consumers.evm], { extra: true });
  for (const list of [evm, sparse, extra]) {
    assert.throws(() => parseManifest({ ...body, consumers: { ...consumers, evm: list } }, pins));
  }
  assert.throws(() => parseManifest(body, Object.defineProperty({ ...pins }, "manifestDigest", { get })));
  assert.equal(reads, 0);
  assert.throws(() => parseManifest(Object.defineProperty({ ...body }, "hidden", { value: 1 }), pins));
  assert.throws(() => parseManifest({ ...body, [Symbol()]: true }, pins));
  assert.throws(() => parseManifest(Object.create(body), pins));
  reject({ releaseAuthority: " " });
  reject({ offline: { ...offline, trustUpdateSource: "\ud800" } });
  reject({ activation: { ...activation, distrustFromMs: undefined } });
});

test("deployment, suite and proof pins must match the registration profile", () => {
  for (const change of [
    { evidenceKind: 2 }, { provider: "tdx" }, { deploymentId: digest }, { releaseTag: digest },
    { rootDerSha256: digest }, { caBundleSha256: digest }, { maxSessionTtlSeconds: 2 ** 32 },
    ...[collector.pcrs.pcr1, "0x" + "00".repeat(48), digest].map(pcr0 => ({ pcrs: { ...collector.pcrs, pcr0 } })),
  ]) reject({ collector: { ...collector, ...change } });
  for (const change of [
    { sigSuite: "experimental" }, { blsSuite: session.blsSuite.slice(0, -1) },
    { signatureEncoding: session.publicKeyEncoding }, { publicKeyEncoding: session.signatureEncoding },
    { publicKeyBytes: 255 }, { signatureBytes: 129 }, { receiptBytes: 177 },
    { domains: { ...session.domains, register: session.domains.receipt } },
  ]) reject({ session: { ...session, ...change } });
  for (const change of [
    { scheme: "plonk" }, { profileId: "experimental" }, { curve: "bn254" }, { proofEncoding: "raw" },
    { proofBytes: 577 }, { publicInputs: proof.publicInputs.toReversed() }, { publicInputs: [...proof.publicInputs, "extra"] },
    { commitments: 0 }, { commitments: 2 }, { commitmentHash: "keccak256" },
    { constraints: 0 }, { constraints: 2_097_152 }, { constraints: 4_194_304 }, { domainSize: 8_388_608 },
    { setup: { ...proof.setup, phase1Source: "disposable" } },
    { artifacts: { ...proof.artifacts, "nitro-prover": "0x" + "AB".repeat(32) } },
    { artifacts: { ...proof.artifacts, "compact.key": digest } },
  ]) reject({ proof: { ...proof, ...change } });
  reject({ offline: { ...offline, compactKeyEncoding: "bls12-381-unpadded-c1c0-1440" } });
});

test("optional release, consumer and revocation pins use the same closed schema", () => {
  const extended = repin({
    ...body,
    activation: { ...activation, distrustFromMs: retireAtMs },
    proof: {
      ...proof,
      toolchain: { ...proof.toolchain, solc: "0.8.30", solanaPlatformTools: "v1.58" },
      setup: { ...proof.setup, phase1Source: "filecoin-challenge-19", phase1Beacon: digest, phase2Beacon: digest },
      artifacts: {
        ...proof.artifacts, "registration.pk.raw": digest, "nitro-prover": digest, "vk.json": digest, "ceremony.json": digest,
      },
    },
    consumers: {
      evm: [{ ...consumers.evm[0], minConfirmations: 2 }],
      solana: [{ ...consumers.solana[0], commitment: "finalized" }],
    },
    offline: {
      ...offline, revokedKeys: [{ keyHash: digest, ...cutoff }],
      revokedReleases: [{ releaseTag: collector.releaseTag, ...cutoff }],
    },
  });
  assert.equal(extended.offline.revokedKeys[0]?.effectiveCutoffMs, activeFromMs);
  assert.equal(extended.consumers.solana[0]?.commitment, "finalized");
  for (const change of [
    { activeFromMs: 0 }, { activeFromMs: retireAtMs }, { retireAtMs: 2 ** 53 }, { distrustFromMs: 1.5 },
    { historicalIntervals: [{ fromMs: retireAtMs, toMs: activeFromMs }] },
    { historicalIntervals: [{ fromMs: activeFromMs, toMs: retireAtMs, extra: true }] },
  ]) reject({ activation: { ...activation, ...change } });
  reject({ offline: { ...offline, revokedKeys: [{ keyHash: digest, ...cutoff, revokedAtMs: 1 }] } });
  reject({ offline: { ...offline, revokedReleases: [{ releaseTag: digest, revokedAtMs: retireAtMs }] } });
  for (const change of [
    { evm: [] }, { solana: [] }, { evm: [{ ...consumers.evm[0], minConfirmations: 0 }] },
    { evm: [{ ...consumers.evm[0], registryAddress: digest }] },
    { solana: [{ ...consumers.solana[0], commitment: "processed" }] },
    { solana: [{ ...consumers.solana[0], programId: "0".repeat(32) }] },
  ]) reject({ consumers: { ...consumers, ...change } });
});
