import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getAddress, isAddress, zeroAddress, type Address, type Hash } from "viem";
import { parseAccess, type AccessMethods, type PublicAccess } from "@nanofetch/sdk";
import { findRepoRoot } from "./exec.ts";

export type DeploymentTier = "sandbox" | "prover-only" | "hosted";
export type PaymentPresetId = "base-sepolia-usdc" | "base-mainnet-usdc" | "custom";

export interface CustomPaymentAssetConfig {
  chainId: number;
  name: string;
  symbol: string;
  address: Address;
  decimals: number;
  eip712Name: string;
  eip712Version: string;
}

interface PaymentNetwork {
  preset: PaymentPresetId;
  chainId: number;
  network: `eip155:${number}`;
  name: string;
  asset: string;
  tokenAddress: Address;
  decimals: number;
  eip712Name: string;
  eip712Version: string;
}

export const PAYMENT_NETWORK_PRESETS = {
  "base-sepolia-usdc": {
    preset: "base-sepolia-usdc", chainId: 84532, network: "eip155:84532", name: "Base Sepolia",
    asset: "USDC", tokenAddress: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    decimals: 6, eip712Name: "USDC", eip712Version: "2",
  },
  "base-mainnet-usdc": {
    preset: "base-mainnet-usdc", chainId: 8453, network: "eip155:8453", name: "Base",
    asset: "USDC", tokenAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    decimals: 6, eip712Name: "USD Coin", eip712Version: "2",
  },
} as const satisfies Record<Exclude<PaymentPresetId, "custom">, PaymentNetwork>;

type ConfigPrices = Record<"observation" | "historyPage", { amount: string; expiresInSeconds: number }>;

export interface NanoFetchConfig {
  $schema?: string;
  schemaVersion: 1;
  deployment?: {
    name: string;
    collector: { provider: "nitro"; image: Hash; sessionTtlSeconds: number };
    verifier: { manifest: Hash };
  };
  tracked: { policyHash: Hash; intervalSeconds?: number }[];
  variant: {
    id: string;
    name: string;
    shortMark: string;
    tagline: string;
    description?: string;
    themeColor?: string;
  };
  tier: DeploymentTier;
  feeds: {
    dir: string;
    defaultFeed?: string;
  };
  trust: {
    ca: {
      date: string;
      sha256: string;
      additionalTrustedHashes?: string[];
      windows: Record<string,{activeFromMs:number;retireAtMs:number;distrustFromMs:number}>;
    };
    measurementsPath: string;
    proofRelease: {
      url?: string;
      localDir?: string;
      vkSha256: string;
      manifestSha256: string;
    };
  };
  aws: {
    region: string;
    instanceType: string;
    enclaveCpus: number;
    enclaveMemoryMib: number;
    parentPort: number;
    proofMaxAgeMs: number;
    fleet: {
      enabled: boolean;
      idleSeconds: number;
      market?: "spot" | "on-demand";
    };
    verifier: {
      mode: "aws-lambda" | "external";
      externalUrl?: string;
    };
  };
  cloudflare: {
    productionDomain?: string;
    compatibilityDate: string;
  };
  gateway: {
    corsOrigins: string[];
    allowInlinePolicies: boolean;
    collectorUrl?: string;
    previewCacheTtlSeconds: number;
    policyCacheTtlSeconds: number;
    maxLiveAgeSeconds: number;
    maxFutureSkewMs: number;
    deadlineSeconds: number;
    limits: Partial<Record<keyof typeof ceilings, number>>;
    approvedSources: Hash[];
    access: {
      api?: AccessMethods["api"];
      x402?: ConfigPrices;
      mpp?: ConfigPrices;
    };
    payments: {
      preset: PaymentPresetId;
      custom?: CustomPaymentAssetConfig;
      recipient?: Address | "";
      realm?: string;
      facilitatorUrl: string;
      rpcUrl?: string;
    };
    admin: {
      emails: string[];
      emailFrom: string;
      emailDelivery?: "cloudflare" | "resend";
    };
    contracts?: {
      chainId?: number;
      consumerAddress?: Address | "";
    };
  };
}

export interface GatewayConfig {
  deployment: string;
  corsOrigins: string[];
  allowInlinePolicies: boolean;
  policyCacheTtlSeconds: number;
  previewCacheTtlSeconds: number;
  maxLiveAgeSeconds: number;
  maxFutureSkewMs: number;
  deadlineSeconds: number;
  limits: Partial<Record<keyof typeof ceilings, number>>;
  approvedSources: Hash[];
  tracked: NanoFetchConfig["tracked"];
  access: PublicAccess;
  payments: PaymentNetwork & {
    recipient: Address | "";
    realm: string;
    facilitatorUrl: string;
    rpcUrl: string;
  };
  collectorUrl: string;
}

export type ConfigValidationResult =
  | { valid: true; errors: []; config: NanoFetchConfig }
  | { valid: false; errors: string[] };

const HEX64_RE = /^[0-9a-f]{64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const VARIANT_ID_RE = /^[a-z][a-z0-9-]{1,28}$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const AWS_REGION_RE = /^[a-z]{2}(-[a-z]+)+-\d+$/;
const DIGEST_RE = /^0x[0-9a-f]{64}$/;
const ceilings = {
  maxPolicyBytes: 65536, maxPostBytes: 65536, maxPayloadBytes: 65536,
  maxHeaderBytes: 16384, maxBodyBytes: 1048576, timeoutMs: 30000,
  maxRequestDurationMs: 30000, maxJsonDepth: 32, maxExpressionDepth: 32,
  maxSteps: 16384, maxArrayBytes: 1048576,
};

function validRecipient(value: unknown): value is Address | "" {
  return value === "" || (typeof value === "string" && isAddress(value, { strict: false }) && value !== zeroAddress);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  errors: string[],
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      errors.push(`${path}: unexpected property '${key}'`);
    }
  }
}

function requireString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: string[],
  opts: { pattern?: RegExp; minLength?: number; maxLength?: number; allowEmpty?: boolean } = {},
): string {
  const val = obj[key];
  if (typeof val !== "string") {
    errors.push(`${path}.${key}: must be a string`);
    return "";
  }
  if (!opts.allowEmpty && val.length === 0) {
    errors.push(`${path}.${key}: must not be empty`);
  }
  if (opts.minLength !== undefined && val.length < opts.minLength) {
    errors.push(`${path}.${key}: must have length >= ${opts.minLength}`);
  }
  if (opts.maxLength !== undefined && val.length > opts.maxLength) {
    errors.push(`${path}.${key}: must have length <= ${opts.maxLength}`);
  }
  if (opts.pattern && !opts.pattern.test(val)) {
    errors.push(`${path}.${key}: does not match ${opts.pattern}`);
  }
  return val;
}

function optionalString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: string[],
  opts: { pattern?: RegExp; maxLength?: number } = {},
): string | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (typeof val !== "string") {
    errors.push(`${path}.${key}: must be a string`);
    return undefined;
  }
  if (opts.maxLength !== undefined && val.length > opts.maxLength) {
    errors.push(`${path}.${key}: must have length <= ${opts.maxLength}`);
  }
  if (opts.pattern && !opts.pattern.test(val)) {
    errors.push(`${path}.${key}: does not match ${opts.pattern}`);
  }
  return val;
}

function requireInt(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: string[],
  opts: { min?: number; max?: number } = {},
): number {
  const val = obj[key];
  if (typeof val !== "number" || !Number.isSafeInteger(val)) {
    errors.push(`${path}.${key}: must be an integer`);
    return 0;
  }
  if (opts.min !== undefined && val < opts.min) {
    errors.push(`${path}.${key}: must be >= ${opts.min}`);
  }
  if (opts.max !== undefined && val > opts.max) {
    errors.push(`${path}.${key}: must be <= ${opts.max}`);
  }
  return val;
}

function requireBool(obj: Record<string, unknown>, key: string, path: string, errors: string[]): boolean {
  const val = obj[key];
  if (typeof val !== "boolean") {
    errors.push(`${path}.${key}: must be a boolean`);
    return false;
  }
  return val;
}

function validateSchedule(sources: unknown, tracked: unknown, errors: string[]) {
  if (!Array.isArray(sources) || !sources.every(hash => typeof hash === "string" && DIGEST_RE.test(hash))) {
    errors.push("gateway.approvedSources: expected an array of policy hashes");
    return;
  }
  const approved = new Set(sources);
  if (approved.size !== sources.length) errors.push("gateway.approvedSources: duplicate policy hash");
  if (!Array.isArray(tracked)) {
    errors.push("tracked: expected an array of policies");
    return;
  }
  for (const entry of tracked) {
    if (!isRecord(entry) || !approved.delete(entry.policyHash)) {
      errors.push("tracked: unapproved or duplicate policy");
      continue;
    }
    checkAllowedKeys(entry, ["policyHash", "intervalSeconds"], "tracked", errors);
    if (Object.hasOwn(entry, "intervalSeconds")) requireInt(entry, "intervalSeconds", "tracked", errors, { min: 1 });
  }
}

export function resolvePaymentNetwork(payments: NanoFetchConfig["gateway"]["payments"]): PaymentNetwork {
  const { preset, custom } = payments;
  if (preset !== "custom") return { ...PAYMENT_NETWORK_PRESETS[preset] };
  if (!custom) throw new Error("Set gateway.payments.custom for a custom network.");
  const { chainId, name, symbol, address, decimals, eip712Name, eip712Version } = custom;
  return {
    preset, chainId, network: `eip155:${chainId}`, name, asset: symbol,
    tokenAddress: getAddress(address), decimals, eip712Name, eip712Version,
  };
}

function accessTerms(access: unknown, { asset, network }: PaymentNetwork, recipient?: Address | ""): PublicAccess {
  if (!isRecord(access)) throw new Error("Set gateway.access to an object.");
  const methods = { ...access };
  for (const method of ["x402", "mpp"] as const) {
    if (!Object.hasOwn(access, method)) continue;
    const prices = access[method];
    if (!isRecord(prices)) throw new Error("Set both payment prices.");
    const terms = { ...prices };
    for (const product of ["observation", "historyPage"] as const) {
      const price = prices[product];
      if (!isRecord(price) || Object.keys(price).some(key => key !== "amount" && key !== "expiresInSeconds")) {
        throw new Error("Set only amount and expiresInSeconds for each price.");
      }
      terms[product] = { ...price, asset, network, ...(recipient ? { recipient } : {}) };
    }
    methods[method] = terms;
  }
  return parseAccess({ version: 1, methods });
}

export function publicAccess(config: NanoFetchConfig): PublicAccess {
  const { access, payments } = config.gateway;
  const recipient = payments.recipient ? getAddress(payments.recipient) : "";
  return accessTerms(access, resolvePaymentNetwork(payments), recipient);
}

function validCollectorUrl(value: string): boolean {
  if (!value) return true;
  if (!/^https?:\/\/[^/?#@\\\s]+(?:[/?#][^\\\s]*)?$/i.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password;
}

export function gatewayConfig(config: NanoFetchConfig, overrides: {
  collectorUrl?: string;
  recipient?: string;
  facilitatorUrl?: string;
  rpcUrl?: string;
  realm?: string;
  corsOrigins?: string[];
} = {}): GatewayConfig {
  const { gateway, tracked } = config;
  const { payments } = gateway;
  const network = resolvePaymentNetwork(payments);
  const rawRecipient = overrides.recipient ?? payments.recipient ?? "";
  const collectorUrl = overrides.collectorUrl ?? gateway.collectorUrl ?? "";
  if (!validRecipient(rawRecipient)) throw new Error("Invalid payment recipient.");
  if (!validCollectorUrl(collectorUrl)) throw new Error("Invalid collector URL.");
  const recipient: Address | "" = rawRecipient ? getAddress(rawRecipient) : "";
  return {
    deployment: config.deployment?.name ?? config.variant.id,
    corsOrigins: overrides.corsOrigins ?? gateway.corsOrigins,
    allowInlinePolicies: gateway.allowInlinePolicies,
    policyCacheTtlSeconds: gateway.policyCacheTtlSeconds,
    previewCacheTtlSeconds: gateway.previewCacheTtlSeconds,
    maxLiveAgeSeconds: gateway.maxLiveAgeSeconds,
    maxFutureSkewMs: gateway.maxFutureSkewMs,
    deadlineSeconds: gateway.deadlineSeconds,
    limits: gateway.limits,
    approvedSources: gateway.approvedSources,
    tracked,
    access: accessTerms(gateway.access, network, recipient),
    payments: {
      ...network, recipient,
      realm: overrides.realm ?? payments.realm ?? config.variant.id,
      facilitatorUrl: overrides.facilitatorUrl ?? payments.facilitatorUrl,
      rpcUrl: overrides.rpcUrl ?? payments.rpcUrl ?? "",
    },
    collectorUrl,
  };
}

export function validateConfig(raw: unknown): ConfigValidationResult {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return { valid: false, errors: ["root: configuration must be a JSON object"] };
  }

  checkAllowedKeys(
    raw,
    ["$schema", "schemaVersion", "variant", "tier", "feeds", "trust", "aws", "cloudflare", "gateway", "deployment", "tracked"],
    "root",
    errors,
  );

  if (raw.schemaVersion !== 1) {
    errors.push("root.schemaVersion: must be 1");
  }
  if (Object.hasOwn(raw, "$schema") && typeof raw.$schema !== "string") {
    errors.push("root.$schema: must be a string");
  }

  if (Object.hasOwn(raw, "deployment")) {
    const d = raw.deployment;
    if (!isRecord(d) || !isRecord(d.collector) || !isRecord(d.verifier)) {
      errors.push("deployment: specify a name, collector and verifier");
    } else {
      checkAllowedKeys(d, ["name", "collector", "verifier"], "deployment", errors);
      requireString(d, "name", "deployment", errors, { pattern: /^[a-z][a-z0-9-]{0,63}$/ });
      checkAllowedKeys(d.collector, ["provider", "image", "sessionTtlSeconds"], "deployment.collector", errors);
      if (d.collector.provider !== "nitro") errors.push("deployment.collector.provider: expected nitro");
      requireString(d.collector, "image", "deployment.collector", errors, { pattern: DIGEST_RE });
      requireInt(d.collector, "sessionTtlSeconds", "deployment.collector", errors, { min: 1, max: 86400 });
      checkAllowedKeys(d.verifier, ["manifest"], "deployment.verifier", errors);
      requireString(d.verifier, "manifest", "deployment.verifier", errors, { pattern: DIGEST_RE });
    }
  }

  // variant
  if (!isRecord(raw.variant)) {
    errors.push("root.variant: must be an object");
  } else {
    checkAllowedKeys(raw.variant, ["id", "name", "shortMark", "tagline", "description", "themeColor"], "variant", errors);
    requireString(raw.variant, "id", "variant", errors, { pattern: VARIANT_ID_RE });
    requireString(raw.variant, "name", "variant", errors, { minLength: 1, maxLength: 64 });
    requireString(raw.variant, "shortMark", "variant", errors, { minLength: 1, maxLength: 4 });
    requireString(raw.variant, "tagline", "variant", errors, { minLength: 1, maxLength: 120 });
    optionalString(raw.variant, "description", "variant", errors, { maxLength: 240 });
    optionalString(raw.variant, "themeColor", "variant", errors, { pattern: COLOR_RE });
  }

  // tier
  if (raw.tier !== "sandbox" && raw.tier !== "prover-only" && raw.tier !== "hosted") {
    errors.push("root.tier: must be one of 'sandbox', 'prover-only', 'hosted'");
  }

  // feeds
  if (!isRecord(raw.feeds)) {
    errors.push("root.feeds: must be an object");
  } else {
    checkAllowedKeys(raw.feeds, ["dir", "defaultFeed"], "feeds", errors);
    requireString(raw.feeds, "dir", "feeds", errors, { minLength: 1 });
    optionalString(raw.feeds, "defaultFeed", "feeds", errors);
  }

  // trust
  if (!isRecord(raw.trust)) {
    errors.push("root.trust: must be an object");
  } else {
    checkAllowedKeys(raw.trust, ["ca", "measurementsPath", "proofRelease"], "trust", errors);
    requireString(raw.trust, "measurementsPath", "trust", errors, { minLength: 1 });

    if (!isRecord(raw.trust.ca)) {
      errors.push("trust.ca: must be an object");
    } else {
      checkAllowedKeys(raw.trust.ca, ["date", "sha256", "additionalTrustedHashes", "windows"], "trust.ca", errors);
      requireString(raw.trust.ca, "date", "trust.ca", errors, { pattern: DATE_RE });
      requireString(raw.trust.ca, "sha256", "trust.ca", errors, { pattern: HEX64_RE });
      const windows = raw.trust.ca.windows;
      if (!isRecord(windows)) errors.push("Set trust.ca.windows for every accepted CA.");
      else {
        const hashes = [raw.trust.ca.sha256, ...(Array.isArray(raw.trust.ca.additionalTrustedHashes) ? raw.trust.ca.additionalTrustedHashes : [])];
        for (const hash of hashes) {
          if (typeof hash !== "string" || !Object.hasOwn(windows, hash)) errors.push("Missing CA acceptance interval.");
        }
        for (const [hash,w] of Object.entries(windows)) {
          if (!HEX64_RE.test(hash) || !isRecord(w) || !["activeFromMs","retireAtMs","distrustFromMs"].every(k =>
            typeof w[k] === "number" && Number.isSafeInteger(w[k]) && w[k]>=0)) errors.push("Invalid CA acceptance interval.");
        }
      }
      if (raw.trust.ca.additionalTrustedHashes !== undefined) {
        if (!Array.isArray(raw.trust.ca.additionalTrustedHashes)) {
          errors.push("trust.ca.additionalTrustedHashes: must be an array");
        } else {
          for (const [idx, hash] of raw.trust.ca.additionalTrustedHashes.entries()) {
            if (typeof hash !== "string" || !HEX64_RE.test(hash)) {
              errors.push(`trust.ca.additionalTrustedHashes[${idx}]: must be 64 lowercase hex chars`);
            }
          }
        }
      }
    }

    if (!isRecord(raw.trust.proofRelease)) {
      errors.push("trust.proofRelease: must be an object");
    } else {
      const pr = raw.trust.proofRelease;
      checkAllowedKeys(
        pr,
        ["url", "localDir", "vkSha256", "manifestSha256"],
        "trust.proofRelease",
        errors,
      );
      optionalString(pr, "url", "trust.proofRelease", errors);

      optionalString(pr, "localDir", "trust.proofRelease", errors);
      requireString(pr, "vkSha256", "trust.proofRelease", errors, { allowEmpty: true, pattern: /^(|[0-9a-f]{64})$/ });
      requireString(pr, "manifestSha256", "trust.proofRelease", errors, { allowEmpty: true, pattern: /^(|[0-9a-f]{64})$/ });
    }
  }

  // aws
  if (!isRecord(raw.aws)) {
    errors.push("root.aws: must be an object");
  } else {
    checkAllowedKeys(
      raw.aws,
      ["region", "instanceType", "enclaveCpus", "enclaveMemoryMib", "parentPort", "proofMaxAgeMs", "fleet", "verifier"],
      "aws",
      errors,
    );
    requireString(raw.aws, "region", "aws", errors, { pattern: AWS_REGION_RE });
    requireString(raw.aws, "instanceType", "aws", errors, { minLength: 3 });
    requireInt(raw.aws, "enclaveCpus", "aws", errors, { min: 2 });
    requireInt(raw.aws, "enclaveMemoryMib", "aws", errors, { min: 256 });
    requireInt(raw.aws, "parentPort", "aws", errors, { min: 1, max: 65535 });
    requireInt(raw.aws, "proofMaxAgeMs", "aws", errors, { min: 10000 });

    if (!isRecord(raw.aws.fleet)) {
      errors.push("aws.fleet: must be an object");
    } else {
      checkAllowedKeys(raw.aws.fleet, ["enabled", "idleSeconds", "market"], "aws.fleet", errors);
      if (raw.aws.fleet["market"] !== undefined && raw.aws.fleet["market"] !== "spot" && raw.aws.fleet["market"] !== "on-demand") {
        errors.push("aws.fleet.market: must be \"spot\" or \"on-demand\"");
      }
      requireBool(raw.aws.fleet, "enabled", "aws.fleet", errors);
      requireInt(raw.aws.fleet, "idleSeconds", "aws.fleet", errors, { min: 30 });
    }

    if (!isRecord(raw.aws.verifier)) {
      errors.push("aws.verifier: must be an object");
    } else {
      checkAllowedKeys(raw.aws.verifier, ["mode", "externalUrl"], "aws.verifier", errors);
      if (raw.aws.verifier.mode !== "aws-lambda" && raw.aws.verifier.mode !== "external") {
        errors.push("aws.verifier.mode: must be 'aws-lambda' or 'external'");
      }
      optionalString(raw.aws.verifier, "externalUrl", "aws.verifier", errors);
      if (raw.aws.verifier.mode === "external" && (!raw.aws.verifier.externalUrl || typeof raw.aws.verifier.externalUrl !== "string")) {
        errors.push("aws.verifier.externalUrl: required when aws.verifier.mode is 'external'");
      }
    }
  }

  // cloudflare
  if (!isRecord(raw.cloudflare)) {
    errors.push("root.cloudflare: must be an object");
  } else {
    checkAllowedKeys(raw.cloudflare, ["productionDomain", "compatibilityDate"], "cloudflare", errors);
    optionalString(raw.cloudflare, "productionDomain", "cloudflare", errors);
    requireString(raw.cloudflare, "compatibilityDate", "cloudflare", errors, { pattern: DATE_RE });
  }

  // gateway
  if (!isRecord(raw.gateway)) {
    errors.push("root.gateway: must be an object");
  } else {
    const gw = raw.gateway;
    checkAllowedKeys(
      gw,
      ["corsOrigins", "allowInlinePolicies", "previewCacheTtlSeconds", "collectorUrl", "payments", "admin", "contracts", "access",
       "policyCacheTtlSeconds", "maxLiveAgeSeconds", "maxFutureSkewMs", "deadlineSeconds", "limits", "approvedSources"],
      "gateway",
      errors,
    );
    if (!Array.isArray(gw.corsOrigins) || !gw.corsOrigins.every((x) => typeof x === "string")) {
      errors.push("gateway.corsOrigins: must be an array of strings");
    }
    requireBool(gw, "allowInlinePolicies", "gateway", errors);

    requireInt(gw, "previewCacheTtlSeconds", "gateway", errors, { min: 60, max: 86400 });
    const collectorUrl = optionalString(gw, "collectorUrl", "gateway", errors);
    if (collectorUrl && !validCollectorUrl(collectorUrl)) {
      errors.push("gateway.collectorUrl: use an HTTP or HTTPS URL without credentials");
    }

    for (const key of ["policyCacheTtlSeconds", "maxLiveAgeSeconds", "deadlineSeconds"]) {
      requireInt(gw, key, "gateway", errors, { min: 1 });
    }
    requireInt(gw, "maxFutureSkewMs", "gateway", errors, { min: 0 });
    if (!isRecord(gw.limits)) {
      errors.push("gateway.limits: must be an object");
    } else {
      checkAllowedKeys(gw.limits, Object.keys(ceilings), "gateway.limits", errors);
      for (const [key, max] of Object.entries(ceilings)) {
        if (Object.hasOwn(gw.limits, key)) requireInt(gw.limits, key, "gateway.limits", errors, { min: 1, max });
      }
      const { timeoutMs, maxRequestDurationMs } = gw.limits;
      if (typeof timeoutMs === "number" && typeof maxRequestDurationMs === "number" && timeoutMs > maxRequestDurationMs) {
        errors.push("gateway.limits.timeoutMs exceeds maxRequestDurationMs");
      }
    }

    validateSchedule(gw.approvedSources, raw.tracked, errors);
    if (!isRecord(gw.payments)) {
      errors.push("gateway.payments: must be an object");
    } else {
      const pay = gw.payments;
      checkAllowedKeys(pay, ["preset", "custom", "recipient", "realm", "facilitatorUrl", "rpcUrl"], "gateway.payments", errors);
      if (pay.preset !== "base-sepolia-usdc" && pay.preset !== "base-mainnet-usdc" && pay.preset !== "custom") {
        errors.push("gateway.payments.preset: must be 'base-sepolia-usdc', 'base-mainnet-usdc', or 'custom'");
      }
      if (pay.preset === "custom" && !isRecord(pay.custom)) {
        errors.push("gateway.payments.custom: required when preset is 'custom'");
      }
      if (pay.custom !== undefined) {
        if (!isRecord(pay.custom)) {
          errors.push("gateway.payments.custom: must be an object");
        } else {
          checkAllowedKeys(
            pay.custom,
            ["chainId", "name", "symbol", "address", "decimals", "eip712Name", "eip712Version"],
            "gateway.payments.custom",
            errors,
          );
          requireInt(pay.custom, "chainId", "gateway.payments.custom", errors, { min: 1 });
          requireString(pay.custom, "name", "gateway.payments.custom", errors, { minLength: 1 });
          requireString(pay.custom, "symbol", "gateway.payments.custom", errors, { pattern: /^[A-Za-z0-9._-]{1,32}$/ });
          const address = requireString(pay.custom, "address", "gateway.payments.custom", errors);
          if (address && !isAddress(address, { strict: false })) {
            errors.push("gateway.payments.custom.address: expected an EVM address");
          }
          requireInt(pay.custom, "decimals", "gateway.payments.custom", errors, { min: 0, max: 18 });
          requireString(pay.custom, "eip712Name", "gateway.payments.custom", errors, { minLength: 1 });
          requireString(pay.custom, "eip712Version", "gateway.payments.custom", errors, { minLength: 1 });
        }
      }
      const recipient = optionalString(pay, "recipient", "gateway.payments", errors);
      if (recipient && !validRecipient(recipient)) {
        errors.push("gateway.payments.recipient: expected a nonzero EVM address");
      }
      optionalString(pay, "realm", "gateway.payments", errors);
      requireString(pay, "facilitatorUrl", "gateway.payments", errors, { allowEmpty: true });
      optionalString(pay, "rpcUrl", "gateway.payments", errors);
    }

    if (!isRecord(gw.admin)) {
      errors.push("gateway.admin: must be an object");
    } else {
      checkAllowedKeys(gw.admin, ["emails", "emailFrom", "emailDelivery"], "gateway.admin", errors);
      if (!Array.isArray(gw.admin.emails) || !gw.admin.emails.every((x) => typeof x === "string")) {
        errors.push("gateway.admin.emails: must be an array of strings");
      }
      if (gw.admin.emailDelivery !== undefined && !["resend", "cloudflare"].includes(String(gw.admin.emailDelivery))) {
        errors.push("gateway.admin.emailDelivery must be cloudflare or resend");
      }
      requireString(gw.admin, "emailFrom", "gateway.admin", errors, { allowEmpty: true });
    }

    if (gw.contracts !== undefined) {
      if (!isRecord(gw.contracts)) {
        errors.push("gateway.contracts: must be an object");
      } else {
        checkAllowedKeys(gw.contracts, ["chainId", "consumerAddress"], "gateway.contracts", errors);
        if (gw.contracts.chainId !== undefined) {
          requireInt(gw.contracts, "chainId", "gateway.contracts", errors, { min: 1 });
        }
        const addr = optionalString(gw.contracts, "consumerAddress", "gateway.contracts", errors);
        if (addr && !isAddress(addr, { strict: false })) {
          errors.push("gateway.contracts.consumerAddress: must be empty or a 0x-prefixed 40-hex EVM address");
        }

      }
    }
  }

  const config = raw as unknown as NanoFetchConfig;
  if (isRecord(raw.gateway)) {
    try {
      publicAccess(config);
    } catch {
      errors.push("gateway.access: invalid quota, method or price");
    }
  }
  return errors.length === 0
    ? { valid: true, errors: [], config: structuredClone(config) }
    : { valid: false, errors };
}

export function resolveConfigPath(explicitPath?: string): string {
  const root = findRepoRoot();
  const rel = explicitPath ?? process.env["NANOFETCH_CONFIG"] ?? "nanofetch.config.json";
  return resolve(root, rel);
}

export function loadConfig(explicitPath?: string): { path: string; config: NanoFetchConfig } {
  const configPath = resolveConfigPath(explicitPath);
  const parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
  const result = validateConfig(parsed);
  if (!result.valid) {
    throw new Error(`Invalid ${configPath}:\n- ${result.errors.join("\n- ")}`);
  }
  return { path: configPath, config: result.config };
}

export function isValidStageName(stage: string): boolean {
  return /^[a-z][a-z0-9-]{0,31}$/.test(stage);
}
