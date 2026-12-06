import type { DeploymentTier, NanoFetchConfig } from "./config.ts";
import { findRepoRoot, runCapture } from "./exec.ts";
import { loadManifest, type DeploymentManifest } from "./manifest.ts";

interface PulumiResource {
  type?: string;
  outputs?: Record<string, unknown>;
}

interface PulumiStateExport {
  latest?: {
    resources?: PulumiResource[];
  };
  checkpoint?: {
    latest?: {
      resources?: PulumiResource[];
    };
  };
  deployment?: {
    resources?: PulumiResource[];
  };
}

export function parseSstStateOutputs(rawJson: string): Record<string, string> {
  const parsed = JSON.parse(rawJson) as PulumiStateExport;
  const resources =
    parsed.latest?.resources ??
    parsed.checkpoint?.latest?.resources ??
    parsed.deployment?.resources ??
    [];
  const stack = resources.find((resource) => resource.type === "pulumi:pulumi:Stack");
  const outputs: Record<string, string> = {};
  if (!stack?.outputs || typeof stack.outputs !== "object") return outputs;
  for (const [key, value] of Object.entries(stack.outputs)) {
    if (typeof value === "string" && value.length > 0) {
      outputs[key] = value;
    }
  }
  return outputs;
}

export function readStageOutputs(stage: string, sstEnv: NodeJS.ProcessEnv): Record<string, string> {
  const res = runCapture("sst", ["state", "export", "--stage", stage], {
    cwd: findRepoRoot(),
    env: sstEnv,
  });
  if (!res.ok) {
    throw new Error(`Could not read SST state outputs for stage '${stage}': ${res.stderr.trim() || res.stdout.trim()}`);
  }
  return parseSstStateOutputs(res.stdout);
}

export function manifestFromOutputs(
  cfg: NanoFetchConfig,
  stage: string,
  outputs: Record<string, string>,
): DeploymentManifest {
  return {
    variantId: outputs["variantId"] || cfg.variant.id,
    stage,
    tier: (outputs["tier"] as DeploymentTier) || cfg.tier,
    region: outputs["region"] || cfg.aws.region,
    deployedAt: new Date().toISOString(),
    appUrl: outputs["appUrl"],
    workerUrl: outputs["workerUrl"],
    proverProxyUrl: outputs["proverProxyUrl"] ?? "",
    fleetControlUrl: outputs["fleetControlUrl"],
    verifierUrl: outputs["verifierUrl"],
    instanceId: outputs["instanceId"] ?? "",
    instancePrivateIp: outputs["instancePrivateIp"] ?? "",
    artifactBucket: outputs["artifactBucket"] ?? "",
    roleName: outputs["roleName"] ?? "",
    instanceProfileName: outputs["instanceProfileName"] ?? "",
    d1Id: outputs["d1Id"],
    r2Bucket: outputs["r2Bucket"],
    trust: {
      caDate: cfg.trust.ca.date,
      caSha256: cfg.trust.ca.sha256,
      vkSha256: cfg.trust.proofRelease.vkSha256,
      manifestSha256: cfg.trust.proofRelease.manifestSha256,
    },
  };
}

export function resolveStageManifest(
  cfg: NanoFetchConfig,
  stage: string,
  sstEnv: NodeJS.ProcessEnv,
): DeploymentManifest | undefined {
  const local = loadManifest(cfg.variant.id, stage);
  if (local?.proverProxyUrl) return local;
  try {
    const outputs = readStageOutputs(stage, sstEnv);
    if (!outputs["proverProxyUrl"] && !outputs["appUrl"]) return local;
    return manifestFromOutputs(cfg, stage, outputs);
  } catch {
    return local;
  }
}
