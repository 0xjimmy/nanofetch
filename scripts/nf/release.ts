import { createHash, createPublicKey, verify } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import * as sdk from "@nanofetch/sdk";
import { requireDeployment, type NanoFetchConfig } from "./config.ts";

export async function fileDigest(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

const required = ["registration.r1cs", "registration.pk", "registration.vk", "compact.key", "Verifier.sol", "nitro-prover"];
const icicle = ["icicle-backend.tar.gz", "registration.pk.raw"];
const allowed = new Set([...required, ...icicle, "vk.json", "ceremony.json"]);

function fields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid release object.");
  return Object.fromEntries(Object.entries(value));
}

function digest(value: unknown): sdk.Hash {
  if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/.test(value)) throw new Error("Invalid SHA-256 pin.");
  return value as sdk.Hash;
}

export function authenticateManifest(
  raw: Uint8Array, signature: Uint8Array, expected: sdk.Hash, authority: sdk.Hex,
) {
  const body = fields(sdk.parseStrictJson(raw));
  const canonical = Buffer.from(sdk.canonicalJson(body));
  if (body.signatures !== undefined || body.manifestVersion !== 1 || body.experimental === true ||
      body.releaseAuthority !== authority || signature.length !== 64 ||
      "0x" + createHash("sha256").update(canonical).digest("hex") !== expected) {
    throw new Error("Release manifest identity mismatch.");
  }
  const key = createPublicKey({
    key: Buffer.from("302a300506032b6570032100" + digest(authority).slice(2), "hex"), type: "spki", format: "der",
  });
  if (!verify(null, canonical, key, signature)) throw new Error("Invalid release signature.");
  return { body, canonical };
}

export async function verifyRelease(cfg: NanoFetchConfig) {
  const deployment = requireDeployment(cfg);
  const { directory, releaseAuthority, manifest: manifestDigest } = deployment.verifier;
  const dir = resolve(directory);
  async function artifact(name: string, max = Number.MAX_SAFE_INTEGER) {
    const path = join(dir, name);
    const info = await lstat(path);
    if (!info.isFile() || info.size === 0 || info.size > max) throw new Error("Invalid release file: " + name);
    return path;
  }

  const { body, canonical } = authenticateManifest(
    await readFile(await artifact("manifest.json", 65_536)), await readFile(await artifact("manifest.sig", 64)),
    manifestDigest, releaseAuthority,
  );
  const collector = fields(body.collector);
  if (collector.rootDerSha256 !== "0x641a0321a3e244efe456463195d606317ed7cdcc3c1756e09893f3c68f79bb5b") {
    throw new Error("Expected AWS Nitro Enclaves Root-G1.");
  }
  const measurements = fields(collector.pcrs);
  for (const pcr of ["pcr0", "pcr1", "pcr2"]) {
    const value = measurements[pcr];
    if (typeof value !== "string" || !/^0x[0-9a-f]{96}$/.test(value) || /^0x0+$/.test(value)) {
      throw new Error("Missing or debug-mode Nitro measurements.");
    }
  }
  const releaseTag = digest(collector.releaseTag);
  const deploymentId = digest(collector.deploymentId);
  const caHash = digest(collector.caBundleSha256);
  const window = cfg.trust.ca.windows[caHash.slice(2)];
  const now = Date.now();
  if (collector.imageSha256 !== deployment.collector.image || caHash !== "0x" + cfg.trust.ca.sha256 ||
      !window || window.activeFromMs > now || (window.retireAtMs && window.retireAtMs <= now) ||
      (window.distrustFromMs && window.distrustFromMs <= now) ||
      typeof collector.maxSessionTtlSeconds !== "number" ||
      collector.maxSessionTtlSeconds < deployment.collector.sessionTtlSeconds) {
    throw new Error("Collector pins or session lifetime do not match the release.");
  }
  const hashes = fields(fields(body.proofs === undefined ? body.proof : fields(body.proofs)[sdk.GNARK]).artifacts);
  if (Object.keys(hashes).some(name => !allowed.has(name)) || required.some(name => !Object.hasOwn(hashes, name))) {
    throw new Error("Unsupported or incomplete prover release.");
  }
  if (deployment.prover.runner === "gnark-icicle") {
    for (const name of icicle) {
      if (!Object.hasOwn(hashes, name)) throw new Error("Missing ICICLE artifact: " + name);
    }
  }
  const files = new Map<string, { path: string; sha256: string }>();
  const pins = { ...hashes, "collector.eif": deployment.collector.image, "nanofetch-parent": deployment.collector.parent };
  for (const [name, pin] of Object.entries(pins)) {
    const path = await artifact(name, name === "compact.key" ? 1440 : undefined);
    const sha256 = digest(pin).slice(2);
    if (await fileDigest(path) !== sha256) throw new Error("Release digest mismatch: " + name);
    files.set(name, { path, sha256 });
  }
  const compactKey = await readFile(join(dir, "compact.key"));
  if (compactKey.length !== 1440) throw new Error("Invalid compact verifier key.");
  const verifier = { body, pins: { manifestDigest, releaseAuthority, compactKey: `0x${compactKey.toString("hex")}` as const } };
  const trust = sdk.createVerifierTrust(body, verifier.pins);
  const { activation, offline } = trust.manifest;
  if (trust.manifestDigest !== manifestDigest || now < activation.activeFromMs || now >= activation.retireAtMs ||
      (activation.distrustFromMs !== undefined && now >= activation.distrustFromMs) ||
      (window.retireAtMs && activation.retireAtMs > window.retireAtMs) ||
      (window.distrustFromMs && activation.retireAtMs > window.distrustFromMs) ||
      offline.revokedReleases.some((r: { releaseTag: string; effectiveCutoffMs: number }) =>
        r.releaseTag === releaseTag && now >= r.effectiveCutoffMs)) {
    throw new Error("Release is inactive, revoked or outside the approved CA window.");
  }
  const consumers = fields(body.consumers);
  const targets = new Set<string>();
  for (const kind of ["evm", "solana"]) {
    const entries = consumers[kind];
    if (!Array.isArray(entries)) throw new Error("Missing registry pins.");
    for (const entry of entries) {
      const pin = fields(entry);
      const name = kind === "evm" ? `evm:${pin.chainId}:${pin.registryAddress}` : `solana:${pin.cluster}:${pin.programId}`;
      if (targets.has(name)) throw new Error("Ambiguous registry pin.");
      targets.add(name);
    }
  }
  for (const target of deployment.autoRegister) {
    if (!targets.has(target)) throw new Error("Registry target missing from the signed release.");
  }
  return { deployment, manifestDigest, verifier, canonical, files, deploymentId, releaseTag, caHash };
}
