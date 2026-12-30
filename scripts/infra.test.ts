import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { getAddress, zeroAddress } from "viem";
import { parse } from "yaml";
import { checkAwsAuth, checkCloudflareAuth } from "./nf/auth.ts";
import { gatewayConfig, isValidStageName, loadConfig, publicAccess, validateConfig } from "./nf/config.ts";
import { estimateCost } from "./nf/cost.ts";
import { applyLocalD1Migrations } from "./nf/d1.ts";
import { nitroHostPolicy, selectNitroAvailabilityZone } from "./nf/ec2-placement.ts";
import { ENV_SCHEMA, redactValue, renderEnvExample, requiredSstSecretsForTier } from "./nf/env-schema.ts";
import { commandFailureDetail, runCapture, runStreaming } from "./nf/exec.ts";
import { gatewayDomain } from "./nf/gateway-domain.ts";
import { fetchOrLocateProofRelease, fileDigest, proverFiles, writeManifest } from "./nf/proof.ts";
import { parseSstStateOutputs } from "./nf/state.ts";
import { checkDependencies } from "./pins.ts";

async function temporaryDirectory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "nanofetch-infra-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const { config } = loadConfig("nanofetch.config.json");
const { gateway, trust } = config;

test("the gateway and public API publish the same prices on each network", () => {
  assert.deepEqual(validateConfig(config), { valid: true, errors: [], config });
  assert.equal(config.variant.id, "nanofetch");
  const custom = {
    chainId: 123, name: "Test", symbol: "USD", decimals: 6,
    address: "0x1111111111111111111111111111111111111111", eip712Name: "USD", eip712Version: "1",
  };
  for (const [preset, network, asset] of [
    ["base-sepolia-usdc", "eip155:84532", "USDC"],
    ["base-mainnet-usdc", "eip155:8453", "USDC"],
    ["custom", "eip155:123", "USD"],
  ]) {
    const payments = { ...gateway.payments, preset, ...(preset === "custom" && { custom }) };
    const result = validateConfig({ ...config, gateway: { ...gateway, payments } });
    assert.ok(result.valid, result.errors.join(", "));
    const access = publicAccess(result.config);
    const worker = gatewayConfig(result.config);
    assert.deepEqual(worker.access, access);
    assert.partialDeepStrictEqual(worker.payments, { preset, network, asset });
    const { api, x402, mpp } = gateway.access;
    const prices = (method: typeof x402) => ({
      observation: { ...method?.observation, network, asset },
      historyPage: { ...method?.historyPage, network, asset },
    });
    assert.deepEqual(access, { version: 1, methods: { api, x402: prices(x402), mpp: prices(mpp) } });
  }
  const api = { units: 5, windowSeconds: 60 };
  assert.deepEqual(publicAccess({ ...config, gateway: { ...gateway, access: { api } } }), { version: 1, methods: { api } });
});

test("optional EVM addresses accept empty strings and reject invalid recipients", () => {
  function variant(recipient: string, consumerAddress: string) {
    return validateConfig({ ...config, gateway: {
      ...gateway, payments: { ...gateway.payments, recipient }, contracts: { consumerAddress },
    } });
  }
  for (const address of ["", "0x" + "aB".repeat(20)]) {
    const result = variant(address, address);
    assert.ok(result.valid, result.errors.join(", "));
    assert.equal(gatewayConfig(result.config).payments.recipient, address ? getAddress(address) : "");
  }
  assert.equal(variant("", "0xff").valid, false);
  for (const recipient of [zeroAddress, "0xff"]) {
    assert.equal(variant(recipient, "").valid, false);
    assert.throws(() => gatewayConfig(config, { recipient }), /Invalid payment recipient/);
  }
});

const policyHash = "0x" + "ab".repeat(32);
test("deployment pins, CA windows and tracked policies must be valid", () => {
  const collector = { provider: "nitro", image: "0x" + "aa".repeat(32), sessionTtlSeconds: 86400 };
  const deployment = { name: "test", collector, verifier: { manifest: "0x" + "bb".repeat(32) } };
  const raw = {
    ...config, deployment, tracked: [{ policyHash }],
    gateway: { ...gateway, approvedSources: [policyHash], limits: { maxSteps: 8192 } },
  };
  const parsed = validateConfig(raw);
  assert.ok(parsed.valid);
  assert.deepEqual(parsed.config, raw);
  raw.gateway.limits.maxSteps = 1;
  assert.equal(parsed.config.gateway.limits.maxSteps, 8192);
  assert.ok(validateConfig({ ...raw, tracked: [{ policyHash, intervalSeconds: 10 }] }).valid);
  for (const patch of [
    { schemaVersion: 2 }, { version: 1 }, { $schema: undefined },
    { deployment: { ...deployment, verifier: { manifest: "latest" } } },
    { deployment: { ...deployment, collector: { ...collector, sessionTtlSeconds: 86401 } } },
    { deployment: { ...deployment, collector: { ...collector, image: "latest" } } },
    { trust: { ...trust, proofRelease: { ...trust.proofRelease, vkSha256: "short" } } },
    { trust: { ...trust, ca: { ...trust.ca, windows: {} } } },
    { trust: { ...trust, ca: { ...trust.ca, additionalTrustedHashes: ["a".repeat(64)] } } },
    { tracked: [...raw.tracked, { policyHash, intervalSeconds: 15 }] },
    { tracked: [{ policyHash, intervalSeconds: 0 }] }, { tracked: [{ policyHash, intervalSeconds: undefined }] },
    { tracked: [{ policyHash: collector.image }] },
  ]) assert.equal(validateConfig({ ...raw, ...patch }).valid, false, JSON.stringify(patch));
});

test("reject unsafe gateway settings without disclosing values", () => {
  for (const patch of [
    { limits: { maxSteps: 16385 } }, { limits: { maxBodyBytes: 1048577 } }, { limits: { extra: true } },
    { limits: { timeoutMs: 20000, maxRequestDurationMs: 10000 } },
    { deadlineSeconds: 0 }, { maxFutureSkewMs: -1 }, { maxLiveAgeSeconds: 1.2 },
    { previewCacheTtlSeconds: 59 }, { previewCacheTtlSeconds: 86401 },
    { collectorUrl: "ftp://host" }, { collectorUrl: "https://user:private@host" },
    { approvedSources: [policyHash, policyHash] }, { approvedSources: ["https://localhost"] },
    { auth: {} }, { access: {} }, { admin: "private" },
    { payments: { ...gateway.payments, preset: "custom" } },
    { access: { x402: { ...gateway.access.x402, observation: { amount: "bad", expiresInSeconds: 120 } } } },
    { access: { api: { units: 5, windowSeconds: 60, token: "private" } } },
  ]) {
    const result = validateConfig({ ...config, gateway: { ...gateway, ...patch } });
    assert.equal(result.valid, false, JSON.stringify(patch));
    assert.doesNotMatch(result.errors.join(" "), /private/);
  }
  assert.throws(() => gatewayConfig(config, { collectorUrl: "https://user:private@host" }), /Invalid collector URL/);
});

test("dependencies require exact versions or known workspace links", () => {
  const workspace = new Map([["@nanofetch/sdk", undefined]]);
  const check = (deps: Record<string, unknown>) => checkDependencies("fixture", deps, workspace);
  check({ hono: "5.0.4", "@nanofetch/sdk": "workspace:*" });
  for (const hono of ["^5.0.4", 1]) assert.throws(() => check({ hono }), /expected an exact version/);
  assert.throws(() => check({ "@nanofetch/sdk": "workspace:^" }), /invalid workspace version/);
  assert.throws(() => check({ "@nanofetch/web": "workspace:*" }), /unknown workspace package/);
});

const ci = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
const deploy = parse(readFileSync(".github/workflows/deploy.yml", "utf8"));

test("check v1 pushes and PRs, reserve deployment artifacts for main pushes", () => {
  assert.deepEqual(ci.on.push.branches, ["main", "v1"]);
  assert.equal(ci.on.pull_request, null);
  assert.match(ci.jobs.proof.if, /github\.event_name == 'workflow_dispatch'/);
  let uploads = 0;
  for (const step of ci.jobs.verify.steps) {
    if (step.uses?.startsWith("actions/upload-artifact@")) {
      assert.equal(step.if, "github.event_name == 'push' && github.ref == 'refs/heads/main'");
      uploads++;
    }
  }
  assert.equal(uploads, 2);
  assert.deepEqual(deploy.on.workflow_run.branches, ["main"]);
  assert.equal(deploy.jobs.deploy.needs, "revision");
  assert.equal(deploy.jobs.deploy.if, "needs.revision.outputs.deploy == 'true'");
});

test("only main can authorize production, even if v1 points at the same commit", () => {
  const gate = deploy.jobs.revision.steps[0].run;
  function allowed(event: string, ref: string, stage = "production", sha = "current") {
    const result = spawnSync("bash", ["-eo", "pipefail", "-c", `gh() { echo current; }\n(\n${gate}\n) | cat`], {
      encoding: "utf8",
      env: {
        GITHUB_EVENT_NAME: event, GITHUB_REF: ref, REQUESTED_STAGE: stage,
        VERIFIED_BRANCH: ref.replace(/^refs\/heads\//, ""), VERIFIED_SHA: sha, GITHUB_OUTPUT: "/dev/stdout",
      },
    });
    return result.status === 0 && result.stdout.trim() === "deploy=true";
  }
  assert.ok(allowed("workflow_run", "refs/heads/main"));
  assert.ok(!allowed("workflow_run", "refs/heads/main", "production", "old"));
  assert.ok(!allowed("workflow_run", "refs/heads/v1"));
  assert.ok(allowed("workflow_dispatch", "refs/heads/main"));
  assert.ok(allowed("workflow_dispatch", "refs/heads/v1", "staging"));
  assert.ok(!allowed("workflow_dispatch", "refs/heads/v1"));
  assert.ok(!allowed("workflow_dispatch", "refs/tags/main"));
});

test("authenticates a verifier-only installation without the proving key", async (t) => {
  const dir = await temporaryDirectory(t);
  for (const name of proverFiles) await writeFile(join(dir, name), "test file " + name);
  await writeFile(
    join(dir, "ceremony.json"),
    JSON.stringify({
      circuitSha256: await fileDigest(join(dir, "observation.r1cs")),
    }),
  );
  const ceremony = await fileDigest(join(dir, "ceremony.json"));
  await assert.rejects(writeManifest(dir, "0".repeat(64)), /Ceremony/);
  const cfg = structuredClone(config);
  cfg.trust.proofRelease = { ...cfg.trust.proofRelease, ...(await writeManifest(dir, ceremony)) };
  const verify = (verifierOnly = false) =>
    fetchOrLocateProofRelease(cfg, { overrideDir: dir, verifierOnly, localOnly: true });
  assert.equal((await verify()).ok, true);
  await rm(join(dir, "observation.pk"));
  assert.equal((await verify()).ok, false);
  assert.equal((await verify(true)).ok, true);
  await writeFile(join(dir, "compact.key"), "altered");
  assert.match((await verify(true)).errors.join(" "), /Digest mismatch/);
  await writeFile(join(dir, "manifest.json"), "{}");
  assert.match((await verify(true)).errors.join(" "), /manifest digest mismatch/);
  cfg.trust.proofRelease.manifestSha256 = "";
  assert.match((await verify(true)).errors.join(" "), /Publish and pin/);
});

test("Nitro capacity, placement and idle costs follow fleet settings", () => {
  assert.deepEqual(nitroHostPolicy("production", 180), { market: "spot", quotaCode: "L-34B43A08", idleSeconds: 180 });
  assert.deepEqual(nitroHostPolicy("production", 180, "on-demand"), {
    market: "on-demand", quotaCode: "L-1216C47A", idleSeconds: 180,
  });
  assert.equal(nitroHostPolicy("staging", 450).idleSeconds, 450);
  const instanceType = "c6i.2xlarge";
  const zones = ["us-east-1f", "us-east-1b", "us-east-1a"];
  assert.equal(selectNitroAvailabilityZone(instanceType, zones, "us-east-1e"), "us-east-1a");
  assert.equal(selectNitroAvailabilityZone(instanceType, zones, "us-east-1b"), "us-east-1b");
  assert.throws(() => selectNitroAvailabilityZone(instanceType, []), /No available Availability Zone/);
  const options = { instanceType, fleetEnabled: true, activeHoursPerDay: 1, verifierMode: "aws-lambda" } as const;
  const sandbox = estimateCost({ ...options, tier: "sandbox" });
  assert.equal(sandbox.idleMonthlyUsd, 0);
  assert.equal(sandbox.projectedMonthlyUsd, 0);
  assert.ok(estimateCost({ ...options, tier: "hosted" }).idleMonthlyUsd < 10);
  assert.ok(estimateCost({ ...options, tier: "hosted", fleetEnabled: false }).idleMonthlyUsd > 200);
});

test("SST and Pulumi exports expose only nonempty stack strings", () => {
  const outputs = { stage: "production", d1Id: "uuid", fleetControlUrl: "https://fleet.example.com" };
  const latest = { resources: [
    { type: "aws:ec2/instance:Instance", outputs: { id: "i-123" } },
    { type: "pulumi:pulumi:Stack", outputs: { ...outputs, empty: "", count: 42 } },
  ] };
  for (const state of [{ latest }, { checkpoint: { latest } }]) {
    assert.deepEqual(parseSstStateOutputs(JSON.stringify(state)), outputs);
  }
  assert.deepEqual(parseSstStateOutputs("{}"), {});
});

test("production keeps its verified sender and binding when the origin changes", () => {
  const legacy = "nanofetch.0xjimmy.xyz";
  for (const NANOFETCH_DOMAIN of ["", legacy, "nanofetch.dev"]) {
    assert.deepEqual(gatewayDomain("production", config, { NANOFETCH_DOMAIN }), {
      binding: legacy, origin: "https://nanofetch.dev", sender: `login@${legacy}`,
    });
  }
  const updated = gatewayDomain("production", config, { AUTH_EMAIL_FROM: "login@nanofetch.dev" });
  assert.equal(updated.sender, "login@nanofetch.dev");
  assert.equal(updated.binding, legacy);
  assert.deepEqual(gatewayDomain("staging", config, {}), { binding: undefined, origin: "", sender: "" });
  const fork = { ...config, cloudflare: { productionDomain: "oracle.example.com" } };
  assert.deepEqual(gatewayDomain("production", fork, {}), {
    binding: "oracle.example.com", origin: "https://oracle.example.com", sender: "login@oracle.example.com",
  });
  assert.equal(gatewayDomain("staging", fork, { NANOFETCH_DOMAIN: "test.example.com" }).binding, "test.example.com");
});

test("requires enabled outbound sending and never provisions the apex domain", () => {
  const checkSender = (listing: string) => runCapture("bash", ["-c", `
    pnpm() {
      echo "$*" >&2
      echo "$LISTING"
    }
    source scripts/nf/ensure-email-domain.sh
  `], { env: { PATH: process.env.PATH, SENDER_DOMAIN: "nanofetch.dev", LISTING: listing } });
  for (const listing of ["", "│ nanofetch.dev │ no │", "│ mail.nanofetch.dev │ yes │"]) {
    const result = checkSender(listing);
    assert.equal(result.ok, false);
    assert.match(result.stderr, /Cannot verify Cloudflare Email Sending/);
    assert.doesNotMatch(result.stderr, /sending enable/);
  }
  assert.equal(checkSender("│ nanofetch.dev │ yes │").ok, true);
});

test("hosted secrets and the example environment match the schema", () => {
  const hosted = requiredSstSecretsForTier("hosted").map(secret => secret.sstSecretName);
  for (const name of ["ProverToken", "FleetControlToken", "VerifierToken", "MppSecretKey", "AuthSecret", "AuthResendKey"]) {
    assert.ok(hosted.includes(name), name);
  }
  for (const name of ["CLOUDFLARE_API_TOKEN", "ADMIN_EMAILS"]) assert.ok(ENV_SCHEMA.some(entry => entry.name === name));
  assert.equal(readFileSync(".env.selfhost.example", "utf8"), renderEnvExample());
});

test("deploy failures retain diagnostics and redact secrets", async () => {
  assert.equal(redactValue(undefined), "<unset>");
  assert.equal(redactValue("short"), "***");
  const redacted = redactValue("super-secret-token-value-12345");
  assert.doesNotMatch(redacted, /secret-token/);
  assert.match(redacted, /len=30/);
  const result = await runStreaming(process.execPath, ["-e", "console.log('failed token=test-secret'); process.exitCode = 1"],
    { silent: true });
  assert.equal(result.ok, false);
  assert.equal(commandFailureDetail(result, ["test-secret"]), "failed token=<REDACTED>");
  assert.match(commandFailureDetail({ ...result, stdout: "" }, []), /status 1 and no output/);
});

test("provider checks reject missing credentials and explain how to sign in", async t => {
  const home = await temporaryDirectory(t);
  const baseEnv = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, AWS_EC2_METADATA_DISABLED: "true" };
  const aws = checkAwsAuth({ baseEnv });
  const cf = checkCloudflareAuth({ baseEnv });
  assert.equal(aws.ok, false);
  assert.match(aws.remediation?.join(" ") ?? "", /aws sso login|aws configure/);
  assert.equal(cf.ok, false);
  assert.match(cf.remediation?.join(" ") ?? "", /wrangler login/);
});

function cli(...args: string[]) {
  return execFileSync(process.execPath, ["scripts/nf.ts", ...args], { encoding: "utf8" });
}

test("CLI help, stage names, costs and sandbox diagnostics", () => {
  for (const stage of ["production", "dev-alice-1"]) assert.ok(isValidStageName(stage));
  for (const stage of ["BadStage", "1starts-digit", "a".repeat(33)]) assert.ok(!isValidStageName(stage));
  assert.match(cli("--help"), /sandbox --smoke-test/);
  const cost = JSON.parse(cli("cost", "--json"));
  assert.equal(cost.currency, "USD");
  assert.equal(typeof cost.idleMonthlyUsd, "number");
  const doctor = JSON.parse(cli("doctor", "--tier", "sandbox", "--json"));
  assert.partialDeepStrictEqual(doctor, { ok: true, exitCode: 0, tier: "sandbox", checks: [{ id: "config", status: "pass" }] });
});

test("local D1 commands reject remote targets and migrations apply in isolation", async t => {
  assert.match(cli("d1", "--help"), /d1 migrate .*--local/);
  assert.match(cli("keys", "--help"), /keys <create\|list\|revoke> .*--local/);
  for (const command of ["d1 migrate", "keys create", "keys list", "keys revoke"]) {
    const result = runCapture(process.execPath, ["scripts/nf.ts", ...command.split(" "), "--local", "--stage", "test"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Use --local without --stage/);
  }
  // The CLI fixes local state under packages/service. Only the helper accepts a temporary path.
  applyLocalD1Migrations(await temporaryDirectory(t));
});
