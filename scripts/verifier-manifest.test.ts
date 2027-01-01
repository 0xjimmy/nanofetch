import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import observation from "../docs/examples/observation.json" with { type: "json" };
import registration from "../docs/examples/registration.json" with { type: "json" };
import schema from "../docs/schemas/verifier-manifest.schema.json" with { type: "json" };

const validate = new Ajv2020({ strict: true }).compile(schema);
const { evidenceKind, releaseTag, rootHash, pcr0, pcr1, pcr2, caHash } = observation.inputs;
const { deploymentId, issuedAtMs, expiresAtMs, keyHash } = registration.session;

// This fixture tests structure only. The examples contain no release artifacts.
const digest = "0x" + "07".repeat(32);
const body = {
  manifestVersion: 1,
  releaseAuthority: "example-release",
  activation: { activeFromMs: issuedAtMs, retireAtMs: expiresAtMs },
  collector: {
    provider: "nitro",
    evidenceKind,
    releaseTag,
    rootDerSha256: rootHash,
    pcrs: { pcr0, pcr1, pcr2 },
    imageSha256: digest,
    caBundleSha256: caHash,
    deploymentId,
    maxSessionTtlSeconds: registration.ttlSeconds,
  },
  session: {
    sigSuite: "bls12381-g1-min-sig-v1",
    blsSuite: "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_",
    signatureEncoding: "eip2537-g1-128",
    publicKeyEncoding: "eip2537-g2-256",
    publicKeyBytes: 256,
    signatureBytes: 128,
    receiptBytes: 176,
    domains: {
      boot: "nanofetch:boot:v1",
      deployment: "nanofetch:deployment:v1",
      register: "nanofetch:register:v1",
      receipt: "nanofetch:receipt:v1",
      policy: "nanofetch:policy:v1",
      spec: "nanofetch:spec:v1",
      feed: "nanofetch:feed:v1",
    },
  },
  proof: {
    scheme: "gnark-groth16-bls12381-pedersen1-v1",
    profileId: "nitro-register-gnark-groth16-bls12-381-1",
    curve: "bls12-381",
    proofEncoding: "bls12-381-gnark-solidity-576",
    proofBytes: 576,
    publicInputs: ["sessionIdHi", "sessionIdLo"],
    commitments: 1,
    commitmentHash: "keccak256-mod-fr",
    constraints: 4_194_303,
    domainSize: 4_194_304,
    toolchain: {
      go: "go1.26.8",
      gnark: "v0.16.5",
      gnarkCrypto: "v0.22.1-0.20261109214502-1b28c4e97311",
    },
    setup: {
      phase1Sha256: digest,
      phase2Sha256: digest,
    },
    artifacts: {
      "registration.r1cs": digest,
      "registration.pk": digest,
      "registration.vk": digest,
      "compact.key": digest,
      "Verifier.sol": digest,
    },
  },
  consumers: {
    evm: [{
      chainId: 1,
      registryAddress: "0x" + "11".repeat(20),
      verifierAddress: "0x" + "22".repeat(20),
      verifierCodeHash: digest,
    }],
    solana: [{ cluster: "devnet", programId: "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi" }],
  },
  offline: {
    compactKeyEncoding: "bls12-381-unpadded-c0c1-1440",
    vectorsSha256: digest,
    trustUpdateSource: "https://example.org/trust",
    revokedKeys: [],
    revokedReleases: [],
  },
};
const { activation, collector, session, proof, consumers, offline } = body;

function rejectExtraField(manifest: object, section: object) {
  Reflect.set(section, "extra", true);
  assert.equal(validate(manifest), false, `accepted extra field in ${JSON.stringify(section)}`);
  Reflect.deleteProperty(section, "extra");
}

test("the published manifest schema matches the schema embedded in the prover", () => {
  assert.deepEqual(readFileSync("docs/schemas/verifier-manifest.schema.json"),
    readFileSync("packages/circuits/release/verifier-manifest.schema.json"));
});

test("the manifest schema accepts the required pins and optional history, ICICLE, raw key and confirmation settings", () => {
  assert.ok(validate(body), JSON.stringify(validate.errors));
  const cutoff = { revokedAtMs: expiresAtMs, effectiveCutoffMs: issuedAtMs };
  const extended = {
    ...body,
    activation: {
      ...activation,
      distrustFromMs: expiresAtMs,
      historicalIntervals: [{ fromMs: issuedAtMs, toMs: expiresAtMs }],
    },
    proof: {
      ...proof,
      toolchain: { ...proof.toolchain, solc: "0.8.30", solanaPlatformTools: "v1.58" },
      setup: { ...proof.setup, phase1Source: "filecoin-challenge-19", phase1Beacon: digest, phase2Beacon: digest },
      artifacts: {
        ...proof.artifacts, "registration.pk.raw": digest, "nitro-prover": digest,
        "vk.json": digest, "ceremony.json": digest, "icicle-backend.tar.gz": digest,
      },
    },
    consumers: {
      evm: [{ ...consumers.evm[0], minConfirmations: 2 }],
      solana: [{ ...consumers.solana[0], commitment: "finalized" }],
    },
    offline: {
      ...offline,
      revokedKeys: [{ keyHash, ...cutoff }],
      revokedReleases: [{ releaseTag, ...cutoff }],
    },
  };
  assert.ok(validate(extended), JSON.stringify(validate.errors));
  for (const entry of [
    ...extended.activation.historicalIntervals,
    ...extended.offline.revokedKeys,
    ...extended.offline.revokedReleases,
  ]) rejectExtraField(extended, entry);
});

test("each pin in the minimal body is required and each object rejects extra fields", () => {
  const copy = structuredClone(body);
  for (const section of [
    copy, copy.activation, copy.collector, copy.collector.pcrs, copy.session, copy.session.domains,
    copy.proof, copy.proof.toolchain, copy.proof.setup, copy.proof.artifacts, copy.consumers,
    ...copy.consumers.evm, ...copy.consumers.solana, copy.offline,
  ]) {
    for (const [key, value] of Object.entries(section)) {
      Reflect.deleteProperty(section, key);
      assert.equal(validate(copy), false, `accepted missing ${key}`);
      Reflect.set(section, key, value);
    }
    rejectExtraField(copy, section);
  }
  assert.ok(validate(copy));
});

function reject(change: object) {
  assert.equal(validate({ ...body, ...change }), false, JSON.stringify(change));
}

test("the manifest schema rejects other providers, suites, codecs, domains and proof layouts", () => {
  reject({ manifestVersion: 2 });
  reject({ experimental: true });
  reject({ signature: digest });
  reject({ manifestDigest: digest });
  reject({ collector: { ...collector, provider: "tdx" } });
  reject({ collector: { ...collector, evidenceKind: 2 } });
  for (const change of [
    { sigSuite: "experimental" }, { blsSuite: session.blsSuite.slice(0, -1) },
    { signatureEncoding: session.publicKeyEncoding }, { publicKeyEncoding: session.signatureEncoding },
    { publicKeyBytes: 255 }, { signatureBytes: 129 }, { receiptBytes: 177 },
    { domains: { ...session.domains, register: session.domains.receipt } },
  ]) reject({ session: { ...session, ...change } });
  for (const change of [
    { scheme: "plonk" }, { profileId: "nitro-direct-gnark-groth16-bn254-1" }, { curve: "bn254" },
    { proofEncoding: "bn254-affine-be-384" }, { proofBytes: 384 }, { proofBytes: 577 },
    { publicInputs: proof.publicInputs.toReversed() }, { publicInputs: [...proof.publicInputs, "extra"] },
    { commitments: 0 }, { commitments: 2 }, { commitmentHash: "keccak256" },
    { constraints: 0 }, { constraints: 2_097_152 }, { constraints: 4_194_304 }, { domainSize: 8_388_608 },
    { setup: { ...proof.setup, phase1Source: "disposable" } },
    { artifacts: { ...proof.artifacts, "nitro-prover": "unverified" } },
    { artifacts: { ...proof.artifacts, "icicle-backend.tar.gz": "unverified" } },
    { artifacts: { ...proof.artifacts, "experimental.key": digest } },
  ]) reject({ proof: { ...proof, ...change } });
  reject({ offline: { ...offline, compactKeyEncoding: "bls12-381-unpadded-c1c0-1440" } });
});

test("the manifest schema rejects malformed pins, time bounds, chain settings and revocations", () => {
  reject({ releaseAuthority: " " });
  reject({ activation: { ...activation, activeFromMs: 0 } });
  reject({ activation: { ...activation, retireAtMs: 2 ** 53 } });
  reject({ activation: { ...activation, historicalIntervals: [{ fromMs: issuedAtMs }] } });
  for (const maxSessionTtlSeconds of [0, 1.5, 2 ** 32]) reject({ collector: { ...collector, maxSessionTtlSeconds } });
  for (const pcr0 of [digest, "0x" + "00".repeat(48)]) reject({ collector: { ...collector, pcrs: { pcr0, pcr1, pcr2 } } });
  for (const value of [digest.slice(2), digest + "00", "0x" + "AB".repeat(32)]) {
    reject({ proof: { ...proof, artifacts: { ...proof.artifacts, "compact.key": value } } });
  }
  reject({ consumers: { ...consumers, evm: [] } });
  reject({ consumers: { ...consumers, solana: [] } });
  reject({ consumers: { ...consumers, evm: [{ ...consumers.evm[0], verifierAddress: digest }] } });
  reject({ consumers: { ...consumers, solana: [{ ...consumers.solana[0], commitment: "processed" }] } });
  reject({ offline: { ...offline, revokedKeys: [{ keyHash, revokedAtMs: expiresAtMs }] } });
  reject({ offline: { ...offline, revokedReleases: [releaseTag] } });
});

test("modular key bindings and scheme-specific pins are closed", async () => {
  const { GNARK, ML_DSA, blsDescriptor, mlDsaDescriptor } = await import("../packages/sdk/src/suites.ts");
  const { proof, ...base } = body;
  const modular = {
    ...base, proofs: { [GNARK]: proof },
    session: { keyBinding: "keyset-v1", sigSuites: [blsDescriptor, mlDsaDescriptor], domains: session.domains },
    consumers: { ...consumers, stellar: [{ networkPassphrase: "test", contractId: "test", sigSuite: ML_DSA }] },
  };
  assert.ok(validate(modular), JSON.stringify(validate.errors));
  reject({ consumers: modular.consumers });
  for (const suite of modular.session.sigSuites) {
    const single = { ...modular, session: { ...modular.session, keyBinding: "single-keccak256", sigSuites: [suite] } };
    assert.ok(validate({ ...single, consumers }));
    assert.equal(validate(single), suite.id === ML_DSA);
  }
  for (const sigSuites of [[], [blsDescriptor], [blsDescriptor, blsDescriptor], [mlDsaDescriptor, blsDescriptor],
    [blsDescriptor, { ...mlDsaDescriptor, context: "HashML-DSA" }]]) {
    assert.equal(validate({ ...modular, session: { ...modular.session, sigSuites } }), false);
  }
  for (const proofs of [{}, { other: proof }, { [GNARK]: { ...proof, commitments: 0 } },
    { [GNARK]: { ...proof, artifacts: { ...proof.artifacts, "compact.key": "bad" } } }]) {
    assert.equal(validate({ ...modular, proofs }), false);
  }
  assert.equal(validate({ ...modular, proof }), false);
});
