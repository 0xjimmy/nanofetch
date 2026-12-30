import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { canonicalJson } from "@nanofetch/sdk";
import { authenticateManifest } from "./nf/release.ts";

test("the release authority signs the canonical manifest bytes and the deployment pins them independently", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const authority = `0x${publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex")}` as const;
  const body = { releaseAuthority: authority, manifestVersion: 1, proof: { artifacts: { "compact.key": "abc" } } };
  const encoded = Buffer.from(JSON.stringify(body, null, 2));
  const canonical = Buffer.from(canonicalJson(body));
  const pin = `0x${createHash("sha256").update(canonical).digest("hex")}` as const;
  const signature = sign(null, canonical, privateKey);
  assert.deepEqual(authenticateManifest(encoded, signature, pin, authority).canonical, canonical);
  assert.throws(() => authenticateManifest(encoded, signature, authority, authority));
  assert.throws(() => authenticateManifest(encoded, signature, pin, pin));
  assert.throws(() => authenticateManifest(encoded, sign(null, encoded, privateKey), pin, authority));
  const duplicate = Buffer.from('{"manifestVersion":1,' + encoded.toString().slice(1));
  assert.throws(() => authenticateManifest(duplicate, signature, pin, authority));
  assert.throws(() => authenticateManifest(Buffer.from(JSON.stringify({ ...body, experimental: true })), signature, pin, authority));
});
