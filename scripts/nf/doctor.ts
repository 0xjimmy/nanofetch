import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { requireProviderAuth } from "./auth.ts";
import { instanceVcpus, loadConfig, requireDeployment, validateDeploymentStage, type DeploymentTier, type NanoFetchConfig } from "./config.ts";
import { commandExists, findRepoRoot, flagBool, flagString, parseArgs, printJson, runCapture, withLocalBinPath } from "./exec.ts";
import { nitroHostPolicy, type HostMarket } from "./ec2-placement.ts";
import { fetchOrLocateProofRelease } from "./proof.ts";
import { verifyRelease } from "./release.ts";
import { buildSstEnv } from "./secrets.ts";

function hostMarket(env: Record<string, string | undefined>, configured?: HostMarket): HostMarket | undefined {
  const v = env["NANOFETCH_HOST_MARKET"]?.trim();
  return v === "spot" || v === "on-demand" ? v : configured;
}

export interface DoctorCheck {
  id: string;
  status: "pass" | "warn" | "fixable" | "blocker";
  summary: string;
  remediation?: string[];
}

export interface DoctorReport {
  ok: boolean;
  exitCode: 0 | 1 | 2;
  tier: DeploymentTier;
  stage?: string;
  checks: DoctorCheck[];
}

const INSTANCE_VCPUS: Record<string, number> = {
  "c8a.4xlarge": 16,
  "c8a.2xlarge": 8,
  "c6i.xlarge": 4,
  "c6i.2xlarge": 8,
  "c6i.4xlarge": 16,
  "c6i.8xlarge": 32,
  "m6i.2xlarge": 8,
  "c7i.2xlarge": 8,
};

export async function runDoctor(options: {
  tier?: DeploymentTier;
  stage?: string;
  serviceOnly?: boolean;
  configPath?: string;
  baseEnv?: NodeJS.ProcessEnv;
}): Promise<DoctorReport> {
  const rootDir = findRepoRoot();
  const env = withLocalBinPath(options.baseEnv ?? process.env);
  const checks: DoctorCheck[] = [];

  // Config load & schema check
  let cfg;
  try {
    const loaded = loadConfig(options.configPath);
    cfg = loaded.config;
    if (options.stage) validateDeploymentStage(cfg, options.stage, options.tier ?? cfg.tier);
    if (cfg.deployment) {
      if ((options.tier ?? cfg.tier) !== "hosted" || options.serviceOnly) throw new Error("V1 requires the full hosted stack.");
      return (await deploymentDoctor(cfg, loaded.path, options.stage, "doctor", env)).report;
    }
    checks.push({
      id: "config",
      status: "pass",
      summary: `Valid nanofetch.config.json (variant=${cfg.variant.id}, default tier=${cfg.tier})`,
    });
  } catch (err) {
    checks.push({
      id: "config",
      status: "fixable",
      summary: err instanceof Error ? err.message : String(err),
      remediation: ["Fix nanofetch.config.json against nanofetch.config.schema.json."],
    });
    return { ok: false, exitCode: 1, tier: options.tier ?? "sandbox", stage: options.stage, checks };
  }

  const tier = options.tier ?? cfg.tier;

  // Core tool versions
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  checks.push(
    nodeMajor >= 24
      ? { id: "node", status: "pass", summary: `Node.js v${process.versions.node}` }
      : {
          id: "node",
          status: "blocker",
          summary: `Node.js v${process.versions.node} found; Node >= 24 is required.`,
          remediation: ["Install Node.js 24+."],
        },
  );

  const requiredTools =
    tier === "sandbox"
      ? ["pnpm", "bun"]
      : tier === "prover-only"
        ? ["pnpm", "go", "jq", "openssl", "tar", "aws"]
        : ["pnpm", "go", "jq", "openssl", "tar", "aws", "bun", "wrangler"];

  for (const tool of requiredTools) {
    if (commandExists(tool, env)) {
      checks.push({ id: `tool:${tool}`, status: "pass", summary: `Found '${tool}' on PATH` });
    } else {
      checks.push({
        id: `tool:${tool}`,
        status: "blocker",
        summary: `Required CLI '${tool}' is missing from PATH`,
        remediation: [`Install '${tool}' and ensure it is available on PATH.`],
      });
    }
  }

  if (tier === "sandbox") {
    const exitCode = computeExitCode(checks);
    return { ok: exitCode === 0, exitCode, tier, stage: options.stage, checks };
  }

  // Strict Provider Auth (AWS CLI + Wrangler/Cloudflare)
  const auth = requireProviderAuth(tier, { awsRegion: cfg.aws.region, baseEnv: env });
  if (auth.aws?.ok) {
    checks.push({
      id: "auth:aws",
      status: "pass",
      summary: `AWS authenticated (account=${auth.aws.account}, region=${auth.aws.region})`,
    });
  } else {
    checks.push({
      id: "auth:aws",
      status: "blocker",
      summary: auth.aws?.error ?? "AWS CLI authentication failed",
      remediation: auth.aws?.remediation,
    });
  }

  if (tier === "hosted") {
    if (auth.cloudflare?.ok) {
      checks.push({
        id: "auth:cloudflare",
        status: "pass",
        summary: `Cloudflare authenticated via ${auth.cloudflare.method} (account=${auth.cloudflare.accountId})`,
      });
    } else {
      checks.push({
        id: "auth:cloudflare",
        status: "blocker",
        summary: auth.cloudflare?.error ?? "Cloudflare / Wrangler authentication failed",
        remediation: auth.cloudflare?.remediation,
      });
    }
  }

  // AWS EC2 vCPU quota check
  if (auth.aws?.ok && !options.serviceOnly) {
    const { market, quotaCode } = nitroHostPolicy(options.stage, cfg.aws.fleet.idleSeconds, hostMarket(env, cfg.aws.fleet.market));
    const instanceType = env["NANOFETCH_INSTANCE_TYPE"]?.trim() || cfg.aws.instanceType;
    const neededVcpus = INSTANCE_VCPUS[instanceType] ?? 8;
    const quota = runCapture(
      "aws",
      [
        "service-quotas",
        "get-service-quota",
        "--service-code",
        "ec2",
        "--quota-code",
        quotaCode,
        "--query",
        "Quota.Value",
        "--output",
        "text",
      ],
      { env: auth.env },
    );
    if (quota.ok) {
      const value = Number(quota.stdout.trim());
      if (Number.isFinite(value) && value < neededVcpus) {
        checks.push({
          id: "aws:vcpu-quota",
          status: "blocker",
          summary: `AWS ${market} Standard vCPU quota in ${auth.aws.region} is ${value}, but ${instanceType} needs ${neededVcpus} vCPUs.`,
          remediation: [
            `Request a quota increase for EC2 ${quotaCode} in ${auth.aws.region} (at least ${neededVcpus} vCPUs),`,
            "or try another region with sufficient quota.",
          ],
        });
      } else if (Number.isFinite(value)) {
        checks.push({
          id: "aws:vcpu-quota",
          status: "pass",
          summary: `AWS ${market} Standard vCPU quota is ${value} (>= ${neededVcpus} for ${instanceType})`,
        });
      }
    } else {
      checks.push({
        id: "aws:vcpu-quota",
        status: "warn",
        summary: `Could not query AWS Service Quotas (${quota.stderr.trim() || "permission limited"}); continuing.`,
      });
    }
  }

  // Proof release availability
  const proof = await fetchOrLocateProofRelease(cfg, { silent: true });
  checks.push(
    proof.ok
      ? { id: "proof-release", status: "pass", summary: `Verified proof release (${proof.source}): ${proof.dir}` }
      : {
          id: "proof-release",
          status: options.serviceOnly ? "warn" : "fixable",
          summary: proof.errors[0] ?? "Proof release not ready",
          remediation: [
            "Run 'pnpm nf proof fetch' (if trust.proofRelease.url is configured),",
          ],
        },
  );

  // Hosted service build
  if (tier === "hosted") {
    const missing = ["packages/service/dist/public/index.html", "packages/service/dist/server/index.js"]
      .filter(file => !existsSync(resolve(rootDir, file)));
    checks.push(
      missing.length === 0
        ? { id: "web-dist", status: "pass", summary: "Found the public assets and server module." }
        : {
            id: "web-dist",
            status: "fixable",
            summary: `Missing service files: ${missing.join(", ")}`,
            remediation: ["Run pnpm --dir packages/service run build."],
          },
    );
  }

  // Optional SST secrets status if stage provided & auth succeeded
  if (options.stage && auth.ok) {
    const secretsList = runCapture("sst", ["secret", "list", "--stage", options.stage], { env: auth.env });
    if (secretsList.ok) {
      checks.push({
        id: "sst:secrets",
        status: "pass",
        summary: `SST secret backend reachable for stage '${options.stage}'`,
      });
    } else {
      checks.push({
        id: "sst:secrets",
        status: "warn",
        summary: `Stage '${options.stage}' has no SST secrets yet (run 'pnpm nf secrets ensure --stage ${options.stage}' or 'pnpm nf deploy').`,
      });
    }
  }

  const exitCode = computeExitCode(checks);
  return { ok: exitCode === 0, exitCode, tier, stage: options.stage, checks };
}

// Keep provider credentials separate from the printable doctor report.
export async function deploymentDoctor(
  cfg: NanoFetchConfig, configPath: string, stage: string | undefined,
  operation: "doctor" | "deploy" | "destroy", baseEnv = withLocalBinPath(),
) {
  const checks: DoctorCheck[] = [];
  function result(env?: NodeJS.ProcessEnv, release?: { releaseTag: string; caHash: string }) {
    const exitCode = computeExitCode(checks);
    const report: DoctorReport = { ok: exitCode === 0, exitCode, tier: "hosted", stage, checks };
    return { report, env: report.ok ? env : undefined, release };
  }
  const { prover } = requireDeployment(cfg);
  if (baseEnv.NANOFETCH_ALLOWED_CIDR || baseEnv.NANOFETCH_DOMAIN || baseEnv.NANOFETCH_HOST_MARKET ||
      baseEnv.NANOFETCH_SERVICE_ONLY === "1" || baseEnv.NANOFETCH_COLLECTOR_URL) {
    checks.push({ id: "config", status: "fixable", summary: "Remove ingress, domain, market, service and collector overrides for V1." });
    return result();
  }
  checks.push({ id: "config", status: "pass", summary: "Validated the V1 deployment." });
  const tools = operation === "destroy" ? ["aws", "wrangler", "sst"] : ["aws", "wrangler", "sst", "pnpm", "bun"];
  for (const tool of tools) {
    if (!commandExists(tool, baseEnv)) checks.push({ id: "tool:" + tool, status: "blocker", summary: "Install " + tool + "." });
  }
  if (Number(process.versions.node.split(".")[0]) < 24) {
    checks.push({ id: "node", status: "blocker", summary: "Install Node.js 24 or later." });
  }
  const auth = requireProviderAuth("hosted", { awsRegion: cfg.aws.region, baseEnv });
  for (const provider of ["aws", "cloudflare"] as const) {
    checks.push(auth[provider]?.ok
      ? { id: "auth:" + provider, status: "pass", summary: "Authenticated with " + provider + "." }
      : { id: "auth:" + provider, status: "blocker", summary: "Authenticate with " + provider + " before continuing." });
  }
  if (!auth.ok || computeExitCode(checks) === 2) return result();
  const env = buildSstEnv(cfg, "hosted", auth.env, { NANOFETCH_CONFIG: configPath });
  if (operation === "destroy") return result(env);

  let release;
  try {
    const { releaseTag, caHash } = await verifyRelease(cfg);
    release = { releaseTag, caHash };
    checks.push({ id: "v1-release", status: "pass", summary: "Verified the signed V1 release and local artifacts." });
  } catch {
    checks.push({ id: "v1-release", status: "fixable", summary: "V1 release verification failed. Check the local artifacts and pins." });
    return result();
  }

  function checkQuota(market: HostMarket, needed: number, gpu = false) {
    if (!needed) return;
    const quotaCode = gpu ? (market === "spot" ? "L-3819A6DF" : "L-DB2E81BA")
      : nitroHostPolicy(stage, cfg.aws.fleet.idleSeconds, market).quotaCode;
    const quota = runCapture("aws", ["service-quotas", "get-service-quota", "--service-code", "ec2",
      "--quota-code", quotaCode, "--query", "Quota.Value", "--output", "text"], { env });
    const value = Number(quota.stdout.trim());
    const readable = quota.ok && !!quota.stdout.trim() && Number.isFinite(value);
    checks.push({
      id: "aws:vcpu-quota:" + market + (gpu ? ":gpu" : ""),
      status: !readable ? "warn" : value < needed ? "blocker" : "pass",
      summary: `V1 needs ${needed} ${market}${gpu ? " G/VT" : ""} vCPUs. Quota is ${readable ? value : "unknown"}.`,
    });
  }
  for (const market of ["spot", "on-demand"] as const) {
    const collector = (cfg.aws.fleet.market ?? "spot") === market ? instanceVcpus(cfg.aws.instanceType) : 0;
    const runner = prover.market === market || (market === "on-demand" && prover.onDemandFallback)
      ? instanceVcpus(prover.instanceType) : 0;
    const gpu = prover.runner === "gnark-icicle";
    checkQuota(market, collector + (gpu ? 0 : runner));
    if (gpu) checkQuota(market, runner, true);
  }
  if (operation === "doctor" && !serviceBuilt()) {
    checks.push({ id: "web-dist", status: "fixable", summary: "Run pnpm build before the trial." });
  }
  return result(env, release);
}

export function serviceBuilt() {
  return ["public/index.html", "server/index.js"].every(file => existsSync(resolve(findRepoRoot(), "packages/service/dist", file)));
}

function computeExitCode(checks: readonly DoctorCheck[]): 0 | 1 | 2 {
  if (checks.some((c) => c.status === "blocker")) return 2;
  if (checks.some((c) => c.status === "fixable")) return 1;
  return 0;
}

export async function handleDoctorCommand(argv: readonly string[]): Promise<number> {
  const { flags } = parseArgs(argv);
  if (flagBool(flags, "help")) {
    console.log(`Usage: pnpm nf doctor [options]

Checks tools, configuration, AWS CLI & Wrangler/Cloudflare auth, EC2 vCPU quota, and proof release readiness.
Exit codes: 0 = ready, 1 = fixable local/config issue, 2 = auth/quota/tool blocker.

Options:
  --tier <sandbox|prover-only|hosted>  Target tier (defaults to nanofetch.config.json)
  --stage <stage>                      Optional SST stage to check secrets against
  --service-only                       Check Cloudflare service deploy prerequisites without requiring EC2 quota or local proof release
  --config <path>                      Alternate nanofetch.config.json path
  --json                               Emit machine-readable JSON output`);
    return 0;
  }

  const tierArg = flagString(flags, "tier") as DeploymentTier | undefined;
  const report = await runDoctor({
    tier: tierArg,
    stage: flagString(flags, "stage"),
    serviceOnly: flagBool(flags, "service-only"),
    configPath: flagString(flags, "config"),
  });

  if (flagBool(flags, "json")) {
    printJson(report);
    return report.exitCode;
  }

  const badge: Record<DoctorCheck["status"], string> = {
    pass: "[PASS]",
    warn: "[WARN]",
    fixable: "[FIX ]",
    blocker: "[FAIL]",
  };
  console.log(`NanoFetch Doctor (tier=${report.tier}${report.stage ? `, stage=${report.stage}` : ""})`);
  for (const c of report.checks) {
    console.log(`  ${badge[c.status]} ${c.id}: ${c.summary}`);
    if (c.remediation?.length) {
      for (const line of c.remediation) {
        console.log(`         ${line}`);
      }
    }
  }
  console.log(
    report.exitCode === 0
      ? "\nReady."
      : report.exitCode === 1
        ? "\nFixable issues detected (exit 1)."
        : "\nBlocking prerequisites detected (exit 2).",
  );
  return report.exitCode;
}
