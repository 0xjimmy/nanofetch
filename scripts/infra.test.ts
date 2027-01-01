import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { getAddress, zeroAddress } from "viem";
import { parse } from "yaml";
import { checkAwsAuth, checkCloudflareAuth } from "./nf/auth.ts";
import { gatewayConfig, isValidStageName, loadConfig, publicAccess, validateConfig } from "./nf/config.ts";
import { applyLocalD1Migrations } from "./nf/d1.ts";
import { redactValue, renderEnvExample, stageSecrets } from "./nf/env-schema.ts";
import { commandFailureDetail, runCapture, runStreaming } from "./nf/exec.ts";
import { gatewayDomain } from "./nf/gateway-domain.ts";
import { buildSstEnv } from "./nf/secrets.ts";
import { parseSstStateOutputs } from "./nf/state.ts";
import { checkDependencies } from "./pins.ts";

async function temporaryDirectory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "nanofetch-infra-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const { config } = loadConfig("nanofetch.config.json");
const { gateway, trust } = config;

test("Stellar x402 rails use distinct networks, contract assets and positive atomic amounts", () => {
  const rail = {
    network: "stellar:testnet", asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    recipient: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    facilitatorUrl: "https://www.x402.org/facilitator", areFeesSponsored: true,
  };
  const validate = (extraRails: unknown) => validateConfig({
    ...config, gateway: { ...gateway, payments: { ...gateway.payments, preset: "base-mainnet-usdc", extraRails } },
  });
  const rails = [rail, { ...rail, network: "stellar:pubnet", amount: "100000", bearerTokenEnv: "X402_TOKEN" }];
  const result = validate(rails);
  assert.ok(result.valid, result.errors.join(", "));
  assert.deepEqual(gatewayConfig(result.config).payments.extraRails, rails);
  assert.ok(validate([]).valid);
  assert.equal(validate([rail, rail]).valid, false);
  for (const patch of [
    { network: "stellar:mainnet" }, { recipient: "bad" }, { asset: rail.recipient }, { amount: "0" },
    { amount: "0.01" }, { areFeesSponsored: 1 }, { facilitatorUrl: "http://example.com" },
    { facilitatorUrl: "https://example.com?key=bad" }, { bearerTokenEnv: "MPP_SECRET_KEY" }, { token: "bad" },
  ]) assert.equal(validate([{ ...rail, ...patch }]).valid, false, JSON.stringify(patch));
});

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
    const { extraRails: _extra, ...basePayments } = gateway.payments;
    const payments = { ...basePayments, preset, ...(preset === "custom" ? { custom } : { extraRails: _extra }) };
    const result = validateConfig({ ...config, gateway: { ...gateway, payments } });
    assert.ok(result.valid, result.errors.join(", "));
    const access = publicAccess(result.config);
    const worker = gatewayConfig(result.config);
    assert.deepEqual(worker.access, access);
    assert.partialDeepStrictEqual(worker.payments, { preset, network, asset });
    const { api, x402, mpp } = gateway.access;
    const recipient = payments.recipient ? { recipient: getAddress(payments.recipient) } : {};
    const prices = (method: typeof x402) => ({
      observation: { ...method?.observation, network, asset, ...recipient },
      historyPage: { ...method?.historyPage, network, asset, ...recipient },
    });
    assert.deepEqual(access, { version: 1, methods: { api, x402: prices(x402), mpp: prices(mpp) } });
  }
  const api = { units: 5, windowSeconds: 60 };
  assert.deepEqual(publicAccess({ ...config, gateway: { ...gateway, access: { api } } }), { version: 1, methods: { api } });
});

test("optional EVM addresses accept empty strings and reject invalid recipients", () => {
  function variant(recipient: string) {
    return validateConfig({ ...config, gateway: {
      ...gateway, payments: { ...gateway.payments, recipient },
    } });
  }
  for (const address of ["", "0x" + "aB".repeat(20)]) {
    const result = variant(address);
    assert.ok(result.valid, result.errors.join(", "));
    assert.equal(gatewayConfig(result.config).payments.recipient, address ? getAddress(address) : "");
  }
  for (const recipient of [zeroAddress, "0xff"]) {
    assert.equal(variant(recipient).valid, false);
    assert.throws(() => gatewayConfig(config, { recipient }), /Invalid payment recipient/);
  }
});

const policyHash = "0x" + "ab".repeat(32);
test("CA windows and tracked policies must be valid", () => {
  const raw = {
    ...config, tracked: [{ policyHash }],
    gateway: { ...gateway, approvedSources: [policyHash], limits: { maxSteps: 8192 } },
  };
  const parsed = validateConfig(raw);
  assert.ok(parsed.valid);
  assert.deepEqual(parsed.config, raw);
  raw.gateway.limits.maxSteps = 1;
  assert.equal(parsed.config.gateway.limits.maxSteps, 8192);
  assert.ok(validateConfig({ ...raw, tracked: [{ policyHash, intervalSeconds: 10 }] }).valid);
  for (const patch of [
    { schemaVersion: 2 }, { version: 1 }, { tracked: [{ policyHash, intervalSeconds: 0 }] },
    { trust: { ...trust, ca: { ...trust.ca, windows: {} } } },
    { trust: { ...trust, ca: { ...trust.ca, additionalTrustedHashes: ["a".repeat(64)] } } },
    { tracked: [...raw.tracked, { policyHash, intervalSeconds: 15 }] },
    { tracked: [{ policyHash: "0x" + "cd".repeat(32) }] },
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

test("CI builds the service and uploads both artifacts only on pushes to main", () => {
  assert.equal(ci.name, "CI");
  assert.deepEqual(ci.on, { pull_request: null, push: { branches: ["main"] }, workflow_dispatch: null });
  assert.deepEqual(Object.keys(ci.jobs), ["build"]);
  const steps = ci.jobs.build.steps;
  assert.deepEqual(steps.map((step: { uses?: string; run?: string }) => step.uses?.split("@")[0] ?? step.run), [
    "actions/checkout", "actions/setup-node", "pnpm/action-setup", "oven-sh/setup-bun",
    "pnpm install --frozen-lockfile", "pnpm build",
    "actions/upload-artifact", "actions/upload-artifact",
  ]);
  for (const [step, name, directory] of [[steps[6], "web", "public"], [steps[7], "server", "server"]]) {
    assert.equal(step.if, "github.event_name == 'push' && github.ref == 'refs/heads/main'");
    assert.deepEqual(step.with, {
      name: name + "-${{ github.sha }}",
      path: `packages/service/dist/${directory}`,
      "if-no-files-found": "error",
      "retention-days": 3,
    });
  }
  assert.deepEqual(deploy.on.workflow_run.workflows, [ci.name]);
  assert.deepEqual(deploy.on.workflow_run.branches, ["main"]);
  const commands = deploy.jobs.deploy.steps.map((step: { run?: string }) => step.run).join("\n");
  assert.match(commands, /nf doctor --tier hosted .*--json[\s\S]*nf deploy .*--stop-after-verify/);
  assert.equal(deploy.jobs.deploy.needs, "revision");
  assert.equal(deploy.jobs.deploy.if, "needs.revision.outputs.deploy == 'true'");
});

test("local checks test both Nitro targets, parent isolation, and all contracts", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  assert.deepEqual(scripts["check:local"].split(" && "), [
    "pnpm check", "pnpm sst:install", "pnpm check:infra", "node scripts/smoke.ts", "pnpm check:nitro", "pnpm check:contracts",
  ]);
  assert.equal(scripts["check:nitro"], "bash scripts/check-nitro.sh");
  const nitro = readFileSync("scripts/check-nitro.sh", "utf8");
  assert.match(nitro, /cargo test --locked --no-default-features --features parent/);
  assert.match(nitro, /cargo test --locked --no-default-features --features enclave/);
  assert.match(nitro, /cargo tree --locked --no-default-features --features parent -e normal/);
  assert.match(nitro, /blst \|ml-dsa \|rustls \|aws-nitro-enclaves-nsm-api /);
  assert.equal(scripts["check:contracts"], "bash scripts/check-contracts.sh");
  const contracts = readFileSync("scripts/check-contracts.sh", "utf8");
  assert.match(contracts, /npm --prefix packages\/contracts\/evm test/);
  assert.match(contracts, /packages\/contracts\/svm\/Cargo\.toml --locked/);
  assert.match(contracts, /packages\/contracts\/stellar\/Cargo\.toml --locked/);
  assert.match(contracts, /packages\/contracts\/stellar\/demo && bun install --frozen-lockfile && bun run tsc && bun test/);
});

test("deploy fetches the release before doctor and deployment", () => {
  const steps = deploy.jobs.deploy.steps;
  const commands = steps.map((step: { run?: string }) => step.run ?? "");
  const fetch = commands.indexOf("node scripts/nf/fetch-release.ts");
  assert.ok(fetch >= 0);
  assert.deepEqual(steps[fetch].env, {
    RELEASE_BUNDLE_URI: "${{ secrets.RELEASE_BUNDLE_URI || vars.RELEASE_BUNDLE_URI }}",
    RELEASE_BUNDLE_SHA256: "${{ vars.RELEASE_BUNDLE_SHA256 || secrets.RELEASE_BUNDLE_SHA256 }}",
  });
  assert.match(commands[fetch + 1], /^pnpm nf doctor /);
  assert.ok(commands.findIndex((run: string) => run.startsWith("pnpm nf deploy ")) > fetch + 1);
});

for (const name of ["deploy", "destroy"]) {
  test(`${name} uses the configured region and rejects a conflicting variable before AWS access`, async t => {
    const yaml = readFileSync(`.github/workflows/${name}.yml`, "utf8");
    assert.doesNotMatch(yaml, /us-east-1/);
    const { steps } = parse(yaml).jobs[name];
    const checkout = steps.findIndex((step: { uses?: string }) => step.uses?.startsWith("actions/checkout@"));
    assert.ok(checkout >= 0);
    const resolve = steps[checkout + 1];
    assert.equal(resolve.env.EXPECTED_AWS_REGION, "${{ vars.AWS_REGION }}");
    const credentials = steps.filter((step: { uses?: string }) => step.uses === "aws-actions/configure-aws-credentials@v4");
    assert.equal(credentials.length, 2);
    for (const step of credentials) {
      assert.ok(steps.indexOf(step) > checkout + 1);
      assert.equal(step.with["aws-region"], "${{ env.AWS_REGION }}");
    }

    const cwd = await temporaryDirectory(t);
    await symlink(join(process.cwd(), "scripts"), join(cwd, "scripts"));
    await writeFile(join(cwd, "nanofetch.config.json"), JSON.stringify({ aws: { region: "us-east-2" } }));
    const envFile = join(cwd, "env");
    function run(expected: string) {
      return spawnSync("bash", ["-ec", resolve.run], {
        cwd, encoding: "utf8", env: { PATH: process.env.PATH, EXPECTED_AWS_REGION: expected, GITHUB_ENV: envFile },
      });
    }
    for (const expected of ["", "us-east-2"]) {
      await writeFile(envFile, "");
      const result = run(expected);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(envFile, "utf8"), "AWS_REGION=us-east-2\nAWS_DEFAULT_REGION=us-east-2\n");
    }
    await writeFile(envFile, "");
    const conflict = run("us-east-1");
    assert.notEqual(conflict.status, 0);
    assert.equal(readFileSync(envFile, "utf8"), "");
    assert.match(conflict.stderr, /conflicts/);
  });
}

test("the AWS identity check and SST ignore ambient regions", async t => {
  const dir = await temporaryDirectory(t);
  const region = "us-east-2";
  const ambient = { PATH: dir + ":" + process.env.PATH, AWS_REGION: "us-east-1", AWS_DEFAULT_REGION: "eu-west-1" };
  await writeFile(join(dir, "aws"), `#!/bin/sh
test "$AWS_REGION/$AWS_DEFAULT_REGION" = "us-east-2/us-east-2" || exit 1
echo '{"Account":"123456789012"}'
`, { mode: 0o755 });
  const expected = { AWS_REGION: region, AWS_DEFAULT_REGION: region };
  assert.partialDeepStrictEqual(checkAwsAuth({ region, baseEnv: ambient }), { ok: true, region, env: expected });
  const variant = { ...config, aws: { ...config.aws, region } };
  assert.partialDeepStrictEqual(buildSstEnv(variant, ambient), expected);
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

test("SST and Pulumi exports expose only nonempty stack strings", () => {
  const outputs = { stage: "production", d1Id: "uuid", workerUrl: "https://worker.example.com" };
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
  const expected = config.deployment
    ? ["MppSecretKey", "AuthSecret", "AuthResendKey", "ProverToken", "FleetControlToken", "VerifierToken"]
    : ["MppSecretKey", "AuthSecret", "AuthResendKey"];
  assert.deepEqual(stageSecrets(config).map(secret => secret.sstSecretName), expected);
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

test("CLI help, stage names and sandbox diagnostics", async t => {
  for (const stage of ["production", "dev-alice-1"]) assert.ok(isValidStageName(stage));
  for (const stage of ["BadStage", "1starts-digit", "a".repeat(33)]) assert.ok(!isValidStageName(stage));
  assert.match(cli("--help"), /sandbox --smoke-test/);
  const dir = await temporaryDirectory(t);
  const { deployment: _deployment, ...sandboxCfg } = config;
  const sandboxPath = join(dir, "sandbox.json");
  await writeFile(sandboxPath, JSON.stringify(sandboxCfg));
  const doctor = JSON.parse(cli("doctor", "--tier", "sandbox", "--config", sandboxPath, "--json"));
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
