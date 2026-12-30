import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { requireProviderAuth } from "./auth.ts";
import { instanceVcpus, loadConfig, requireDeployment, validateDeploymentStage, type DeploymentTier, type NanoFetchConfig } from "./config.ts";
import { commandExists, findRepoRoot, printJson, runCapture, withLocalBinPath } from "./exec.ts";
import { verifyRelease } from "./release.ts";
import { buildSstEnv } from "./secrets.ts";

export interface DoctorCheck {
  id: string;
  status: "pass" | "fixable" | "blocker";
  summary: string;
}

export interface DoctorReport {
  ok: boolean;
  exitCode: 0 | 1 | 2;
  tier: DeploymentTier;
  stage?: string;
  checks: DoctorCheck[];
}

export async function deploymentDoctor(
  cfg: NanoFetchConfig, configPath: string, stage: string | undefined,
  operation: "doctor" | "deploy" | "destroy", baseEnv = withLocalBinPath(),
) {
  const tier = operation === "doctor" ? cfg.tier : "hosted";
  const checks: DoctorCheck[] = [];
  function result(env?: NodeJS.ProcessEnv, release?: { releaseTag: string; caHash: string }) {
    const exitCode = computeExitCode(checks);
    const report: DoctorReport = { ok: exitCode === 0, exitCode, tier, stage, checks };
    return { report, env: report.ok ? env : undefined, release };
  }
  try {
    validateDeploymentStage(cfg, stage ?? "default", tier, baseEnv);
  } catch (error) {
    checks.push({ id: "config", status: "fixable", summary: error instanceof Error ? error.message : "Invalid deployment." });
    return result();
  }
  checks.push({ id: "config", status: "pass", summary: "Validated the configuration." });
  const tools = tier === "sandbox" ? [] : ["aws", "wrangler", "sst"];
  if (operation !== "destroy") tools.push("pnpm", "bun");
  for (const tool of tools) {
    if (!commandExists(tool, baseEnv)) checks.push({ id: "tool:" + tool, status: "blocker", summary: "Install " + tool + "." });
  }
  if (Number(process.versions.node.split(".")[0]) < 24) {
    checks.push({ id: "node", status: "blocker", summary: "Install Node.js 24 or later." });
  }
  if (tier === "sandbox") return result();
  const auth = requireProviderAuth({ awsRegion: cfg.aws.region, baseEnv });
  for (const provider of ["aws", "cloudflare"] as const) {
    checks.push(auth[provider].ok
      ? { id: "auth:" + provider, status: "pass", summary: "Authenticated with " + provider + "." }
      : { id: "auth:" + provider, status: "blocker", summary: "Authenticate with " + provider + " before continuing." });
  }
  if (!auth.ok || computeExitCode(checks) === 2) return result();
  const env = buildSstEnv(cfg, auth.env, { NANOFETCH_CONFIG: configPath });
  if (operation === "destroy") return result(env);

  if (operation === "doctor" && !serviceBuilt()) {
    checks.push({ id: "web-dist", status: "fixable", summary: "Run pnpm build before deployment." });
  }
  if (!cfg.deployment) return result(env);
  const { prover } = requireDeployment(cfg);
  let release;
  try {
    const { releaseTag, caHash } = await verifyRelease(cfg);
    release = { releaseTag, caHash };
    checks.push({ id: "v1-release", status: "pass", summary: "Verified the signed V1 release and local artifacts." });
  } catch {
    checks.push({ id: "v1-release", status: "fixable", summary: "V1 release verification failed. Check the local artifacts and pins." });
    return result();
  }

  function checkQuota(market: NanoFetchConfig["aws"]["market"], needed: number, gpu = false) {
    if (!needed) return;
    const quotaCode = gpu ? (market === "spot" ? "L-3819A6DF" : "L-DB2E81BA")
      : (market === "spot" ? "L-34B43A08" : "L-1216C47A");
    const quota = runCapture("aws", ["service-quotas", "get-service-quota", "--service-code", "ec2",
      "--quota-code", quotaCode, "--query", "Quota.Value", "--output", "text"], { env });
    const value = Number(quota.stdout.trim());
    const readable = quota.ok && !!quota.stdout.trim() && Number.isFinite(value);
    checks.push({
      id: "aws:vcpu-quota:" + market + (gpu ? ":gpu" : ""),
      status: !readable || value < needed ? "blocker" : "pass",
      summary: `V1 needs ${needed} ${market}${gpu ? " G/VT" : ""} vCPUs. Quota is ${readable ? value : "unknown"}.`,
    });
  }
  for (const market of ["spot", "on-demand"] as const) {
    const collector = cfg.aws.market === market ? instanceVcpus(cfg.aws.instanceType) : 0;
    const runner = prover.market === market || (market === "on-demand" && prover.onDemandFallback)
      ? instanceVcpus(prover.instanceType) : 0;
    const gpu = prover.runner === "gnark-icicle";
    checkQuota(market, collector + (gpu ? 0 : runner));
    if (gpu) checkQuota(market, runner, true);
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

export function printReport(report: DoctorReport, json?: boolean) {
  if (json) printJson(report);
  else for (const check of report.checks) console.log(`[${check.status}] ${check.summary}`);
  return report.exitCode;
}

export async function handleDoctorCommand(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: {
    tier: { type: "string" }, stage: { type: "string" }, config: { type: "string" },
    json: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log("pnpm nf doctor [--tier sandbox|hosted] [--stage <stage>] [--config <path>] [--json]");
    return 0;
  }
  const { config, path } = loadConfig(values.config);
  if (values.tier !== undefined) {
    if (values.tier !== "sandbox" && values.tier !== "hosted") throw new Error("Invalid tier.");
    config.tier = values.tier;
  }
  const { report } = await deploymentDoctor(config, path, values.stage, "doctor");
  return printReport(report, values.json);
}
