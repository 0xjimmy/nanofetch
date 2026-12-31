import { bls12_381 } from "@noble/curves/bls12-381.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { resolve } from "node:path";
import { mkdirSync } from "node:fs";

const domain = Buffer.from("nanofetch:receipt:v1");
const spec = Buffer.from("2170f2c1af2bd1b08347f089a77b737942c161358910658a9cc61fed4e455776", "hex");

function u64(value: number) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(value));
  return buf;
}

function keccak(...parts: Uint8Array[]) {
  return Buffer.from(keccak_256(Buffer.concat(parts)));
}

function sha(...parts: Uint8Array[]) {
  return Buffer.from(sha256(Buffer.concat(parts)));
}

function padded(point: Uint8Array, order: number[]) {
  // Noble encodes c1 before c0. EIP-2537 pads each c0, c1 limb to 64 bytes.
  const key = Buffer.alloc(64 * order.length);
  for (const [index, start] of order.entries()) {
    key.set(point.subarray(start, start + 48), index * 64 + 16);
  }
  return key;
}

export function prove(ids: Buffer[]) {
  const root = resolve(import.meta.dir, "..");
  const scratch = resolve(root, "target");
  mkdirSync(scratch, { recursive: true });
  const run = Bun.spawnSync(
    [
      "go",
      "run",
      "-C",
      resolve(root, "../../circuits"),
      "-mod=readonly",
      resolve(import.meta.dir, "prove.go"),
      scratch,
      ...ids.map((id) => id.toString("hex")),
    ],
    { env: { PATH: process.env.PATH, HOME: process.env.HOME }, stderr: "inherit" },
  );
  if (run.exitCode !== 0 || run.stdout.length !== 1440 + ids.length * 576) {
    throw new Error("Failed to generate test proofs");
  }
  return run.stdout;
}

export function makeSession(deployment: Buffer, issued: number, testSeed?: Uint8Array) {
  const { publicKey, secretKey } = ml_dsa65.keygen(testSeed);
  const bls = bls12_381.shortSignatures.keygen(testSeed ? new Uint8Array(48).fill(testSeed[0]) : undefined);
  const blsKey = padded(bls.publicKey.toBytes(false), [48, 0, 144, 96]);
  const sibling = keccak(Buffer.from("nanofetch:key:v1:bls12381-g1-min-sig-v1"), blsKey);
  const leaf = keccak(Buffer.from("nanofetch:key:v1:ml-dsa-65-v1"), publicKey);
  const keyHash = keccak(Buffer.from("nanofetch:keyset:v1"), sibling, leaf);
  const expires = issued + 86_400_000;
  const idFor = (key: Buffer) =>
    sha(Buffer.from("nanofetch:register:v1"), deployment, key, u64(issued), u64(expires));
  const id = idFor(keyHash);
  const feed = sha(Buffer.from("nanofetch:feed:v1"), deployment, spec);
  function sign(observed: number) {
    const started = observed - 300;
    const payload = Buffer.alloc(64);
    payload.writeBigUInt64BE(400000100n, 24);
    payload.set(u64(started), 56);
    const digest = sha(domain, id, feed, u64(started), u64(observed), keccak(payload));
    const signature = ml_dsa65.sign(digest, secretKey, { context: domain });
    const point = bls12_381.shortSignatures.hash(digest, "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_");
    const blsSig = padded(bls12_381.shortSignatures.sign(point, bls.secretKey).toBytes(false), [0, 48]);
    return { started, observed, payload, signature, blsSig };
  }
  return {
    id,
    blsKey,
    leaf,
    deployment,
    feed,
    keyHash,
    sibling,
    issued,
    expires,
    publicKey,
    sign,
    singleId: idFor(keccak(publicKey)),
  };
}
