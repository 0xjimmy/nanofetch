import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { DeploymentTier } from "./config.ts";
import { findRepoRoot } from "./exec.ts";

export interface DeploymentManifest {
  variantId: string;
  stage: string;
  tier: DeploymentTier;
  region: string;
  deployedAt: string;
  appUrl?: string;
  workerUrl?: string;
  proverProxyUrl: string;
  fleetControlUrl?: string;
  verifierUrl?: string;
  instanceId: string;
  instancePrivateIp: string;
  artifactBucket: string;
  roleName: string;
  instanceProfileName: string;
  d1Id?: string;
  r2Bucket?: string;
  trust: {
    caDate: string;
    caSha256: string;
    observationVkSha256: string;
    chainVkSha256: string;
    pcrs?: [string, string, string];
  };
}

export function manifestPathFor(variantId: string, stage: string): string {
  return resolve(findRepoRoot(), ".tmp/deployments", `${variantId}-${stage}.json`);
}

export function saveManifest(manifest: DeploymentManifest): string {
  const path = manifestPathFor(manifest.variantId, manifest.stage);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return path;
}

export function loadManifest(variantId: string, stage: string): DeploymentManifest | undefined {
  const path = manifestPathFor(variantId, stage);
  if (existsSync(path)) {
    return JSON.parse(readFileSync(path, "utf8")) as DeploymentManifest;
  }
  // Fallback to .sst/outputs.json if matching stage
  const sstOut = join(findRepoRoot(), ".sst/outputs.json");
  if (existsSync(sstOut)) {
    const raw = JSON.parse(readFileSync(sstOut, "utf8")) as Record<string, unknown>;
    if (raw["stage"] === stage && typeof raw["instanceId"] === "string") {
      return {
        variantId: String(raw["variantId"] ?? variantId),
        stage,
        tier: (raw["tier"] as DeploymentTier) ?? "hosted",
        region: String(raw["region"] ?? ""),
        deployedAt: new Date().toISOString(),
        appUrl: typeof raw["appUrl"] === "string" ? raw["appUrl"] : undefined,
        workerUrl: typeof raw["workerUrl"] === "string" ? raw["workerUrl"] : undefined,
        proverProxyUrl: String(raw["proverProxyUrl"] ?? ""),
        fleetControlUrl: typeof raw["fleetControlUrl"] === "string" ? raw["fleetControlUrl"] : undefined,
        verifierUrl: typeof raw["verifierUrl"] === "string" ? raw["verifierUrl"] : undefined,
        instanceId: String(raw["instanceId"]),
        instancePrivateIp: String(raw["instancePrivateIp"] ?? ""),
        artifactBucket: String(raw["artifactBucket"] ?? ""),
        roleName: String(raw["roleName"] ?? ""),
        instanceProfileName: String(raw["instanceProfileName"] ?? ""),
        d1Id: typeof raw["d1Id"] === "string" ? raw["d1Id"] : undefined,
        r2Bucket: typeof raw["r2Bucket"] === "string" ? raw["r2Bucket"] : undefined,
        trust: {
          caDate: "",
          caSha256: "",
          observationVkSha256: "",
          chainVkSha256: "",
        },
      };
    }
  }
  return undefined;
}
