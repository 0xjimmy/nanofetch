import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { canonicalJson } from "@nanofetch/sdk";
import { Ajv2020 } from "ajv/dist/2020.js";
import manifestFixture from "../packages/circuits/release/testdata/manifest.json" with { type: "json" };
import schema from "../nanofetch.config.schema.json" with { type: "json" };
import { gatewayConfig, loadConfig, requireDeployment, validateConfig, validateDeploymentStage, type NanoFetchConfig } from "./nf/config.ts";
import { fleetCost } from "./nf/cost.ts";
import { withLocalBinPath } from "./nf/exec.ts";
import { stageHosts, verifiedCollectorBoot } from "./nf/ops.ts";
import { verifyRelease } from "./nf/release.ts";

const loaded = loadConfig("nanofetch.config.json").config;
const { deployment: _configuredDeployment, ...worker } = loaded;
const pin = (byte: string) => `0x${byte.repeat(32)}` as const;
const deployment = {
  name: "nitro-review",
  collector: { provider: "nitro", architecture: "arm64", image: pin("aa"), parent: pin("bb"), sessionTtlSeconds: 86400 },
  verifier: { manifest: pin("cc"), releaseAuthority: pin("dd"), directory: ".tmp/test-missing-release" },
  prover: { runner: "gnark-cpu", instanceType: "c8a.8xlarge", market: "spot" },
} satisfies NonNullable<NanoFetchConfig["deployment"]>;
const cfg = { ...worker, deployment };
const stage = "release-review";
const instance = "i-0123456789abcdef0";
const identity = { replicaId: instance, releaseTag: pin("ab"), caHash: pin("ac") };
const endpoint = `https://abc123.execute-api.${cfg.aws.region}.amazonaws.com/api`;

test("the Worker needs no deployment and Nitro requires all pins and a prover", () => {
  assert.equal(worker.aws.region, "us-east-2");
  assert.throws(() => requireDeployment(worker));
  const raw = new Ajv2020({ formats: { uri: true } }).compile(schema);
  assert.ok(raw(worker));
  assert.ok(raw(cfg));
  for (const path of ["collector.architecture", "collector.parent", "verifier.directory", "verifier.releaseAuthority", "prover"]) {
    const incomplete = structuredClone(cfg);
    const [key, field] = path.split(".");
    const target = field ? Reflect.get(incomplete.deployment, key) : incomplete.deployment;
    Reflect.deleteProperty(target, field ?? key);
    assert.equal(raw(incomplete), false, path);
    assert.equal(validateConfig(incomplete).valid, false, path);
  }
  const { market, ...aws } = cfg.aws;
  const result = validateConfig({ ...worker, aws });
  assert.ok(result.valid);
  assert.equal(result.config.aws.market, "spot");
  assert.deepEqual(requireDeployment(cfg), {
    ...deployment, prover: { ...deployment.prover, onDemandFallback: true }, autoRegister: [], renewBeforeSeconds: 900,
  });
  assert.equal(requireDeployment({ ...cfg, deployment: {
    ...deployment, prover: { ...deployment.prover, onDemandFallback: false },
  } }).prover.onDemandFallback, false);
  assert.deepEqual(gatewayConfig(worker).limits, worker.gateway.limits);
  assert.deepEqual(gatewayConfig(cfg).limits, { timeoutMs: 24000, maxRequestDurationMs: 24000 });
  const limits = { timeoutMs: 1500, maxRequestDurationMs: 25000, maxSteps: 100 };
  assert.deepEqual(gatewayConfig({ ...cfg, gateway: { ...cfg.gateway, limits } }).limits,
    { ...limits, maxRequestDurationMs: 24000 });
});

function releaseSigner(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "nf-pins-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const releaseAuthority = `0x${publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex")}` as const;
  function signed(body: object) {
    const bytes = Buffer.from(canonicalJson({ ...body, releaseAuthority }));
    writeFileSync(join(directory, "manifest.json"), bytes);
    writeFileSync(join(directory, "manifest.sig"), sign(null, bytes, privateKey));
    const manifest = `0x${createHash("sha256").update(bytes).digest("hex")}` as const;
    return { directory, manifest, releaseAuthority };
  }
  return { directory, signed };
}

test("a valid signature cannot authorize debug PCRs or a retired CA", async t => {
  const { signed } = releaseSigner(t);
  const ca = structuredClone(cfg.trust.ca);
  ca.windows[ca.sha256].retireAtMs = 1;
  for (const debug of ["pcr0", "pcr1", "pcr2", ""]) {
    const pcrs = { ...manifestFixture.collector.pcrs, ...(debug && { [debug]: "0x" + "00".repeat(48) }) };
    const verifier = signed({ ...manifestFixture, collector: {
      ...manifestFixture.collector, pcrs, imageSha256: deployment.collector.image, caBundleSha256: "0x" + ca.sha256,
    } });
    await assert.rejects(verifyRelease({ ...cfg, trust: { ca }, deployment: { ...deployment, verifier } }),
      debug ? /debug-mode/ : /Collector pins/);
  }
});

test("ICICLE requires signed digests for the backend and raw key and checks both files", async t => {
  const { directory, signed } = releaseSigner(t);
  const prover = { ...deployment.prover, runner: "gnark-icicle", instanceType: "g6.2xlarge" } as const;
  const sha256 = manifestFixture.collector.caBundleSha256.slice(2);
  const ca = { ...cfg.trust.ca, sha256, windows: { [sha256]: { activeFromMs: 1, retireAtMs: 0, distrustFromMs: 0 } } };
  const activation = { activeFromMs: 1, retireAtMs: Number.MAX_SAFE_INTEGER };
  const gpu = ["icicle-backend.tar.gz", "registration.pk.raw"];
  const artifacts: Record<string, string> = {};
  function save(name: string) {
    const bytes = ["Verifier.sol", "compact.key", "registration.vk"].includes(name)
      ? readFileSync(join("packages/circuits/testdata/vectors", name)) : Buffer.from(name);
    writeFileSync(join(directory, name), bytes);
    return `0x${createHash("sha256").update(bytes).digest("hex")}` as const;
  }
  for (const name of [...Object.keys(manifestFixture.proof.artifacts), "nitro-prover", ...gpu]) artifacts[name] = save(name);
  const collector = { ...deployment.collector, image: save("collector.eif"), parent: save("nanofetch-parent") };
  function verify(pins: Record<string, string>) {
    const verifier = signed({ ...manifestFixture, activation, collector: { ...manifestFixture.collector, imageSha256: collector.image },
      proof: { ...manifestFixture.proof, artifacts: pins } });
    return verifyRelease({ ...cfg, trust: { ca }, deployment: { ...deployment, collector, prover, verifier } });
  }
  const release = await verify(artifacts);
  for (const name of gpu) {
    assert.equal(release.files.get(name)?.sha256, artifacts[name].slice(2));
    const { [name]: omitted, ...rest } = artifacts;
    await assert.rejects(verify(rest), { message: "Missing ICICLE artifact: " + name });
    await assert.rejects(verify({ ...rest, [name]: pin("ff") }), { message: "Release digest mismatch: " + name });
  }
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
});

test("deployment configuration rejects invalid pins, timing, overrides and unsupported runners", () => {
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
  assert.throws(() => requireDeployment({ ...cfg, gateway: { ...cfg.gateway, collectorUrl: "https://example.org" } }));
  for (const name of ["production", "main", stage, "test", "a".repeat(32)]) {
    validateDeploymentStage(cfg, name);
    validateDeploymentStage(worker, name);
  }
  for (const name of ["", "Test", "1stage", "a".repeat(33), "test-*"]) {
    assert.throws(() => validateDeploymentStage(cfg, name));
  }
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
    Response.json({ ok: true, ready: true, protocolVersion: 2, bootGeneration: 42, ...identity }));
  for (const url of ["http://example.org/api", endpoint + "?target=test", endpoint.replace(cfg.aws.region, "us-west-2")]) {
    await assert.rejects(verifiedCollectorBoot(url, cfg.aws.region, "test-only", identity));
  }
  assert.equal(request.mock.callCount(), 0);
  assert.equal(await verifiedCollectorBoot(endpoint, cfg.aws.region, "test-only", identity), 42);
  const [url, init] = request.mock.calls[0]!.arguments;
  assert.ok(url instanceof URL && init);
  assert.equal(url.href, endpoint + "/health");
  assert.equal(init.redirect, "error");
  assert.equal(new Headers(init.headers).get("Authorization"), "Bearer test-only");
  assert.equal(await verifiedCollectorBoot(endpoint, cfg.aws.region, "test-only", { ...identity, releaseTag: pin("22") }), undefined);
  for (const bootGeneration of [undefined, 0, -1, 1.5, "42", 2 ** 54]) {
    request.mock.mockImplementation(async () => Response.json({ ok: true, ready: true, protocolVersion: 2, bootGeneration, ...identity }));
    assert.equal(await verifiedCollectorBoot(endpoint, cfg.aws.region, "test-only", identity), undefined);
  }
  request.mock.mockImplementation(async () => new Response(null, { status: 401 }));
  assert.equal(await verifiedCollectorBoot(endpoint, cfg.aws.region, "test-only", identity), undefined);
});

function fixture(t: TestContext, target = stage) {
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
  "aws ec2 start-instances "*)
    if [ "$FAIL" = spot-once ] && [ ! -f "$TRACE.retry" ]; then
      touch "$TRACE.retry"; echo '(IncorrectSpotRequestState)' >&2; exit 1
    fi
    if [ "$FAIL" = spot-always ]; then echo '(Client.IncorrectSpotRequestState)' >&2; exit 1; fi
    if [ "$FAIL" = denied ]; then echo '(UnauthorizedOperation)' >&2; exit 1; fi;;
  "aws service-quotas "*) if [ "$FAIL" = quota ]; then echo 1; else echo 64; fi;;
  "sst secret list "*) echo ProverToken=efefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef;;
  "sst secret set "*) cat >/dev/null;;
  "sst deploy "*) if [ "$FAIL" = deploy ]; then echo test-only >&2; exit 1; fi;;
  "wrangler d1 migrations apply "*) if [ "$FAIL" = migrate ]; then exit 1; fi;;
  "sst state export "*) if [ "$WORKER" = 1 ]; then
    echo '{"latest":{"resources":[{"type":"pulumi:pulumi:Stack","outputs":{"stage":"${target}","variantId":"nanofetch","workerUrl":"https://test.workers.dev","d1Id":"db"}}]}}'
    exit 0
  fi
  if ! grep -q '^sst deploy ' "$TRACE" && [ -n "$PREVIOUS_OUTPUTS" ]; then echo "$PREVIOUS_OUTPUTS"; exit 0; fi
  echo '{"latest":{"resources":[{"type":"pulumi:pulumi:Stack","outputs":{"stage":"${target}","variantId":"nanofetch","artifactBucket":"test-bucket","manifestDigest":"${deployment.verifier.manifest}","workerUrl":"https://test.workers.dev","d1Id":"db","collectorUrl":"${endpoint}","instanceId":"${instance}"}}]}}';;
  "aws s3api head-bucket "*) echo 404 >&2; exit 1;;
  *"Name=tag:Role,Values=temporary-prover"*) echo "$HOSTS";;
  *"Name=tag:Role,Values=collector"*"tags:Tags"*)
    if grep -q '^sst deploy ' "$TRACE" && [ -n "$AFTER_COLLECTORS" ]; then echo "$AFTER_COLLECTORS"
    else echo "\${COLLECTORS:-$HOSTS}"; fi;;
  *"BlockDeviceMappings"*) echo '[]';;
  *"length("*) echo 0;;
  "sst remove "*) echo test-only;;
esac
`, { mode: 0o700 });
  }
  function cli(args: string[], extra: NodeJS.ProcessEnv = {}) {
    writeFileSync(trace, "");
    const preload = extra.TEST_RELEASE ? ["--import", "data:text/javascript," + encodeURIComponent(deployFixture)] : [];
    const proc = spawnSync(process.execPath, [...preload, "scripts/nf.ts", ...args, "--stage", target, "--json"], {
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
  for (const args of [["deploy", "--no-stop-after-verify"], ["destroy"]]) {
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

test("secret rotation writes only the selected value through stdin", t => {
  const { cli } = fixture(t);
  const result = cli(["secrets", "rotate", "MppSecretKey"], { MPP_SECRET_KEY: "test-only" });
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(result.calls.match(/sst secret set .*/g), ["sst secret set MppSecretKey --stage " + stage]);
  assert.doesNotMatch(result.calls, /test-only/);
  const invalid = cli(["secrets", "rotate", "FleetControlToken"], { FLEET_CONTROL_TOKEN: "test-only" });
  assert.equal(invalid.code, 1);
  assert.doesNotMatch(invalid.calls, /sst secret set/);
});

test("doctor rejects ingress and missing local release files", t => {
  const { cli } = fixture(t);
  const ingress = cli(["doctor"], { NANOFETCH_ALLOWED_CIDR: "203.0.113.10/32" });
  assert.equal(ingress.code, 1);
  assert.equal(ingress.calls, "");
  const override = cli(["doctor"], { NANOFETCH_HOST_MARKET: "on-demand" });
  assert.equal(override.code, 1);
  assert.equal(override.calls, "");
  const result = cli(["doctor"]);
  assert.equal(result.code, 1);
  assert.match(result.output, /"id":\s*"release"/);
});

test("collector startup retries only a pending Spot state and stops after two minutes of delays", async t => {
  const { env, trace } = fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  function start(FAIL: string) {
    writeFileSync(trace, "");
    const COLLECTORS = hosts("collector").replace("running", "stopped");
    return stageHosts(cfg, stage, { ...env, COLLECTORS, FAIL }).startCollector(instance);
  }
  const attempts = () => readFileSync(trace, "utf8").match(/aws ec2 start-instances/g)?.length;
  const pending = start("spot-once");
  assert.equal(attempts(), 1);
  t.mock.timers.tick(10_000);
  await pending;
  assert.equal(attempts(), 2);
  assert.match(readFileSync(trace, "utf8"), /wait instance-running/);

  await assert.rejects(start("denied"), /could not start/);
  assert.equal(attempts(), 1);
  const exhausted = assert.rejects(start("spot-always"), /12 retries/);
  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(10_000);
    await new Promise(resolve => setImmediate(resolve));
  }
  await exhausted;
  assert.equal(attempts(), 13);
  assert.doesNotMatch(readFileSync(trace, "utf8"), /wait instance-running/);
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
  assert.match(result.calls, /Name=tag:Project,Values=nanofetch Name=tag:Stage,Values=release-review Name=tag:Role,Values=temporary-prover/);
  assert.match(result.calls, /terminate-instances.*\naws ec2 wait instance-terminated.*\n[\s\S]*sst remove --stage release-review[\s\S]*head-bucket/);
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
  let boot = 42;
  globalThis.fetch = async (url, init) => {
    if (String(url) === "https://test.workers.dev/api/health") {
      if (process.env.READY === "1") return Response.json({ ok: true, ready: true, collector: "ready", feeds: 1 });
      return Response.json({ ok: true, ready: false, collector: "unconfigured", feeds: 0 });
    }
    if (url.href !== "${endpoint}/health" || init.headers.Authorization !== "Bearer ${"ef".repeat(32)}") {
      return new Response(null, { status: 401 });
    }
    if (process.env.FAIL === "identity") return new Response(null, { status: 401 });
    if (process.env.REBOOT === "1") ++boot;
    return Response.json({ ...${JSON.stringify(identity)}, ok: true, ready: true, protocolVersion: 2, bootGeneration: boot });
  };
`;

test("Worker deployment checks credentials, migrates D1 and skips all EC2 operations", t => {
  const { cli, env } = fixture(t);
  writeFileSync(env.NANOFETCH_CONFIG, JSON.stringify(worker));
  for (const args of [["deploy"], ["destroy", "--yes"]]) {
    const result = cli(args, { TEST_RELEASE: "1", WORKER: "1" });
    assert.equal(result.code, 0, result.output);
    assert.match(result.calls, /aws sts get-caller-identity[\s\S]*wrangler whoami/);
    assert.match(result.calls, args[0] === "deploy" ? /sst deploy[\s\S]*wrangler d1 migrations apply/ : /sst remove/);
    assert.doesNotMatch(result.calls, /aws ec2|service-quotas|FleetControlToken|VerifierToken/);
  }
});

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

test("deploy builds, migrates, checks health and stops the collector if SST fails", t => {
  const { cli } = fixture(t);
  const args = ["deploy", "--stop-after-verify"];
  const env = { TEST_RELEASE: "1", HOSTS: "[]", COLLECTORS: hosts("collector") };
  const quota = cli(args, { ...env, FAIL: "quota" });
  assert.equal(quota.code, 2);
  assert.deepEqual(quota.calls.match(/L-[A-F0-9]{8}/g), ["L-34B43A08", "L-1216C47A"]);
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
  const deployed = cli(["deploy"], env);
  assert.equal(deployed.code, 0, deployed.output);
  assert.match(deployed.calls, /pnpm --dir packages\/service run build[\s\S]*sst secret list[\s\S]*sst deploy[\s\S]*wrangler d1 migrations apply/);
  assert.match(deployed.calls, /aws ec2 wait instance-running.*\naws ec2 stop-instances.*\naws ec2 wait instance-stopped/);
});

const preserveArgs = ["deploy", "--stop-after-verify", "--preserve-running-collector"];
const production = { TEST_RELEASE: "1", READY: "1", HOSTS: "[]", COLLECTORS: hosts("collector", "production") };

test("production preserves a verified boot and its renewal, including when a rollout fails", t => {
  const { cli } = fixture(t, "production");
  const env = { ...production, HOSTS: hosts("temporary-prover", "production").replace(instance, "i-aaaaaaaaaaaaaaaaa") };
  const result = cli(preserveArgs, env);
  assert.equal(result.code, 0, result.output);
  assert.equal(JSON.parse(result.output).ec2StoppedAfterVerify, false);
  assert.equal(JSON.parse(result.output).collectorPreserved, true);
  assert.match(result.calls, /sst state export[\s\S]*sst deploy[\s\S]*sst state export[\s\S]*wrangler d1 migrations apply/);
  assert.doesNotMatch(result.calls, /start-instances|stop-instances|terminate-instances/);
  for (const FAIL of ["deploy", "migrate", "identity"]) {
    const failed = cli(preserveArgs, { ...env, FAIL });
    assert.equal(failed.code, 1, failed.output);
    assert.doesNotMatch(failed.calls, /start-instances|stop-instances|terminate-instances/);
    if (FAIL === "identity") assert.doesNotMatch(failed.calls, /sst deploy/);
  }
  const replacement = "i-bbbbbbbbbbbbbbbbb";
  const partial = cli(preserveArgs, { ...env, FAIL: "deploy",
    AFTER_COLLECTORS: env.COLLECTORS.replace(instance, replacement) });
  assert.equal(partial.code, 1);
  assert.ok(partial.calls.includes("stop-instances --instance-ids " + replacement));
  assert.ok(!partial.calls.includes("stop-instances --instance-ids " + instance));
});

test("preservation excludes changed releases, new hosts, restarted boots and unavailable sessions", t => {
  const { cli } = fixture(t, "production");
  const oldRelease = JSON.stringify({ latest: { resources: [{ type: "pulumi:pulumi:Stack", outputs: {
    stage: "production", variantId: "nanofetch", instanceId: instance, collectorUrl: endpoint, manifestDigest: pin("33"),
  } }] } });
  for (const extra of [
    { PREVIOUS_OUTPUTS: oldRelease }, { COLLECTORS: "[]", AFTER_COLLECTORS: production.COLLECTORS },
    { REBOOT: "1" }, { READY: "0" }, { AFTER_COLLECTORS: production.COLLECTORS.replace("running", "stopped") },
  ]) {
    const deployed = cli(preserveArgs, { ...production, ...extra });
    assert.equal(deployed.code, 0, deployed.output);
    assert.equal(JSON.parse(deployed.output).ec2StoppedAfterVerify, true);
    assert.equal(JSON.parse(deployed.output).collectorPreserved, false);
    assert.match(deployed.calls, /stop-instances.*\naws ec2 wait instance-stopped/);
  }
  const mismatch = cli(preserveArgs, { ...production, PREVIOUS_OUTPUTS: oldRelease.replace(instance, "i-bbbbbbbbbbbbbbbbb") });
  assert.equal(mismatch.code, 1);
  assert.doesNotMatch(mismatch.calls, /sst deploy|stop-instances|terminate-instances/);
  const defaults = cli(["deploy", "--stop-after-verify"], production);
  assert.equal(defaults.code, 0);
  assert.match(defaults.calls, /stop-instances/);
  const nonProduction = fixture(t).cli(preserveArgs, production);
  assert.equal(nonProduction.code, 1);
  assert.equal(nonProduction.calls, "");
});

test("fleet commands separate collectors from provers and require confirmation to start or stop", t => {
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
