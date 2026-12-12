import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { requireProviderAuth } from "./auth.ts";
import { loadConfig, type DeploymentTier } from "./config.ts";
import { commandExists, findRepoRoot, flagBool, flagString, parseArgs, printJson, runCapture, withLocalBinPath } from "./exec.ts";
import { nitroHostPolicy, type HostMarket } from "./ec2-placement.ts";

function hostMarket(env: Record<string, string | undefined>, configured?: HostMarket): HostMarket | undefined {
  const v = env["NANOFETCH_HOST_MARKET"]?.trim();
  return v === "spot" || v === "on-demand" ? v : configured;
}
import { fetchOrLocateProofRelease } from "./proof.ts";
import { runVariantSync } from "./variant-sync.ts";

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

  // 1. Config load & schema check
  let cfg;
  try {
    cfg = loadConfig(options.configPath).config;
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

  // 2. Core tool versions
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
      ? ["pnpm", "go"]
      : tier === "prover-only"
        ? ["pnpm", "go", "jq", "openssl", "tar", "aws"]
        : ["pnpm", "go", "jq", "openssl", "tar", "aws", "wrangler"];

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

  // 3. Variant / catalog / trust pin sync check
  const syncRes = await runVariantSync({ configPath: options.configPath, checkOnly: true });
  checks.push(
    syncRes.ok
      ? {
          id: "variant-sync",
          status: "pass",
          summary: `Feeds (${syncRes.feedCount}), catalog, variant config, and browser VK pins are in sync`,
        }
      : {
          id: "variant-sync",
          status: "fixable",
          summary: syncRes.errors.join("; "),
          remediation: ["Run: pnpm nf variant sync"],
        },
  );

  if (tier === "sandbox") {
    const exitCode = computeExitCode(checks);
    return { ok: exitCode === 0, exitCode, tier, stage: options.stage, checks };
  }

  // 4. Strict Provider Auth (AWS CLI + Wrangler/Cloudflare)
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

  // 5. AWS EC2 vCPU quota check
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

  // 6. Proof release availability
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

  // 7. Hosted Web dist check + Admin emails advisory
  if (tier === "hosted") {
    const webIndex = resolve(rootDir, "packages/service/web/dist/index.html");
    checks.push(
      existsSync(webIndex)
        ? { id: "web-dist", status: "pass", summary: "packages/service/web/dist/index.html is built" }
        : {
            id: "web-dist",
            status: "fixable",
            summary: "Web UI is not built yet (packages/service/web/dist/index.html missing)",
            remediation: ["Run: pnpm --dir packages/service build:web (automatically run by 'pnpm nf deploy')"],
          },
    );

    const adminEmails = (env["ADMIN_EMAILS"]?.trim() || cfg.gateway.admin.emails.join(",")).trim();
    if (!adminEmails) {
      checks.push({
        id: "admin-emails",
        status: "warn",
        summary: "ADMIN_EMAILS is empty — /admin Email/Passkey sign-in will stay locked until at least one admin email is configured.",
        remediation: ["Set ADMIN_EMAILS=you@example.com or add your email to nanofetch.config.json gateway.admin.emails."],
      });
    } else {
      checks.push({
        id: "admin-emails",
        status: "pass",
        summary: `Admin email allowlist configured (${adminEmails.split(",").filter(Boolean).length} recipient(s))`,
      });
    }
  }

  // 8. Optional SST secrets status if stage provided & auth succeeded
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

function computeExitCode(checks: readonly DoctorCheck[]): 0 | 1 | 2 {
  if (checks.some((c) => c.status === "blocker")) return 2;
  if (checks.some((c) => c.status === "fixable")) return 1;
  return 0;
}

export async function handleDoctorCommand(argv: readonly string[]): Promise<number> {
  const { flags } = parseArgs(argv);
  if (flagBool(flags, "help")) {
    console.log(`Usage: pnpm nf doctor [options]

Checks tools, config/feed/VK pin sync, AWS CLI & Wrangler/Cloudflare auth, EC2 vCPU quota, and proof release readiness.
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
