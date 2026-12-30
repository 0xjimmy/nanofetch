import { rmSync } from "node:fs";
import { requireProviderAuth } from "./auth.ts";
import { isValidStageName, loadConfig, validateDeploymentStage, type DeploymentTier } from "./config.ts";
import { findRepoRoot, flagBool, flagString, parseArgs, printJson, runCapture, runStreaming } from "./exec.ts";
import { loadManifest, manifestPathFor } from "./manifest.ts";
import { deploymentDoctor } from "./doctor.ts";
import { stageHosts } from "./ops.ts";
import { readStageOutputs } from "./state.ts";
import { buildSstEnv } from "./secrets.ts";

export async function handleDestroyCommand(argv: readonly string[]): Promise<number> {
  const { flags } = parseArgs(argv);
  const asJson = flagBool(flags, "json");

  if (flagBool(flags, "help")) {
    console.log(`Usage: pnpm nf destroy --stage <stage> [options]

Tears down a deployed stage via 'sst remove' and verifies zero AWS orphans (EC2, EBS, ENI, VPC, S3, IAM).
Requires authenticated AWS CLI (+ Wrangler/Cloudflare for 'hosted') BEFORE running.

Options:
  V1 requires a hosted deployment and an isolated v1- stage.
  --stage <stage>                         SST stage name (required)
  --tier <prover-only|hosted>             Tier override (defaults to nanofetch.config.json)
  --yes                                   Confirm destructive teardown for non-production stages
  --confirm-production <variant>-production
                                          Explicit confirmation string required to destroy stage 'production'
  --config <path>                         Alternate nanofetch.config.json path
  --json                                  Emit machine-readable JSON output`);
    return 0;
  }

  const stage = flagString(flags, "stage") ?? "";
  if (!stage || !isValidStageName(stage)) {
    console.error("Provide a valid --stage <name>.");
    return 1;
  }

  const { config, path: configPath } = loadConfig(flagString(flags, "config"));
  const tier = (flagString(flags, "tier") ?? config.tier) as DeploymentTier;
  try {
    validateDeploymentStage(config, stage, tier);
  } catch {
    const error = "Use a complete hosted V1 configuration only with an isolated v1- stage. Check the deployment and overrides.";
    if (asJson) printJson({ ok: false, error });
    else console.error(error);
    return 1;
  }
  if (tier === "sandbox") {
    console.error("Tier 'sandbox' has no cloud resources to destroy.");
    return 0;
  }

  // Safety guardrails before touching cloud resources
  const expectedProdConfirm = `${config.variant.id}-production`;
  if (stage === "production") {
    if (flagString(flags, "confirm-production") !== expectedProdConfirm) {
      const msg = `Refusing to destroy 'production' stage without --confirm-production=${expectedProdConfirm}`;
      if (asJson) printJson({ ok: false, error: msg });
      else console.error(msg);
      return 1;
    }
  } else if (!flagBool(flags, "yes")) {
    const msg = `Refusing to destroy stage '${stage}' without --yes.`;
    if (asJson) printJson({ ok: false, error: msg });
    else console.error(msg);
    return 1;
  }

  let sstEnv: NodeJS.ProcessEnv;
  let manifest;
  if (config.deployment) {
    const { report, env } = await deploymentDoctor(config, configPath, stage, "destroy");
    if (!env) {
      if (asJson) printJson(report);
      else for (const check of report.checks) if (check.status !== "pass") console.error(check.summary);
      return report.exitCode;
    }
    sstEnv = env;
    try {
      manifest = readStageOutputs(stage, env);
      if ((manifest.stage && manifest.stage !== stage) ||
          (manifest.variantId && manifest.variantId !== config.variant.id)) throw new Error();
    } catch {
      console.error("Could not verify the SST stage inventory.");
      return 1;
    }
  } else {
    const auth = requireProviderAuth(tier, { awsRegion: config.aws.region });
    if (!auth.ok) {
      if (asJson) printJson({ ok: false, phase: "auth", errors: auth.errors, remediation: auth.remediation });
      else {
        console.error(`Teardown aborted — provider authentication check failed:\n- ${auth.errors.join("\n- ")}`);
        if (auth.remediation.length) console.error(`\n${auth.remediation.join("\n")}`);
      }
      return 2;
    }
    sstEnv = buildSstEnv(config, tier, auth.env, { NANOFETCH_CONFIG: configPath });
    manifest = loadManifest(config.variant.id, stage);
  }
  const tagFilters = [
    `Name=tag:Project,Values=${config.variant.id}`,
    `Name=tag:Stage,Values=${stage}`,
  ];

  // Snapshot attached EBS volumes & ENIs before removal
  const attachedRes = runCapture(
    "aws",
    [
      "ec2",
      "describe-instances",
      "--filters",
      ...tagFilters,
      "--query",
      "Reservations[].Instances[].{spot:SpotInstanceRequestId,volumes:BlockDeviceMappings[].Ebs.VolumeId,interfaces:NetworkInterfaces[].NetworkInterfaceId}",
      "--output",
      "json",
    ],
    { env: sstEnv },
  );
  const spotRequests = new Set<string>();
  const attachedVolumes = new Set<string>();
  const attachedEnis = new Set<string>();
  if (attachedRes.ok) {
    try {
      const rows = JSON.parse(attachedRes.stdout) as Array<{ spot?: string; volumes?: string[]; interfaces?: string[] }>;
      for (const r of rows) {
        if (!config.deployment && r.spot) spotRequests.add(r.spot);
        for (const v of r.volumes ?? []) if (v) attachedVolumes.add(v);
        for (const eni of r.interfaces ?? []) if (eni) attachedEnis.add(eni);
      }
    } catch {
      console.error("Invalid EC2 instance inventory."); return 1;
    }
  }

  if (!attachedRes.ok) { console.error("Cannot list stage instances for Spot request cleanup."); return 1; }
  if (config.deployment) {
    try {
      const hosts = stageHosts(config, stage, sstEnv);
      hosts.stopCollectors();
      hosts.terminateProvers();
    } catch {
      console.error("Could not confirm collector and prover shutdown. SST removal stopped.");
      return 1;
    }
  }
  const liveSpotFilter = "Name=state,Values=open,active,disabled";
  const requests = runCapture("aws", [
    "ec2", "describe-spot-instance-requests", "--filters", ...tagFilters, ...(config.deployment ? ["Name=tag:Role,Values=collector"] : []), liveSpotFilter,
    "--query", "SpotInstanceRequests[].SpotInstanceRequestId", "--output", "text",
  ], { env: sstEnv });
  if (!requests.ok) { console.error("Cannot list persistent Spot requests."); return 1; }
  for (const id of requests.stdout.trim().split(/\s+/)) if (id) spotRequests.add(id);
  if (spotRequests.size) {
    const result = runCapture("aws", ["ec2","cancel-spot-instance-requests","--spot-instance-request-ids",...spotRequests],{env:sstEnv});
    if (!result.ok) { console.error("Could not cancel the stage Spot requests."); return 1; }
  }

  if (!asJson) console.log(`Removing SST stage '${stage}' (${config.variant.id}, ${tier})...`);
  const rmRes = await runStreaming("sst", ["remove", "--stage", stage], {
    cwd: findRepoRoot(),
    env: sstEnv,
    silent: asJson || !!config.deployment,
  });
  if (!rmRes.ok) {
    const error = config.deployment ? "Could not remove the V1 stage." : rmRes.stderr;
    if (asJson) printJson({ ok: false, phase: "sst-remove", error });
    else console.error(`sst remove failed:\n${error}`);
    return 1;
  }

  // Zero-orphan verification loop (up to 180s)
  const deadline = Date.now() + 180_000;
  let remaining: string[] = [];
  while (Date.now() < deadline) {
    remaining = [];

    const inst = runCapture(
      "aws",
      [
        "ec2",
        "describe-instances",
        "--filters",
        ...tagFilters,
        "Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down",
        "--query",
        "length(Reservations[].Instances[])",
        "--output",
        "text",
      ],
      { env: sstEnv },
    );
    if (!inst.ok || inst.stdout.trim() !== "0") remaining.push(`ec2:instances=${inst.ok ? inst.stdout.trim() : "unreadable"}`);

    const spot = runCapture("aws", [
      "ec2", "describe-spot-instance-requests", "--filters", ...tagFilters, liveSpotFilter,
      "--query", "length(SpotInstanceRequests)", "--output", "text",
    ], { env: sstEnv });
    if (!spot.ok || spot.stdout.trim() !== "0") remaining.push("persistent Spot request still active or unreadable");
    const ec2Checks: Array<[string, string]> = [
      ["describe-volumes", "length(Volumes)"],
      ["describe-vpcs", "length(Vpcs)"],
      ["describe-subnets", "length(Subnets)"],
      ["describe-security-groups", "length(SecurityGroups)"],
      ["describe-route-tables", "length(RouteTables)"],
      ["describe-internet-gateways", "length(InternetGateways)"],
      ["describe-network-interfaces", "length(NetworkInterfaces)"],
    ];
    for (const [op, query] of ec2Checks) {
      const r = runCapture("aws", ["ec2", op, "--filters", ...tagFilters, "--query", query, "--output", "text"], {
        env: sstEnv,
      });
      if (!r.ok || r.stdout.trim() !== "0") remaining.push(`${op}=${r.ok ? r.stdout.trim() : "unreadable"}`);
    }

    if (spotRequests.size) {
      const byId = runCapture("aws", [
        "ec2", "describe-spot-instance-requests", "--filters",
        `Name=spot-instance-request-id,Values=${[...spotRequests].join(",")}`, liveSpotFilter,
        "--query", "length(SpotInstanceRequests)", "--output", "text",
      ], { env: sstEnv });
      if (!byId.ok || byId.stdout.trim() !== "0") remaining.push("cannot confirm cancellation of all discovered Spot requests");
    }
    if (attachedVolumes.size > 0) {
      const r = runCapture(
        "aws",
        ["ec2", "describe-volumes", "--filters", `Name=volume-id,Values=${Array.from(attachedVolumes).join(",")}`, "--query", "length(Volumes)", "--output", "text"],
        { env: sstEnv },
      );
      if (!r.ok || r.stdout.trim() !== "0") remaining.push(`attached-volumes=${r.ok ? r.stdout.trim() : "unreadable"}`);
    }
    if (attachedEnis.size > 0) {
      const r = runCapture(
        "aws",
        ["ec2", "describe-network-interfaces", "--filters", `Name=network-interface-id,Values=${Array.from(attachedEnis).join(",")}`, "--query", "length(NetworkInterfaces)", "--output", "text"],
        { env: sstEnv },
      );
      if (!r.ok || r.stdout.trim() !== "0") remaining.push(`attached-enis=${r.ok ? r.stdout.trim() : "unreadable"}`);
    }

    if (manifest?.artifactBucket && stage !== "production") {
      const b = runCapture("aws", ["s3api", "head-bucket", "--bucket", manifest.artifactBucket], { env: sstEnv });
      if (b.ok || (config.deployment && !/\b404\b|NoSuchBucket/.test(b.stderr))) remaining.push(`s3:bucket=${manifest.artifactBucket}`);
    }
    if (manifest?.roleName) {
      const role = runCapture("aws", ["iam", "get-role", "--role-name", manifest.roleName], { env: sstEnv });
      if (role.ok || (config.deployment && !role.stderr.includes("NoSuchEntity"))) remaining.push(`iam:role=${manifest.roleName}`);
    }
    if (manifest?.instanceProfileName) {
      const prof = runCapture("aws", ["iam", "get-instance-profile", "--instance-profile-name", manifest.instanceProfileName], {
        env: sstEnv,
      });
      if (prof.ok || (config.deployment && !prof.stderr.includes("NoSuchEntity"))) remaining.push(`iam:instance-profile=${manifest.instanceProfileName}`);
    }

    if (remaining.length === 0) break;
    await new Promise((r) => setTimeout(r, 3_000));
  }

  if (remaining.length === 0 && !config.deployment) {
    rmSync(manifestPathFor(config.variant.id, stage), { force: true });
  }

  const ok = remaining.length === 0;
  if (asJson) {
    printJson({ ok, stage, tier, remainingOrphans: remaining });
  } else if (ok) {
    console.log(`Teardown verified for stage '${stage}'. Zero AWS orphans remain.`);
  } else {
    console.error(`Teardown completed with remaining resources: ${remaining.join(", ")}`);
  }
  return ok ? 0 : 1;
}
