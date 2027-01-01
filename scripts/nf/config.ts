import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import schema from "../../nanofetch.config.schema.json" with { type: "json" };
import { getAddress, isAddress, zeroAddress, type Address, type Hash } from "viem";
import { parseAccess, parseStrictJson, type AccessMethods, type PublicAccess } from "@nanofetch/sdk";
import {
  validStellarRails, type GatewayConfig, type GatewayLimits, type GatewayPaymentConfig, type PaymentPresetId,
} from "../../packages/service/src/cloudflare/config.ts";
import { findRepoRoot } from "./exec.ts";

export type { GatewayConfig, GatewayLimits, GatewayPaymentConfig, PaymentPresetId };
export type DeploymentTier = "sandbox" | "hosted";

export interface CustomPaymentAssetConfig {
  chainId: number;
  name: string;
  symbol: string;
  address: Address;
  decimals: number;
  eip712Name: string;
  eip712Version: string;
}

type PaymentNetwork = Omit<GatewayPaymentConfig, "extraRails" | "recipient" | "realm" | "facilitatorUrl" | "rpcUrl">;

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
    collector: {
      provider: "nitro";
      image: Hash;
      sessionTtlSeconds: number;
      architecture: "arm64" | "x86_64";
      parent: Hash;
    };
    verifier: { manifest: Hash; directory: string; releaseAuthority: Hash };
    prover: {
      runner: "gnark-cpu" | "gnark-icicle";
      instanceType: string;
      market: "spot" | "on-demand";
      onDemandFallback?: boolean;
    };
    autoRegister?: string[];
    publisher?: string;
    renewBeforeSeconds?: number;
  };
  tracked: GatewayConfig["tracked"];
  variant: {
    id: string;
    name: string;
    shortMark: string;
    tagline: string;
    description?: string;
    themeColor?: string;
  };
  tier: DeploymentTier;
  trust: {
    ca: {
      date: string;
      sha256: string;
      additionalTrustedHashes?: string[];
      windows: Record<string, { activeFromMs: number; retireAtMs: number; distrustFromMs: number }>;
    };
  };
  aws: {
    region: string;
    instanceType: string;
    enclaveCpus: number;
    enclaveMemoryMib: number;
    market: "spot" | "on-demand";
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
    limits: GatewayLimits;
    approvedSources: Hash[];
    access: {
      api?: AccessMethods["api"];
      x402?: ConfigPrices;
      mpp?: ConfigPrices;
    };
    payments: {
      preset: PaymentPresetId;
      custom?: CustomPaymentAssetConfig;
      extraRails?: GatewayPaymentConfig["extraRails"];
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
  };
}

export type ConfigValidationResult =
  | { valid: true; errors: []; config: NanoFetchConfig }
  | { valid: false; errors: string[] };

const validateShape = new Ajv2020({ ownProperties: true, formats: { uri: URL.canParse.bind(URL) } })
  .compile<NanoFetchConfig>(schema);

function validRecipient(value: unknown): value is Address | "" {
  return value === "" || (typeof value === "string" && isAddress(value, { strict: false }) && value !== zeroAddress);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
    limits: config.deployment ? {
      ...gateway.limits,
      timeoutMs: Math.min(24000, gateway.limits.timeoutMs ?? 30000),
      maxRequestDurationMs: Math.min(24000, gateway.limits.maxRequestDurationMs ?? 30000),
    } : gateway.limits,
    approvedSources: gateway.approvedSources,
    tracked,
    access: accessTerms(gateway.access, network, recipient),
    payments: {
      ...network, recipient,
      ...(payments.extraRails && { extraRails: payments.extraRails }),
      realm: overrides.realm ?? payments.realm ?? config.variant.id,
      facilitatorUrl: overrides.facilitatorUrl ?? payments.facilitatorUrl,
      rpcUrl: overrides.rpcUrl ?? payments.rpcUrl ?? "",
    },
    collectorUrl,
  };
}

export function validateConfig(raw: unknown): ConfigValidationResult {
  if (!validateShape(raw)) {
    const errors = validateShape.errors?.map(e => (e.instancePath || "root") + " " + e.message);
    return { valid: false, errors: errors ?? ["Invalid configuration."] };
  }
  const errors: string[] = [];
  const { gateway, trust: { ca }, tracked, deployment } = raw;
  for (const hash of [ca.sha256, ...(ca.additionalTrustedHashes ?? [])]) {
    if (!Object.hasOwn(ca.windows, hash)) errors.push("Missing CA acceptance interval.");
  }
  if (gateway.payments.extraRails && !validStellarRails(gateway.payments.extraRails, gateway.payments.preset)) {
    errors.push("Invalid gateway.payments.extraRails. Use one rail per Stellar network with a Base USDC preset.");
  }
  const approved = new Set(gateway.approvedSources);
  for (const entry of tracked) {
    if (!approved.delete(entry.policyHash)) errors.push("Unapproved or duplicate tracked policy.");
  }
  const { timeoutMs, maxRequestDurationMs } = gateway.limits;
  if (timeoutMs && maxRequestDurationMs && timeoutMs > maxRequestDurationMs) {
    errors.push("gateway.limits.timeoutMs exceeds maxRequestDurationMs");
  }
  try {
    publicAccess(raw);
  } catch {
    errors.push("gateway.access: invalid quota, method or price");
  }
  if (deployment) {
    validatePlacement(raw, deployment, errors);
    if (deployment.autoRegister?.some(target => !validRegistry(target))) errors.push("Invalid registry target.");
  }
  if (errors.length) return { valid: false, errors };
  const config = structuredClone(raw);
  config.aws.market ??= "spot";
  return { valid: true, errors: [], config };
}

export function resolveConfigPath(explicitPath?: string): string {
  const root = findRepoRoot();
  const rel = explicitPath ?? process.env["NANOFETCH_CONFIG"] ?? "nanofetch.config.json";
  return resolve(root, rel);
}

export function loadConfig(explicitPath?: string): { path: string; config: NanoFetchConfig } {
  const configPath = resolveConfigPath(explicitPath);
  const parsed = parseStrictJson(readFileSync(configPath));
  const result = validateConfig(parsed);
  if (!result.valid) {
    throw new Error(`Invalid ${configPath}:\n- ${result.errors.join("\n- ")}`);
  }
  return { path: configPath, config: result.config };
}

export function isValidStageName(stage: string): boolean {
  return /^[a-z][a-z0-9-]{0,31}$/.test(stage);
}

const COLLECTOR_TYPE = /^(c6g|c7g|c8g|c8a|c6i|c7i|m6i)\.(large|xlarge|2xlarge|4xlarge|8xlarge)$/;

export function instanceVcpus(type: string): number {
  const size = type.split(".")[1];
  return size === "large" ? 2 : 4 * (parseInt(size ?? "", 10) || 1);
}

function validRegistry(target: string): boolean {
  if (/^evm:[1-9][0-9]*:0x[0-9a-f]{40}$/.test(target)) return !target.endsWith(zeroAddress);
  const match = /^solana:[a-z0-9][a-z0-9-]*:([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(target);
  if (!match) return false;
  // Each leading '1' encodes one zero byte. The full program ID must occupy 32 bytes.
  const program = match[1]!;
  let value = 0n;
  for (const char of program) {
    value = value * 58n + BigInt("123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz".indexOf(char));
  }
  const leading = program.match(/^1*/)![0].length;
  return leading + (value ? Math.ceil(value.toString(16).length / 2) : 0) === 32;
}

function validatePlacement(cfg: NanoFetchConfig, deployment: NonNullable<NanoFetchConfig["deployment"]>, errors: string[]) {
  const { collector, renewBeforeSeconds = 900 } = deployment;
  const { instanceType, enclaveCpus, enclaveMemoryMib } = cfg.aws;
  const family = COLLECTOR_TYPE.exec(instanceType)?.[1];
  const threads = family?.endsWith("i") ? 2 : 1;
  const cpus = instanceVcpus(instanceType);
  const memory = cpus * (family === "m6i" ? 4096 : 2048);
  if (!family || collector.architecture !== (family.endsWith("g") ? "arm64" : "x86_64") ||
      enclaveCpus % threads !== 0 || enclaveCpus > cpus - threads) {
    errors.push("Choose a compatible Nitro instance and reserve at least one complete core for the parent.");
  }
  if (enclaveMemoryMib > memory - 1024) errors.push("Leave 1 GiB for the parent.");
  const margin = cfg.gateway.deadlineSeconds + Math.ceil(cfg.gateway.maxFutureSkewMs / 1000);
  if (renewBeforeSeconds <= margin || collector.sessionTtlSeconds - renewBeforeSeconds <= margin) {
    errors.push("Leave time for a complete request and clock skew before and after the renewal threshold.");
  }
}

export function requireDeployment(cfg: NanoFetchConfig) {
  const parsed = validateConfig(cfg);
  if (!parsed.valid) throw new Error(parsed.errors.join(" "));
  const deployment = parsed.config.deployment;
  if (!deployment) throw new Error("Configure a Nitro deployment.");
  const { prover } = deployment;
  return {
    ...deployment,
    prover: { ...prover, onDemandFallback: prover.onDemandFallback ?? (prover.market === "spot") },
    autoRegister: deployment.autoRegister ?? [],
    renewBeforeSeconds: deployment.renewBeforeSeconds ?? 900,
  };
}

export function validateDeploymentStage(cfg: NanoFetchConfig, stage: string, tier = cfg.tier, env = process.env) {
  if (!isValidStageName(stage)) throw new Error("Invalid stage name.");
  if (tier !== "hosted" && tier !== "sandbox") throw new Error("Invalid deployment tier.");
  if (env.NANOFETCH_ALLOWED_CIDR || env.NANOFETCH_HOST_MARKET || env.NANOFETCH_COLLECTOR_URL) {
    throw new Error("Remove ingress, market and collector overrides.");
  }
  if (cfg.deployment && (tier !== "hosted" || env.NANOFETCH_DOMAIN)) {
    throw new Error("Use the hosted tier without a domain override for Nitro.");
  }
}
