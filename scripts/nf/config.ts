import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { findRepoRoot } from "./exec.ts";

export type DeploymentTier = "sandbox" | "prover-only" | "hosted";
export type PaymentPresetId = "base-sepolia-usdc" | "base-mainnet-usdc" | "custom";

export interface CustomPaymentAssetConfig {
  chainId: number;
  name: string;
  symbol: string;
  address: string;
  decimals: number;
  eip712Name: string;
  eip712Version: string;
}

export interface NanoFetchConfig {
  $schema?: string;
  schemaVersion: 1;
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
    demoKey: {
      enabled: boolean;
      quotaLimit: number;
    };
    auth: {
      apiKey: { enabled: boolean };
      x402: { enabled: boolean; priceUsd: string };
      mpp: { enabled: boolean; priceUsd: string };
    };
    payments: {
      preset: PaymentPresetId;
      custom?: CustomPaymentAssetConfig;
      recipient?: string;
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
      verifierAddress?: string;
      selectors?: string[];
    };
  };
}

export interface ConfigValidationResult {
  valid: boolean;
  errors: string[];
  config?: NanoFetchConfig;
}

const HEX64_RE = /^[0-9a-f]{64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const VARIANT_ID_RE = /^[a-z][a-z0-9-]{1,28}$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const AWS_REGION_RE = /^[a-z]{2}(-[a-z]+)+-\d+$/;
const USD_PRICE_RE = /^\d+(?:\.\d{1,6})?$/;
const EVM_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const SELECTOR_RE = /^0x[0-9a-fA-F]{8}$/;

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
    errors.push(`${path}.${key}: value '${val}' does not match ${opts.pattern}`);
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
    errors.push(`${path}.${key}: value '${val}' does not match ${opts.pattern}`);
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
  if (typeof val !== "number" || !Number.isInteger(val)) {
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

export function validateConfig(raw: unknown): ConfigValidationResult {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return { valid: false, errors: ["root: configuration must be a JSON object"] };
  }

  checkAllowedKeys(
    raw,
    ["$schema", "schemaVersion", "variant", "tier", "feeds", "trust", "aws", "cloudflare", "gateway"],
    "root",
    errors,
  );

  if (raw.schemaVersion !== 1) {
    errors.push("root.schemaVersion: must be 1");
  }
  if (raw.$schema !== undefined && typeof raw.$schema !== "string") {
    errors.push("root.$schema: must be a string");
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
      checkAllowedKeys(raw.aws.fleet, ["enabled", "idleSeconds"], "aws.fleet", errors);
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
      ["corsOrigins", "allowInlinePolicies", "demoKey", "auth", "payments", "admin", "contracts"],
      "gateway",
      errors,
    );
    if (!Array.isArray(gw.corsOrigins) || !gw.corsOrigins.every((x) => typeof x === "string")) {
      errors.push("gateway.corsOrigins: must be an array of strings");
    }
    requireBool(gw, "allowInlinePolicies", "gateway", errors);

    if (!isRecord(gw.demoKey)) {
      errors.push("gateway.demoKey: must be an object");
    } else {
      checkAllowedKeys(gw.demoKey, ["enabled", "quotaLimit"], "gateway.demoKey", errors);
      requireBool(gw.demoKey, "enabled", "gateway.demoKey", errors);
      requireInt(gw.demoKey, "quotaLimit", "gateway.demoKey", errors, { min: 1 });
    }

    if (!isRecord(gw.auth)) {
      errors.push("gateway.auth: must be an object");
    } else {
      checkAllowedKeys(gw.auth, ["apiKey", "x402", "mpp"], "gateway.auth", errors);
      if (!isRecord(gw.auth.apiKey)) {
        errors.push("gateway.auth.apiKey: must be an object");
      } else {
        checkAllowedKeys(gw.auth.apiKey, ["enabled"], "gateway.auth.apiKey", errors);
        requireBool(gw.auth.apiKey, "enabled", "gateway.auth.apiKey", errors);
      }
      for (const proto of ["x402", "mpp"] as const) {
        const sub = gw.auth[proto];
        if (!isRecord(sub)) {
          errors.push(`gateway.auth.${proto}: must be an object`);
        } else {
          checkAllowedKeys(sub, ["enabled", "priceUsd"], `gateway.auth.${proto}`, errors);
          requireBool(sub, "enabled", `gateway.auth.${proto}`, errors);
          requireString(sub, "priceUsd", `gateway.auth.${proto}`, errors, { pattern: USD_PRICE_RE });
        }
      }
    }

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
          requireString(pay.custom, "symbol", "gateway.payments.custom", errors, { minLength: 1 });
          requireString(pay.custom, "address", "gateway.payments.custom", errors, { pattern: EVM_ADDR_RE });
          requireInt(pay.custom, "decimals", "gateway.payments.custom", errors, { min: 0, max: 18 });
          requireString(pay.custom, "eip712Name", "gateway.payments.custom", errors, { minLength: 1 });
          requireString(pay.custom, "eip712Version", "gateway.payments.custom", errors, { minLength: 1 });
        }
      }
      const recipient = optionalString(pay, "recipient", "gateway.payments", errors);
      if (recipient && !EVM_ADDR_RE.test(recipient)) {
        errors.push("gateway.payments.recipient: must be empty or a 0x-prefixed 40-hex EVM address");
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
        checkAllowedKeys(gw.contracts, ["chainId", "verifierAddress", "selectors"], "gateway.contracts", errors);
        if (gw.contracts.chainId !== undefined) {
          requireInt(gw.contracts, "chainId", "gateway.contracts", errors, { min: 1 });
        }
        const addr = optionalString(gw.contracts, "verifierAddress", "gateway.contracts", errors);
        if (addr && !EVM_ADDR_RE.test(addr)) {
          errors.push("gateway.contracts.verifierAddress: must be empty or a 0x-prefixed 40-hex EVM address");
        }
        if (gw.contracts.selectors !== undefined) {
          if (!Array.isArray(gw.contracts.selectors)) {
            errors.push("gateway.contracts.selectors: must be an array");
          } else {
            for (const [idx, sel] of gw.contracts.selectors.entries()) {
              if (typeof sel !== "string" || !SELECTOR_RE.test(sel)) {
                errors.push(`gateway.contracts.selectors[${idx}]: must match ^0x[0-9a-fA-F]{8}$`);
              }
            }
          }
        }
      }
    }
  }

  return errors.length === 0
    ? { valid: true, errors: [], config: raw as unknown as NanoFetchConfig }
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
  if (!result.valid || !result.config) {
    throw new Error(`Invalid ${configPath}:\n- ${result.errors.join("\n- ")}`);
  }
  return { path: configPath, config: result.config };
}

export function isValidStageName(stage: string): boolean {
  return /^[a-z][a-z0-9-]{0,31}$/.test(stage);
}
