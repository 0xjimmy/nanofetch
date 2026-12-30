// Run with Bun from packages/sdk. Build and install into a new external project.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bytesToHex } from "viem";
import { testManifest } from "./manifest-fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "nanofetch-sdk-"));
const run = (cmd, args, cwd = dir) => execFileSync(cmd, args, { cwd, stdio: "inherit" });
run("pnpm", ["pack", "--pack-destination", dir], process.cwd());
writeFileSync(join(dir, "package.json"), '{"private":true,"type":"module"}');
run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", "./nanofetch-sdk-0.0.0.tgz"]);
const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
for (const name of Object.keys(lock.packages)) {
  if (/node_modules\/(?:@cloudflare\/|hono$|preact$|wrangler$|workerd$)/.test(name)) throw new Error(name);
}

const fixture = name => bytesToHex(readFileSync("../contracts/testdata/" + name));
const example = name => JSON.parse(readFileSync("../../docs/examples/" + name + ".json", "utf8"));
const inputs = {
  ...testManifest(fixture("compact.key")), policy: example("policy"), result: example("observation").result,
  session: { ...example("registration").session, registrationProof: fixture("proof.bin") },
};
writeFileSync(join(dir, "verify.ts"), `
import { createPolicyVerifier, createVerifierTrust, parseObservation, parsePolicy, parseSession } from "@nanofetch/sdk";
const input = ${JSON.stringify(inputs)} as const;
const result = parseObservation(input.result);
const session = parseSession(input.session);
const start = performance.now();
const trust = createVerifierTrust(input.body, input.pins);
const verifier = await createPolicyVerifier(parsePolicy(input.policy), trust);
const options = { nowMs: result.observedAtMs, observedAfterMs: result.observedAtMs - 1 };
const resolved = await trust.resolveSession(result.keyHash, async () => session);
const cold = performance.now() - start;
const repeat = performance.now();
for (let i = 0; i < 3; i++) {
  const check = verifier.verifyLive(result, resolved, options);
  if (!check.ok || check.values.price !== 400000100n) throw new Error("Live verification failed.");
}
const warm = (performance.now() - repeat) / 3;
if (!verifier.verifyHistory(result, resolved).ok ||
    verifier.verifyLive(result, resolved, { ...options, nowMs: session.expiresAtMs }).ok ||
    verifier.verifyHistory({ ...result, signature: result.keyHash }, resolved).ok) throw new Error("Invalid verification result.");
const summary = "PASS. Cold registration " + cold.toFixed(1) + " ms. Mean receipt " + warm.toFixed(1) + " ms.";
console.log(summary);
if (typeof document !== "undefined") document.body.textContent = summary;
`);
run(join(process.cwd(), "node_modules/.bin/tsc"), ["--noEmit", "--skipLibCheck", "--strict", "--target", "es2024", "--module", "nodenext", "verify.ts"]);
run("node", ["verify.ts"]);
run("bun", ["build", "verify.ts", "--target", "browser", "--minify", "--outfile", "verify.js"]);
writeFileSync(join(dir, "index.html"), '<!doctype html><title>SDK check</title><body>Verifying<script type="module" src="/verify.js"></script>');
console.log("Serve the test page from", dir);
