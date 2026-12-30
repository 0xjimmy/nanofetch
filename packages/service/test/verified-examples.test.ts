import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test } from "bun:test";
import { bytesToHex, isHash } from "viem";
import { parsePolicy } from "@nanofetch/sdk";
import example from "../../../docs/examples/policy.json";
import observation from "../../../docs/examples/observation.json";
import registration from "../../../docs/examples/registration.json";
import { testManifest } from "../../sdk/test/manifest-fixture.ts";
import { consumerCode, chainInput } from "../src/routes/playground/consumers.ts";
import { integrationCode } from "../src/routes/playground/integrate.tsx";

// Run the copied snippets in a separate process. Only the HTTP transport and clock are synthetic.
test("Builder SDK and HTTP examples verify and pack the shared chain input", () => {
  const fixture = (name: string) => bytesToHex(readFileSync(new URL("../../contracts/testdata/" + name, import.meta.url)));
  const { body, pins } = testManifest(fixture("compact.key"));
  const session = { ...registration.session, registrationProof: fixture("proof.bin") };
  const { policyHash } = observation.request;
  assert.ok(isHash(policyHash));
  const policy = parsePolicy(example);
  const ageMs = 60_000;
  const dir = mkdtempSync("./node_modules/.verified-examples-");
  const write = (name: string, code: string) => writeFileSync(dir + "/" + name + ".ts", code);
  try {
    write("trusted-release", `export const manifest = ${JSON.stringify(body)}, pins = ${JSON.stringify(pins)};`);
    write("verify", consumerCode(policyHash, ageMs, policy.program.outputs).ts);
    write("pack", chainInput);
    write("check", `
      import { createVerifierTrust } from "@nanofetch/sdk";
      import { manifest, pins } from "./trusted-release";
      import { consume } from "./verify";
      import assert from "node:assert/strict";
      import { bytesToHex } from "viem";
      const observation = ${JSON.stringify(observation)};
      const policy = ${JSON.stringify(policy)};
      Date.now = () => observation.result.observedAtMs;
      globalThis.fetch = async url => {
        const path = new URL(url).pathname;
        if (path === "/api/observe") return Response.json(observation.result);
        if (path === "/api/policies/" + observation.request.policyHash) return Response.json(policy);
        if (path === "/api/sessions/" + observation.result.keyHash) return Response.json(${JSON.stringify(session)});
        throw new Error(path);
      };
      const { input } = await import("./pack");
      const { result, session, observedAfterMs } = await import("./observe");
      const values = await consume(createVerifierTrust(manifest, pins), policy, result, session, observedAfterMs);
      assert.equal(values.price, 400000100n);
      assert.equal(bytesToHex(input.receipt), observation.expected.receipt);
      assert.equal(bytesToHex(input.publicKey), session.publicKey);
      assert.equal(bytesToHex(input.payload), observation.result.payload);
    `);
    for (const http of [true, false]) {
      write("observe", integrationCode({ policy, ageMs, payment: "API key" }, http ? undefined : policyHash, http));
      const process = Bun.spawnSync([Bun.which("bun")!, dir + "/check.ts"], {
        env: { NANOFETCH_URL: "https://example.invalid", NANOFETCH_API_KEY: "test" },
      });
      assert.equal(process.exitCode, 0, process.stderr.toString());
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
}, 20_000);
