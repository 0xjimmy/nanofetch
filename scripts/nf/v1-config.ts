import { parseAccess, type AccessMethods, type PublicAccess } from "@nanofetch/sdk";

const ceilings = {
  maxPolicyBytes: 65536, maxPostBytes: 65536, maxPayloadBytes: 65536,
  maxHeaderBytes: 16384, maxBodyBytes: 1048576, timeoutMs: 30000,
  maxRequestDurationMs: 30000, maxJsonDepth: 32, maxExpressionDepth: 32,
  maxSteps: 16384, maxArrayBytes: 1048576,
};

export interface V1Config {
  $schema?: string;
  version: 1;
  deployment: string;
  collector: { provider: "nitro"; image: string; sessionTtlSeconds: number };
  verifier: { manifest: string };
  gateway: {
    policyCacheTtlSeconds: number;
    maxLiveAgeSeconds: number;
    maxFutureSkewMs: number;
    deadlineSeconds: number;
    limits: Partial<Record<keyof typeof ceilings, number>>;
    approvedSources: string[];
    access: AccessMethods;
  };
  tracked: { policyHash: string; intervalSeconds?: number }[];
}

function object(value: unknown, path: string, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error(`Invalid fields in ${path}.`);
  }
  return value as Record<string, unknown>;
}

function integer(value: unknown, path: string, max = Number.MAX_SAFE_INTEGER, min = 1): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${path} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

function digest(value: unknown): string {
  if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/.test(value)) throw new Error("Invalid artifact or policy hash.");
  return value;
}

export function parseV1Config(value: unknown): V1Config {
  const root = object(value, "config", ["$schema", "version", "deployment", "collector", "verifier", "gateway", "tracked"]);
  if (root.version !== 1 || typeof root.deployment !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(root.deployment) ||
      (root.$schema !== undefined && typeof root.$schema !== "string")) throw new Error("Invalid V1 configuration header.");
  const collector = object(root.collector, "collector", ["provider", "image", "sessionTtlSeconds"]);
  if (collector.provider !== "nitro") throw new Error("Unsupported collector.");
  const verifier = object(root.verifier, "verifier", ["manifest"]);
  const gateway = object(root.gateway, "gateway", [
    "policyCacheTtlSeconds", "maxLiveAgeSeconds", "maxFutureSkewMs", "deadlineSeconds", "limits", "approvedSources", "access",
  ]);
  const limits = object(gateway.limits, "limits", Object.keys(ceilings));
  for (const [key, limit] of Object.entries(ceilings)) {
    if (key in limits) integer(limits[key], key, limit);
  }
  if (!Array.isArray(gateway.approvedSources) || !gateway.approvedSources.length || !Array.isArray(root.tracked)) {
    throw new Error("Expected approved sources and a tracked policy list.");
  }
  const approvedSources = gateway.approvedSources.map(digest);
  const approved = new Set(approvedSources);
  if (approved.size !== approvedSources.length) throw new Error("Duplicate source.");
  const tracked = root.tracked.map(entry => {
    const item = object(entry, "tracked policy", ["policyHash", "intervalSeconds"]);
    const policyHash = digest(item.policyHash);
    if (!approved.delete(policyHash)) throw new Error("Unapproved or duplicate tracked policy.");
    return item.intervalSeconds === undefined ? { policyHash } :
      { policyHash, intervalSeconds: integer(item.intervalSeconds, "intervalSeconds") };
  });
  return {
    ...(typeof root.$schema === "string" ? { $schema: root.$schema } : {}),
    version: 1, deployment: root.deployment,
    collector: {
      provider: "nitro", image: digest(collector.image),
      sessionTtlSeconds: integer(collector.sessionTtlSeconds, "sessionTtlSeconds", 86400),
    },
    verifier: { manifest: digest(verifier.manifest) },
    gateway: {
      policyCacheTtlSeconds: integer(gateway.policyCacheTtlSeconds, "policyCacheTtlSeconds"),
      maxLiveAgeSeconds: integer(gateway.maxLiveAgeSeconds, "maxLiveAgeSeconds"),
      maxFutureSkewMs: integer(gateway.maxFutureSkewMs, "maxFutureSkewMs", Number.MAX_SAFE_INTEGER, 0),
      deadlineSeconds: integer(gateway.deadlineSeconds, "deadlineSeconds"),
      limits, approvedSources, access: parseAccess({ version: 1, methods: gateway.access }).methods,
    },
    tracked,
  };
}

export function publicAccess(config: V1Config): PublicAccess {
  return parseAccess({ version: config.version, methods: config.gateway.access });
}
