import { BLS, ML_DSA, GNARK, blsDescriptor, mlDsaDescriptor } from "./suites.ts";
import { concatHex, isHex, sha256, stringToHex, type Hash, type Hex } from "viem";
import { canonicalJson, text, utf8 } from "./policy-json.ts";

type Parser<T> = (value: unknown, path: string) => T;
type Fields = Record<string, Parser<unknown>>;
type Parsed<F extends Fields> = { readonly [K in keyof F]: ReturnType<F[K]> };

function invalid(path: string): never {
  throw new Error(`Invalid ${path}.`);
}

// Read each field once. Never call an accessor, iterator or toJSON on the input.
function field(input: object, key: string, path: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(input, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) invalid(path);
  return descriptor.value;
}

function object<R extends Fields, O extends Fields = {}>(required: R, optional?: O) {
  return (input: unknown, path: string): Parsed<R> & Partial<Parsed<O>> => {
    if (!input || typeof input !== "object" || Array.isArray(input)) invalid(path);
    const prototype = Object.getPrototypeOf(input);
    if (prototype !== null && prototype !== Object.prototype) invalid(path);
    const result: Record<string, unknown> = Object.create(null);
    for (const key of Reflect.ownKeys(input)) {
      if (typeof key !== "string") invalid(path);
      const at = path + "." + key;
      const parse = Object.hasOwn(required, key) ? required[key]
        : optional && Object.hasOwn(optional, key) ? optional[key] : undefined;
      if (!parse) invalid(at);
      result[key] = parse(field(input, key, at), at);
    }
    for (const key of Object.keys(required)) {
      if (!Object.hasOwn(result, key)) invalid(path + "." + key);
    }
    // Each output field came from its own parser. All required fields are present.
    return Object.freeze(result) as Parsed<R> & Partial<Parsed<O>>;
  };
}

function list<T>(parse: Parser<T>, minimum = 0): Parser<readonly T[]> {
  return (input, path) => {
    if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype) invalid(path);
    const length: unknown = Object.getOwnPropertyDescriptor(input, "length")?.value;
    if (typeof length !== "number" || length < minimum || Reflect.ownKeys(input).length !== length + 1) invalid(path);
    const items: T[] = [];
    for (let i = 0; i < length; i++) {
      const at = `${path}[${i}]`;
      items.push(parse(field(input, String(i), at), at));
    }
    return Object.freeze(items);
  };
}

function fixed<T extends string | number>(expected: T): Parser<T> {
  return (value, path) => value === expected ? expected : invalid(path);
}

function positive(max = Number.MAX_SAFE_INTEGER): Parser<number> {
  return (value, path) => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) invalid(path);
    return value;
  };
}

function nonblank(value: unknown, path: string) {
  const string = text(value, path);
  return /\S/.test(string) ? string : invalid(path);
}

function hex(bytes: number): Parser<Hex> {
  return (value, path) => {
    if (!isHex(value) || value.length !== 2 + 2 * bytes || value !== value.toLowerCase()) invalid(path);
    return value;
  };
}

const hash = hex(32);
const address = hex(20);
const pcrHex = hex(48);
function pcr(value: unknown, path: string) {
  const measurement = pcrHex(value, path);
  return /^0x0+$/.test(measurement) ? invalid(path) : measurement;
}

const limbs = Object.freeze(["sessionIdHi", "sessionIdLo"] as const);
function publicInputs(value: unknown, path: string) {
  const inputs = list(nonblank)(value, path);
  if (inputs.length !== limbs.length || inputs.some((name, i) => name !== limbs[i])) invalid(path);
  return limbs;
}

const time = positive();
const revocation = { revokedAtMs: time, effectiveCutoffMs: time };
const domains = object({
  boot: fixed("nanofetch:boot:v1"), deployment: fixed("nanofetch:deployment:v1"),
  register: fixed("nanofetch:register:v1"), receipt: fixed("nanofetch:receipt:v1"),
  policy: fixed("nanofetch:policy:v1"), spec: fixed("nanofetch:spec:v1"), feed: fixed("nanofetch:feed:v1"),
});
const legacySession = object({
  sigSuite: fixed("bls12381-g1-min-sig-v1"),
  blsSuite: fixed("BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_"),
  signatureEncoding: fixed("eip2537-g1-128"), publicKeyEncoding: fixed("eip2537-g2-256"),
  publicKeyBytes: fixed(256), signatureBytes: fixed(128), receiptBytes: fixed(176),
  domains,
});
function suiteId(value: unknown, path: string) {
  return value === BLS || value === ML_DSA ? value : invalid(path);
}
function descriptor(value: unknown, path: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(path);
  const id = suiteId(field(value, "id", path), path);
  const expected = id === BLS ? blsDescriptor : mlDsaDescriptor;
  const proto = Object.getPrototypeOf(value);
  if ((proto !== Object.prototype && proto !== null) || Reflect.ownKeys(value).length !== Object.keys(expected).length) invalid(path);
  for (const [key, pin] of Object.entries(expected)) {
    if (field(value, key, path) !== pin) invalid(path + "." + key);
  }
  return expected;
}
const modularSession = object({
  keyBinding(value, path) {
    if (value === "single-keccak256" || value === "keyset-v1") return value;
    return invalid(path);
  },
  sigSuites: list(descriptor, 1), domains,
}, { receiptBytes: fixed(176) });
function parseSession(input: unknown, path: string) {
  if (!input || typeof input !== "object" || !Object.hasOwn(input, "sigSuites")) return legacySession(input, path);
  const session = modularSession(input, path);
  const { keyBinding, sigSuites } = session;
  if (keyBinding === "single-keccak256" ? sigSuites.length !== 1 :
      sigSuites.length !== 2 || sigSuites[0]?.id !== BLS || sigSuites[1]?.id !== ML_DSA) invalid(path);
  return session;
}
const parseProof = object({
  scheme: fixed(GNARK),
  profileId: fixed("nitro-register-gnark-groth16-bls12-381-1"),
  curve: fixed("bls12-381"), proofEncoding: fixed("bls12-381-gnark-solidity-576"), proofBytes: fixed(576),
  publicInputs, commitments: fixed(1), commitmentHash: fixed("keccak256-mod-fr"),
  constraints: positive(4_194_303), domainSize: fixed(4_194_304),
  toolchain: object({ go: nonblank, gnark: nonblank, gnarkCrypto: nonblank }, {
    solc: nonblank, solanaPlatformTools: nonblank,
  }),
  setup: object({ phase1Sha256: hash, phase2Sha256: hash }, {
    phase1Source: fixed("filecoin-challenge-19"), phase1Beacon: hash, phase2Beacon: hash,
  }),
  artifacts: object({
    "registration.r1cs": hash, "registration.pk": hash, "registration.vk": hash, "compact.key": hash, "Verifier.sol": hash,
  }, { "icicle-backend.tar.gz": hash, "registration.pk.raw": hash, "vk.json": hash, "ceremony.json": hash, "nitro-prover": hash }),
});
const parseProofs = object({ [GNARK]: parseProof });
const parseBody = object({
  manifestVersion: fixed(1),
  releaseAuthority: nonblank,
  activation: object({ activeFromMs: time, retireAtMs: time }, {
    distrustFromMs: time,
    historicalIntervals: list(object({ fromMs: time, toMs: time })),
  }),
  collector: object({
    provider: fixed("nitro"), evidenceKind: fixed(1), releaseTag: hash, rootDerSha256: hash,
    pcrs: object({ pcr0: pcr, pcr1: pcr, pcr2: pcr }),
    imageSha256: hash, caBundleSha256: hash, deploymentId: hash, maxSessionTtlSeconds: positive(0xffff_ffff),
  }),
  session: parseSession,
  consumers: object({
    evm: list(object({
      chainId: positive(), registryAddress: address, verifierAddress: address, verifierCodeHash: hash,
    }, { minConfirmations: positive() }), 1),
    solana: list(object({
      cluster: nonblank,
      programId(value, path) {
        if (typeof value !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) invalid(path);
        return value;
      },
    }, {
      commitment(value: unknown, path: string): "confirmed" | "finalized" {
        return value === "confirmed" || value === "finalized" ? value : invalid(path);
      },
    }), 1),
  }, { stellar: list(object({ networkPassphrase: nonblank, contractId: nonblank, sigSuite: suiteId }), 1) }),
  offline: object({
    compactKeyEncoding: fixed("bls12-381-unpadded-c0c1-1440"),
    vectorsSha256: hash, trustUpdateSource: nonblank,
    revokedKeys: list(object({ keyHash: hash, ...revocation })),
    revokedReleases: list(object({ releaseTag: hash, ...revocation })),
  }),
}, { proof: parseProof, proofs: parseProofs });

function normalize(body: ReturnType<typeof parseBody>) {
  if (!!body.proof === !!body.proofs) invalid("manifest proof schemes");
  const proof = body.proof ?? body.proofs![GNARK];
  const proofs = body.proofs ?? Object.freeze({ [GNARK]: proof });
  const session = "sigSuites" in body.session ? body.session : Object.freeze({
    ...body.session, keyBinding: "single-keccak256" as const, sigSuites: Object.freeze([blsDescriptor]),
  });
  for (const consumer of body.consumers.stellar ?? []) {
    if (!session.sigSuites.some(s => s.id === consumer.sigSuite)) invalid("Stellar suite");
  }
  return { ...body, proof, proofs, session };
}

type ManifestPins = { manifestDigest: Hash; releaseAuthority: string; compactKey: Hex };
export type VerifierManifest = ReturnType<typeof normalize> & Readonly<ManifestPins>;

const parsed = new WeakSet<VerifierManifest>();

export function assertParsedManifest(manifest: VerifierManifest): void {
  if (!parsed.has(manifest)) throw new Error("Use parseManifest to verify the manifest first.");
}

/** Authenticate the pins separately. The body excludes the detached release signature. */
export function parseManifest(body: unknown, pins: ManifestPins): VerifierManifest {
  const raw = parseBody(body, "manifest");
  const manifest = normalize(raw);
  const { activation, collector, session, proof, offline } = manifest;
  if (proof.constraints <= proof.domainSize / 2) invalid("manifest.proof.constraints");
  const manifestDigest = sha256(utf8.encode(canonicalJson(raw)));
  if (manifestDigest !== field(pins, "manifestDigest", "manifest digest")) invalid("manifest digest");
  if (manifest.releaseAuthority !== field(pins, "releaseAuthority", "release authority")) invalid("release authority");
  const compactKey = hex(1440)(field(pins, "compactKey", "compact key"), "compact key");
  if (sha256(compactKey) !== proof.artifacts["compact.key"]) invalid("compact key digest");

  const { releaseTag, rootDerSha256, pcrs, caBundleSha256 } = collector;
  const deploymentId = sha256(concatHex([
    stringToHex(session.domains.deployment), releaseTag, "0x0001", rootDerSha256,
    pcrs.pcr0, pcrs.pcr1, pcrs.pcr2, caBundleSha256,
  ]));
  if (collector.deploymentId !== deploymentId) invalid("deployment ID");

  if (activation.activeFromMs >= activation.retireAtMs) invalid("activation interval");
  for (const { fromMs, toMs } of activation.historicalIntervals ?? []) {
    if (fromMs >= toMs) invalid("historical interval");
  }
  for (const entries of [offline.revokedKeys, offline.revokedReleases]) {
    for (const { revokedAtMs, effectiveCutoffMs } of entries) {
      if (effectiveCutoffMs > revokedAtMs) invalid("revocation cutoff");
    }
  }

  const snapshot = Object.freeze({ ...manifest, manifestDigest, compactKey });
  parsed.add(snapshot);
  return snapshot;
}
