import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { checkAwsAuth, checkCloudflareAuth } from "./auth.ts";
import { isValidStageName, loadConfig, validateConfig } from "./config.ts";
import { nitroHostPolicy } from "./ec2-placement.ts";
import { estimateCost } from "./cost.ts";
import { ENV_SCHEMA, redactValue, renderEnvExample, requiredSstSecretsForTier } from "./env-schema.ts";
import { findRepoRoot, runCapture } from "./exec.ts";
import { runVariantSync, verifyTrustGeneratedFile } from "./variant-sync.ts";

describe("nanofetch.config.json schema validation", () => {
  it("accepts the repository's default nanofetch.config.json", () => {
    const { config } = loadConfig();
    assert.equal(config.schemaVersion, 1);
    assert.equal(config.variant.id, "nanofetch");
    assert.equal(config.cloudflare.productionDomain, "nanofetch.0xjimmy.xyz");
  });

  it("rejects unknown fields, bad prices, invalid VK hashes, and incomplete custom payment assets", () => {
    const { config } = loadConfig();
    const bad = structuredClone(config) as unknown as Record<string, unknown>;
    bad["extraField"] = true;
    const res1 = validateConfig(bad);
    assert.equal(res1.valid, false);
    assert.ok(res1.errors.some((e) => e.includes("extraField")));

    const badPay = structuredClone(config);
    badPay.gateway.payments.preset = "custom";
    badPay.gateway.auth.x402.priceUsd = "not-a-number";
    badPay.trust.proofRelease.vkSha256 = "short";
    const res2 = validateConfig(badPay);
    assert.equal(res2.valid, false);
    assert.ok(res2.errors.some((e) => e.includes("gateway.payments.custom")));
    assert.ok(res2.errors.some((e) => e.includes("gateway.auth.x402.priceUsd")));
    assert.ok(res2.errors.some((e) => e.includes("vkSha256")));
  });

  it("validates stage names strictly", () => {
    assert.equal(isValidStageName("production"), true);
    assert.equal(isValidStageName("dev-alice-1"), true);
    assert.equal(isValidStageName("BadStage"), false);
    assert.equal(isValidStageName("1starts-digit"), false);
    assert.equal(isValidStageName("a".repeat(33)), false);
  });
});

describe("env-schema & .env.selfhost.example parity", () => {
  it("covers AWS, Cloudflare, Admin Auth.js, and internal SST secrets", () => {
    const hostedSecrets = requiredSstSecretsForTier("hosted").map((s) => s.sstSecretName);
    assert.ok(hostedSecrets.includes("ProverToken"));
    assert.ok(hostedSecrets.includes("FleetControlToken"));
    assert.ok(hostedSecrets.includes("VerifierToken"));
    assert.ok(hostedSecrets.includes("MppSecretKey"));
    assert.ok(hostedSecrets.includes("AuthSecret"));
    assert.ok(hostedSecrets.includes("AuthResendKey"));
    assert.ok(ENV_SCHEMA.some((e) => e.name === "CLOUDFLARE_API_TOKEN"));
    assert.ok(ENV_SCHEMA.some((e) => e.name === "ADMIN_EMAILS"));
  });

  it("matches checked-in .env.selfhost.example byte-for-byte", () => {
    const expected = renderEnvExample();
    const actual = readFileSync(resolve(findRepoRoot(), ".env.selfhost.example"), "utf8");
    assert.equal(actual, expected);
  });

  it("redacts sensitive values safely", () => {
    assert.equal(redactValue(undefined), "<unset>");
    assert.equal(redactValue("short"), "***");
    const redacted = redactValue("super-secret-token-value-12345");
    assert.ok(!redacted.includes("secret-token"));
    assert.ok(redacted.includes("len=30"));
  });
});

describe("Nitro host policy", () => {
  it("defaults to Spot with the configured idle timeout and honors on-demand", () => {
    assert.deepEqual(nitroHostPolicy("production", 180), {
      market: "spot", quotaCode: "L-34B43A08", idleSeconds: 180,
    });
    assert.deepEqual(nitroHostPolicy("production", 180, "on-demand"), {
      market: "on-demand", quotaCode: "L-1216C47A", idleSeconds: 180,
    });
    assert.deepEqual(nitroHostPolicy("staging", 450), {
      market: "spot", quotaCode: "L-34B43A08", idleSeconds: 450,
    });
  });
});

describe("cost estimator", () => {
  it("reports $0/mo for sandbox and reflects fleet auto-stop savings for hosted", () => {
    const sandbox = estimateCost({
      tier: "sandbox",
      instanceType: "c6i.2xlarge",
      fleetEnabled: true,
      activeHoursPerDay: 1,
      verifierMode: "aws-lambda",
    });
    assert.equal(sandbox.idleMonthlyUsd, 0);
    assert.equal(sandbox.projectedMonthlyUsd, 0);

    const hostedFleet = estimateCost({
      tier: "hosted",
      instanceType: "c6i.2xlarge",
      fleetEnabled: true,
      activeHoursPerDay: 1,
      verifierMode: "aws-lambda",
    });
    const hostedAlwaysOn = estimateCost({
      tier: "hosted",
      instanceType: "c6i.2xlarge",
      fleetEnabled: false,
      activeHoursPerDay: 1,
      verifierMode: "aws-lambda",
    });
    assert.ok(hostedFleet.idleMonthlyUsd < 10, `expected <$10 idle, got ${hostedFleet.idleMonthlyUsd}`);
    assert.ok(hostedAlwaysOn.idleMonthlyUsd > 200, `expected >$200 always-on, got ${hostedAlwaysOn.idleMonthlyUsd}`);
  });
});

describe("variant sync & browser trust VK integrity", () => {
  it("verifies trust.generated.ts pins the configured verification key digest in nanofetch.config.json", () => {
    const { config } = loadConfig();
    const trustPath = resolve(findRepoRoot(), "packages/service/web/src/lib/verification/trust.generated.ts");
    const check = verifyTrustGeneratedFile(
      trustPath,
      config.trust.proofRelease.vkSha256,
    );
    assert.equal(check.ok, true, check.errors.join("\n"));
  });

  it("passes variant sync --check with zero drift", async () => {
    const res = await runVariantSync({ checkOnly: true });
    assert.equal(res.ok, true, res.errors.join("\n"));
    assert.equal(res.feedCount, 18);
  });
});

describe("strict pre-action auth checks", () => {
  it("fails fast with clear remediation when AWS CLI or Wrangler is unauthenticated", () => {
    const isolatedEnv: NodeJS.ProcessEnv = {
      PATH: process.env["PATH"],
      HOME: "/nonexistent-nf-test-home",
      AWS_CONFIG_FILE: "/nonexistent-nf-test-home/aws-config",
      AWS_SHARED_CREDENTIALS_FILE: "/nonexistent-nf-test-home/aws-creds",
      AWS_EC2_METADATA_DISABLED: "true",
      XDG_CONFIG_HOME: "/nonexistent-nf-test-home/xdg",
    };

    const aws = checkAwsAuth({ baseEnv: isolatedEnv });
    assert.equal(aws.ok, false);
    assert.ok((aws.remediation ?? []).some((line) => line.includes("aws sso login") || line.includes("aws configure")));

    const cf = checkCloudflareAuth({ baseEnv: isolatedEnv });
    assert.equal(cf.ok, false);
    assert.ok((cf.remediation ?? []).some((line) => line.includes("wrangler login")));
  });
});

describe("pnpm nf CLI JSON contracts", () => {
  it("emits valid JSON for 'cost --json' and 'doctor --tier sandbox --json'", () => {
    const root = findRepoRoot();
    const cost = runCapture(process.execPath, [resolve(root, "scripts/nf.ts"), "cost", "--json"], { cwd: root });
    assert.equal(cost.ok, true, cost.stderr);
    const costJson = JSON.parse(cost.stdout) as { currency: string; idleMonthlyUsd: number };
    assert.equal(costJson.currency, "USD");
    assert.equal(typeof costJson.idleMonthlyUsd, "number");

    const doctor = runCapture(
      process.execPath,
      [resolve(root, "scripts/nf.ts"), "doctor", "--tier", "sandbox", "--json"],
      { cwd: root },
    );
    assert.equal(doctor.ok, true, doctor.stderr);
    const docJson = JSON.parse(doctor.stdout) as { ok: boolean; exitCode: number; tier: string };
    assert.equal(docJson.ok, true);
    assert.equal(docJson.exitCode, 0);
    assert.equal(docJson.tier, "sandbox");
  });
});
