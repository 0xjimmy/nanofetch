import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import schema from "../nanofetch.config.schema.json" with { type: "json" };
import { gatewayConfig, loadConfig, requireDeployment, validateConfig, validateDeploymentStage, type NanoFetchConfig } from "./nf/config.ts";
import { fleetCost } from "./nf/cost.ts";
import { withLocalBinPath } from "./nf/exec.ts";
import { collectorHealthy, stageHosts } from "./nf/ops.ts";

const beta = loadConfig("nanofetch.config.json").config;
const pin = (byte: string) => `0x${byte.repeat(32)}` as const;
const deployment = {
  name: "nitro-review",
  collector: { provider: "nitro", architecture: "arm64", image: pin("aa"), parent: pin("bb"), sessionTtlSeconds: 86400 },
  verifier: { manifest: pin("cc"), releaseAuthority: pin("dd"), directory: ".tmp/test-missing-release" },
  prover: { runner: "gnark-cpu", instanceType: "c8a.8xlarge", market: "spot" },
} satisfies NonNullable<NanoFetchConfig["deployment"]>;
const cfg = { ...beta, deployment, aws: { ...beta.aws, instanceType: "c6g.large", enclaveCpus: 1 } };
const stage = "v1-review";
const instance = "i-0123456789abcdef0";
const identity = { replicaId: instance, releaseTag: pin("ab"), caHash: pin("ac") };
const endpoint = "https://abc123.execute-api.us-east-1.amazonaws.com/api";

test("V1 requires complete release inputs and applies defaults without changing beta", () => {
  const legacy = { ...beta, deployment: {
    name: "legacy", collector: { provider: "nitro", image: pin("aa"), sessionTtlSeconds: 86400 },
    verifier: { manifest: pin("cc") },
  } } satisfies NanoFetchConfig;
  assert.equal(validateConfig(legacy).valid, true);
  assert.throws(() => requireDeployment(legacy));
  assert.throws(() => requireDeployment(beta));
  assert.deepEqual(requireDeployment(cfg), {
    ...deployment, prover: { ...deployment.prover, onDemandFallback: true }, autoRegister: [], renewBeforeSeconds: 900,
  });
  assert.equal(requireDeployment({ ...cfg, deployment: {
    ...deployment, prover: { ...deployment.prover, onDemandFallback: false },
  } }).prover.onDemandFallback, false);
  assert.deepEqual(gatewayConfig(beta).limits, beta.gateway.limits);
  assert.deepEqual(gatewayConfig(cfg).limits, { timeoutMs: 24000, maxRequestDurationMs: 24000 });
  const limits = { timeoutMs: 1500, maxRequestDurationMs: 25000, maxSteps: 100 };
  assert.deepEqual(gatewayConfig({ ...cfg, gateway: { ...cfg.gateway, limits } }).limits,
    { ...limits, maxRequestDurationMs: 24000 });
});

test("prover runners require matching instance types", () => {
  const validate = new Ajv2020().compile(schema.properties.deployment.properties.prover);
  function check(runner: string, instanceType: string, expected: boolean) {
    const prover = { ...deployment.prover, runner, instanceType };
    assert.equal(validate(prover), expected);
    assert.equal(validateConfig({ ...cfg, deployment: { ...deployment, prover } }).valid, expected);
  }
  check("gnark-cpu", "c8a.8xlarge", true);
  check("gnark-icicle", "g6.xlarge", true);
  check("gnark-icicle", "g5.48xlarge", true);
  check("gnark-cpu", "g6.xlarge", false);
  check("gnark-icicle", "c8a.8xlarge", false);
  check("gnark-icicle", "g6.32xlarge", false);
  check("gpu", "g6.xlarge", false);
});

test("collector reservations leave a full core for the parent", () => {
  function placement(architecture: "x86_64" | "arm64", instanceType: string, enclaveCpus: number, enclaveMemoryMib = 512) {
    return () => requireDeployment({ ...cfg, aws: { ...cfg.aws, instanceType, enclaveCpus, enclaveMemoryMib },
      deployment: { ...deployment, collector: { ...deployment.collector, architecture } } });
  }
  assert.doesNotThrow(placement("arm64", "c6g.large", 1));
  assert.doesNotThrow(placement("x86_64", "c6i.xlarge", 2));
  assert.doesNotThrow(placement("x86_64", "c8a.large", 1));
  assert.throws(placement("arm64", "c6g.large", 2));
  assert.throws(placement("x86_64", "c6g.large", 1));
  assert.throws(placement("x86_64", "c6i.xlarge", 1));
  assert.throws(placement("x86_64", "c6i.xlarge", 4));
  assert.throws(placement("arm64", "c6g.large", 1, 4096));
  assert.throws(placement("arm64", "c6g.large", 1, 513));
  assert.equal(validateConfig({ ...beta, aws: cfg.aws }).valid, false);
});

test("V1 rejects invalid pins, timing, overrides, unsupported runners and mixed stages", () => {
  for (const patch of [
    { collector: { ...deployment.collector, parent: pin("00") } },
    { verifier: { ...deployment.verifier, directory: "https://example.org" } },
    { verifier: { ...deployment.verifier, releaseAuthority: pin("FF") } },
    { prover: { ...deployment.prover, runner: "gpu" } },
    { prover: { ...deployment.prover, instanceType: "c6g.large" } },
    { prover: { ...deployment.prover, onDemandFallback: "false" } },
    { renewBeforeSeconds: 60 }, { renewBeforeSeconds: 86400 },
  ]) assert.equal(validateConfig({ ...cfg, deployment: { ...deployment, ...patch } }).valid, false);
  assert.throws(() => requireDeployment({ ...cfg, tier: "sandbox" }));
  assert.throws(() => requireDeployment({ ...cfg, aws: { ...cfg.aws, parentPort: 80 } }));
  assert.throws(() => requireDeployment({ ...cfg, gateway: { ...cfg.gateway, collectorUrl: "https://example.org" } }));
  for (const name of ["production", "main", "v1", "v1-", "test", "v1-*"]) {
    assert.throws(() => validateDeploymentStage(cfg, name, "hosted"));
  }
  validateDeploymentStage(cfg, stage, "hosted");
  assert.throws(() => validateDeploymentStage(cfg, stage, "prover-only"));
  assert.throws(() => validateDeploymentStage(beta, stage, "hosted"));
  validateDeploymentStage(beta, "staging", "hosted");
});

test("registry targets require a private publisher and exact distinct addresses", () => {
  const evm = "evm:8453:0x" + "ab".repeat(20);
  const solana = "solana:mainnet-beta:TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
  function accepts(autoRegister: string[], publisher?: string) {
    return validateConfig({ ...cfg, deployment: { ...deployment, autoRegister, publisher } }).valid;
  }
  assert.ok(accepts([evm, solana], "publisher"));
  assert.ok(!accepts([evm]));
  assert.ok(!accepts([], "publisher"));
  assert.ok(!accepts([evm], "https://example.org"));
  for (const targets of [[evm, evm], [evm.replace("8453", "0")], [evm.toUpperCase()],
    [solana + "0"], [solana + "a"], Array.from({ length: 9 }, (_, i) => evm.replace("8453", String(i + 1)))]) {
    assert.ok(!accepts(targets, "publisher"));
  }
});

test("health checks send the token only to API Gateway and check the collector identity", async t => {
  const request = t.mock.method(globalThis, "fetch", async (_url: URL, _init: RequestInit) =>
    Response.json({ ok: true, ready: true, protocolVersion: 2, ...identity }));
  for (const url of ["http://example.org/api", endpoint + "?target=test", endpoint.replace("us-east-1", "us-east-2")]) {
    await assert.rejects(collectorHealthy(url, "us-east-1", "test-only", identity));
  }
  assert.equal(request.mock.callCount(), 0);
  assert.ok(await collectorHealthy(endpoint, "us-east-1", "test-only", identity));
  const [url, init] = request.mock.calls[0]!.arguments;
  assert.ok(url instanceof URL && init);
  assert.equal(url.href, endpoint + "/health");
  assert.equal(init.redirect, "error");
  assert.equal(new Headers(init.headers).get("Authorization"), "Bearer test-only");
  assert.equal(await collectorHealthy(endpoint, "us-east-1", "test-only", { ...identity, releaseTag: pin("22") }), false);
  request.mock.mockImplementation(async () => new Response(null, { status: 401 }));
  assert.equal(await collectorHealthy(endpoint, "us-east-1", "test-only", identity), false);
});

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "nf-ops-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const trace = join(dir, "trace");
  const file = join(dir, "config.json");
  writeFileSync(file, JSON.stringify(cfg));
  writeFileSync(trace, "");
  const env = {
    PATH: [dir, withLocalBinPath({ PATH: "" }).PATH, "/usr/bin"].join(":"),
    TRACE: trace, NANOFETCH_CONFIG: file, CLOUDFLARE_API_TOKEN: "test-only",
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  };
  for (const tool of ["aws", "sst", "wrangler", "pnpm", "bun"]) {
    writeFileSync(join(dir, tool), `#!/bin/sh
echo "${tool} $*" >> "$TRACE"
case "${tool} $*" in
  "aws sts "*) if [ "$FAIL" = aws ]; then echo test-only >&2; exit 1; fi; echo '{"Account":"123456789012"}';;
  "wrangler whoami") [ "$FAIL" != wrangler ] || exit 1; echo ok;;
  "aws configure "*) echo '{}';;
  "aws service-quotas "*) if [ "$FAIL" = quota ]; then echo 1; else echo 64; fi;;
  "sst secret list "*) echo ProverToken=efefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef;;
  "sst secret set "*) cat >/dev/null;;
  "sst deploy "*) if [ "$FAIL" = deploy ]; then echo test-only >&2; exit 1; fi;;
  "sst state export "*) echo '{"latest":{"resources":[{"type":"pulumi:pulumi:Stack","outputs":{"stage":"${stage}","variantId":"nanofetch","artifactBucket":"test-bucket","manifestDigest":"${deployment.verifier.manifest}","workerUrl":"https://test.workers.dev","d1Id":"db","collectorUrl":"${endpoint}","instanceId":"${instance}"}}]}}';;
  "aws s3api head-bucket "*) echo 404 >&2; exit 1;;
  *"Name=tag:Role,Values=temporary-prover"*) echo "$HOSTS";;
  *"Name=tag:Role,Values=collector"*"tags:Tags"*) echo "\${COLLECTORS:-$HOSTS}";;
  *"BlockDeviceMappings"*) echo '[]';;
  *"length("*) echo 0;;
  "sst remove "*) echo test-only;;
esac
`, { mode: 0o700 });
  }
  function cli(args: string[], extra: NodeJS.ProcessEnv = {}) {
    writeFileSync(trace, "");
    const preload = extra.TEST_RELEASE ? ["--import", "data:text/javascript," + encodeURIComponent(deployFixture)] : [];
    const proc = spawnSync(process.execPath, [...preload, "scripts/nf.ts", ...args, "--stage", stage, "--json"], {
      encoding: "utf8", env: { ...env, ...extra }, timeout: 15000,
    });
    assert.doesNotMatch(proc.stdout + proc.stderr, /test-only|(?:ef){32}/);
    assert.ifError(proc.error);
    return { code: proc.status, calls: readFileSync(trace, "utf8"), output: proc.stdout };
  }
  return { env, cli, trace };
}

function hosts(role: string, owner = stage) {
  const tags = Object.entries({ Project: "nanofetch", Stage: owner, Role: role }).map(([Key, Value]) => ({ Key, Value }));
  return JSON.stringify([{ id: instance, state: "running", tags }]);
}

test("deploy and destroy stop on provider failure before mutations", t => {
  const { cli } = fixture(t);
  for (const args of [["deploy"], ["deploy", "--stop-after-verify", "--service-only"], ["destroy"]]) {
    const result = cli(args);
    assert.equal(result.code, 1);
    assert.equal(result.calls, "");
  }
  for (const args of [["deploy", "--stop-after-verify"], ["destroy", "--yes"]]) {
    const result = cli(args, { FAIL: args[0] === "deploy" ? "aws" : "wrangler" });
    assert.equal(result.code, 2);
    assert.match(result.calls, /aws sts get-caller-identity/);
    assert.match(result.calls, /wrangler whoami/);
    assert.doesNotMatch(result.calls, /sst |aws ec2 |pnpm /);
  }
});

test("doctor rejects ingress and missing local V1 releases", t => {
  const { cli } = fixture(t);
  const ingress = cli(["doctor"], { NANOFETCH_ALLOWED_CIDR: "203.0.113.10/32" });
  assert.equal(ingress.code, 1);
  assert.equal(ingress.calls, "");
  const override = cli(["doctor"], { NANOFETCH_HOST_MARKET: "on-demand" });
  assert.equal(override.code, 1);
  assert.equal(override.calls, "");
  const result = cli(["doctor"]);
  assert.equal(result.code, 1);
  assert.match(result.output, /v1-release/);
  assert.doesNotMatch(result.output, /proof-release/);
});

test("cleanup checks all tags, stops collectors and terminates only stage provers before removal", t => {
  const { cli, env, trace } = fixture(t);
  stageHosts(cfg, stage, { ...env, HOSTS: hosts("collector") }).stopCollectors();
  assert.match(readFileSync(trace, "utf8"), /stop-instances.*\naws ec2 wait instance-stopped/);
  for (const HOSTS of [hosts("collector"), hosts("temporary-prover", "production"), "invalid"]) {
    const result = cli(["destroy", "--yes"], { HOSTS });
    assert.equal(result.code, 1);
    assert.doesNotMatch(result.calls, /terminate-instances|sst remove/);
  }
  const result = cli(["destroy", "--yes"], { HOSTS: hosts("temporary-prover"), COLLECTORS: "[]" });
  assert.equal(result.code, 0, result.calls);
  assert.match(result.calls, /Name=tag:Project,Values=nanofetch Name=tag:Stage,Values=v1-review Name=tag:Role,Values=temporary-prover/);
  assert.match(result.calls, /terminate-instances.*\naws ec2 wait instance-terminated.*\n[\s\S]*sst remove --stage v1-review[\s\S]*head-bucket/);
});

// Only the child CLI process sees the synthetic release, build files and collector.
const deployFixture = `
  import { registerHooks, syncBuiltinESMExports } from "node:module";
  import fs from "node:fs";
  const exists = fs.existsSync;
  fs.existsSync = file => String(file).includes("/packages/service/dist/") || exists(file);
  syncBuiltinESMExports();
  registerHooks({ load(url, context, next) {
    if (!url.endsWith("/scripts/nf/release.ts")) return next(url, context);
    return { format: "module", shortCircuit: true,
      source: 'export async function verifyRelease() { return ${JSON.stringify(identity)}; }' };
  }});
  globalThis.fetch = async (url, init) => {
    if (url.href !== "${endpoint}/health" || init.headers.Authorization !== "Bearer ${"ef".repeat(32)}") {
      return new Response(null, { status: 401 });
    }
    return Response.json({ ...${JSON.stringify(identity)}, ok: true, ready: true, protocolVersion: 2 });
  };
`;

test("doctor checks G/VT Spot and fallback quotas separately from the collector", t => {
  const { cli, env } = fixture(t);
  const prover = { ...deployment.prover, runner: "gnark-icicle", instanceType: "g6.2xlarge" };
  writeFileSync(env.NANOFETCH_CONFIG, JSON.stringify({ ...cfg, deployment: { ...deployment, prover } }));
  const { code, calls, output } = cli(["doctor"], { TEST_RELEASE: "1", FAIL: "quota" });
  assert.equal(code, 2);
  assert.deepEqual(calls.match(/L-[A-F0-9]{8}/g), ["L-34B43A08", "L-3819A6DF", "L-DB2E81BA"]);
  assert.match(output, /needs 2 spot vCPUs/);
  assert.match(output, /needs 8 spot G\/VT vCPUs/);
  assert.match(output, /needs 8 on-demand G\/VT vCPUs/);
});

test("V1 builds, migrates and checks health, and also stops the collector after a failed SST deploy", t => {
  const { cli } = fixture(t);
  const args = ["deploy", "--stop-after-verify"];
  const env = { TEST_RELEASE: "1", HOSTS: "[]", COLLECTORS: hosts("collector") };
  const quota = cli(args, { ...env, FAIL: "quota" });
  assert.equal(quota.code, 2);
  assert.match(quota.output, /34 spot vCPUs/);
  assert.match(quota.output, /32 on-demand vCPUs/);
  assert.doesNotMatch(quota.calls, /sst deploy|sst secret set|aws ec2|wrangler d1|pnpm /);
  const dry = cli([...args, "--dry-run"], env);
  assert.equal(dry.code, 0, dry.output);
  assert.doesNotMatch(dry.calls, /sst deploy|sst secret set|aws ec2|wrangler d1|pnpm /);
  const failed = cli(args, { ...env, FAIL: "deploy" });
  assert.equal(failed.code, 1);
  assert.match(failed.output, /sst-deploy/);
  assert.match(failed.calls, /sst deploy .*\naws ec2 describe-instances .*\naws ec2 stop-instances .*\naws ec2 wait instance-stopped/);
  assert.doesNotMatch(failed.calls, /wrangler d1/);
  const deployed = cli(args, env);
  assert.equal(deployed.code, 0, deployed.output);
  assert.match(deployed.calls, /pnpm --dir packages\/service run build[\s\S]*sst secret list[\s\S]*sst deploy[\s\S]*wrangler d1 migrations apply/);
  assert.match(deployed.calls, /aws ec2 wait instance-running.*\naws ec2 stop-instances.*\naws ec2 wait instance-stopped/);
});

test("V1 fleet commands require explicit start and stop and separate both roles", t => {
  const { cli } = fixture(t);
  const env = { TEST_RELEASE: "1", HOSTS: "[]", COLLECTORS: hosts("collector") };
  for (const action of ["start", "stop"]) {
    const refused = cli(["fleet", action], env);
    assert.equal(refused.code, 1);
    assert.equal(refused.calls, "");
  }
  const read = cli(["fleet", "status"], env);
  assert.equal(read.code, 0, read.output);
  assert.deepEqual(JSON.parse(read.output).provers, []);
  assert.doesNotMatch(read.calls, /start-instances|stop-instances|terminate-instances|secret list/);
  const start = cli(["fleet", "start", "--yes"], { ...env, COLLECTORS: hosts("collector").replace("running", "stopped") });
  assert.equal(start.code, 0, start.output);
  assert.match(start.calls, /start-instances.*\naws ec2 wait instance-running/);
  assert.doesNotMatch(start.calls, /stop-instances|terminate-instances/);
  const stop = cli(["fleet", "stop", "--yes"], env);
  assert.equal(stop.code, 0);
  assert.match(stop.calls, /stop-instances.*\naws ec2 wait instance-stopped/);
});

test("compute estimates use separate measured primary and fallback durations", () => {
  const rates = new Map([["collector-usd-hour", "1"], ["prover-usd-hour", "2"], ["prover-seconds", "180"],
    ["fallback-usd-hour", "3"], ["fallback-seconds", "120"]]);
  const estimate = fleetCost(cfg, rates);
  assert.equal(estimate.registrations, 31);
  assert.equal(estimate.computeUsd, 723.1);
  assert.equal(estimate.computeWithFallbackEveryCycleUsd, 726.2);
  rates.delete("fallback-seconds");
  assert.throws(() => fleetCost(cfg, rates));
});
