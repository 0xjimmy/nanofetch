import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { loadConfig } from "./config.ts";
import { fetchOrLocateProofRelease, fileDigest, proverFiles, writeManifest } from "./proof.ts";

it("authenticates a verifier-only installation without the proving key", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nanofetch-manifest-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of proverFiles) await writeFile(join(dir, name), "test file " + name);
  await writeFile(
    join(dir, "ceremony.json"),
    JSON.stringify({
      circuitSha256: await fileDigest(join(dir, "observation.r1cs")),
    }),
  );
  const ceremony = await fileDigest(join(dir, "ceremony.json"));
  await assert.rejects(writeManifest(dir, "0".repeat(64)), /Ceremony/);
  const cfg = loadConfig().config;
  cfg.trust.proofRelease = { ...cfg.trust.proofRelease, ...(await writeManifest(dir, ceremony)) };
  const verify = (verifierOnly = false) =>
    fetchOrLocateProofRelease(cfg, { overrideDir: dir, verifierOnly, localOnly: true });
  assert.equal((await verify()).ok, true);
  await rm(join(dir, "observation.pk"));
  assert.equal((await verify()).ok, false);
  assert.equal((await verify(true)).ok, true);
  await writeFile(join(dir, "compact.key"), "altered");
  assert.match((await verify(true)).errors.join(" "), /Digest mismatch/);
  cfg.trust.proofRelease.manifestSha256 = "";
  assert.match((await verify(true)).errors.join(" "), /Publish and pin/);
});
