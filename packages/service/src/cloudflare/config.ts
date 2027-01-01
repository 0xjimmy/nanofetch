import { getAddress, isAddress, zeroAddress, type Address, type Hash } from "viem";
import type { D1Database, DurableObjectNamespace, KVNamespace, R2Bucket } from "@cloudflare/workers-types";
import { parseStrictJson, parseAccess, type PublicAccess } from "@nanofetch/sdk";

export type PaymentPresetId = "base-sepolia-usdc" | "base-mainnet-usdc" | "custom";

export interface StellarX402Rail {
  network: "stellar:testnet" | "stellar:pubnet";
  asset: string;
  recipient: string;
  facilitatorUrl: string;
  amount?: string;
  areFeesSponsored?: boolean;
  bearerTokenEnv?: string;
}

export function validStellarRails(rails: StellarX402Rail[], preset: PaymentPresetId) {
  if (!Array.isArray(rails) || (rails.length && preset === "custom")) return false;
  const networks = new Set<string>();
  for (const rail of rails) {
    if (!rail || (rail.network !== "stellar:testnet" && rail.network !== "stellar:pubnet") ||
        networks.has(rail.network) || typeof rail.asset !== "string" || !/^C[A-Z2-7]{55}$/.test(rail.asset) ||
        typeof rail.recipient !== "string" || !/^[GC][A-Z2-7]{55}$/.test(rail.recipient) ||
        (rail.amount !== undefined && (typeof rail.amount !== "string" || !/^[1-9][0-9]*$/.test(rail.amount))) ||
        (rail.areFeesSponsored !== undefined && typeof rail.areFeesSponsored !== "boolean") ||
        (rail.bearerTokenEnv !== undefined && (typeof rail.bearerTokenEnv !== "string" ||
          !/^X402_[A-Z0-9_]+$/.test(rail.bearerTokenEnv))) ||
        typeof rail.facilitatorUrl !== "string" || !URL.canParse(rail.facilitatorUrl)) return false;
    const url = new URL(rail.facilitatorUrl);
    if (url.username || url.password || url.search || url.hash ||
        (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1"))) return false;
    networks.add(rail.network);
  }
  return true;
}

export interface GatewayPaymentConfig {
  extraRails?: StellarX402Rail[];
  preset: PaymentPresetId;
  chainId: number;
  network: `eip155:${number}`;
  name: string;
  asset: string;
  tokenAddress: Address;
  decimals: number;
  eip712Name: string;
  eip712Version: string;
  recipient: Address | "";
  realm: string;
  facilitatorUrl: string;
  rpcUrl: string;
}

export interface GatewayLimits {
  maxPolicyBytes?: number;
  maxPostBytes?: number;
  maxPayloadBytes?: number;
  maxHeaderBytes?: number;
  maxBodyBytes?: number;
  timeoutMs?: number;
  maxRequestDurationMs?: number;
  maxJsonDepth?: number;
  maxExpressionDepth?: number;
  maxSteps?: number;
  maxArrayBytes?: number;
}

export interface PoolConfig {
  manifestDigest: Hash;
  deploymentId: Hash;
  releaseTag: Hash;
  caHash: Hash;
  ttlSeconds: number;
  renewBeforeSeconds: number;
  market: "spot" | "on-demand";
  onDemandFallback: boolean;
  fleetUrl: string;
  sharingGroup: string;
}

export function readPoolConfig(raw: string): PoolConfig {
  const input = parseStrictJson(raw);
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid pool.");
  const pool = input as Partial<PoolConfig>;
  const { ttlSeconds, renewBeforeSeconds, market, fleetUrl, sharingGroup, onDemandFallback = true } = pool;
  function digest(value: unknown): Hash {
    if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/.test(value)) throw new Error("Invalid pool digest.");
    return value as Hash;
  }
  if (typeof ttlSeconds !== "number" || !Number.isSafeInteger(ttlSeconds) || ttlSeconds > 86400 ||
      typeof renewBeforeSeconds !== "number" || !Number.isSafeInteger(renewBeforeSeconds) ||
      renewBeforeSeconds <= 0 || renewBeforeSeconds >= ttlSeconds ||
      (market !== "spot" && market !== "on-demand") || typeof onDemandFallback !== "boolean" ||
      typeof fleetUrl !== "string" || !fleetUrl || typeof sharingGroup !== "string" || !sharingGroup.trim() ||
      sharingGroup.length > 256) throw new Error("Invalid pool settings.");
  return {
    manifestDigest: digest(pool.manifestDigest), deploymentId: digest(pool.deploymentId),
    releaseTag: digest(pool.releaseTag), caHash: digest(pool.caHash),
    ttlSeconds, renewBeforeSeconds, market, onDemandFallback, fleetUrl, sharingGroup,
  };
}

export interface GatewayConfig {
  pool?: PoolConfig;
  deployment: string;
  corsOrigins: string[];
  allowInlinePolicies: boolean;
  policyCacheTtlSeconds: number;
  previewCacheTtlSeconds: number;
  maxLiveAgeSeconds: number;
  maxFutureSkewMs: number;
  deadlineSeconds: number;
  limits: GatewayLimits;
  approvedSources: Hash[];
  tracked: { policyHash: Hash; intervalSeconds?: number }[];
  access: PublicAccess;
  payments: GatewayPaymentConfig;
  collectorUrl: string;
}

export interface WorkerEnv {
  SERVICE_DB: D1Database;
  EVIDENCE_BUCKET: R2Bucket;
  PREVIEW_CACHE: KVNamespace;
  POOL_COORDINATOR: DurableObjectNamespace;
  NANOFETCH_GATEWAY_CONFIG?: unknown;
  NANOFETCH_GATEWAY_CONFIG_PARTS?: string;
  [key: `NANOFETCH_GATEWAY_CONFIG_PART_${number}`]: string | undefined;
  MPP_SECRET_KEY?: string;
  NANOFETCH_COLLECTOR_TOKEN?: string;
  NANOFETCH_FLEET_TOKEN?: string;
  NANOFETCH_POOL_CONFIG?: string;
}

export function readGatewayConfigEnv(
  env: Pick<
    WorkerEnv,
    "NANOFETCH_GATEWAY_CONFIG" | "NANOFETCH_GATEWAY_CONFIG_PARTS" | `NANOFETCH_GATEWAY_CONFIG_PART_${number}` | "NANOFETCH_POOL_CONFIG"
  >,
): GatewayConfig {
  if (env.NANOFETCH_GATEWAY_CONFIG !== undefined) {
    return readGatewayConfig(env.NANOFETCH_GATEWAY_CONFIG, env.NANOFETCH_POOL_CONFIG);
  }
  const count = Number(env.NANOFETCH_GATEWAY_CONFIG_PARTS);
  if (!Number.isSafeInteger(count) || count < 1 || count > 24) {
    throw new Error("Missing NANOFETCH_GATEWAY_CONFIG binding.");
  }
  let encoded = "";
  for (let i = 0; i < count; i++) {
    const part = env[`NANOFETCH_GATEWAY_CONFIG_PART_${i}`];
    if (typeof part !== "string" || !part) {
      throw new Error("Missing NANOFETCH_GATEWAY_CONFIG binding.");
    }
    encoded += part;
  }
  const raw = new TextDecoder().decode(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)));
  return readGatewayConfig(raw, env.NANOFETCH_POOL_CONFIG);
}

export function readGatewayConfig(raw: unknown, pool?: string): GatewayConfig {
  const input = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Missing NANOFETCH_GATEWAY_CONFIG binding.");
  }
  const cfg = input as Partial<GatewayConfig>;
  if (typeof cfg.deployment !== "string" || !cfg.deployment.trim()) {
    throw new Error("Invalid gateway deployment name.");
  }
  const access = parseAccess(cfg.access);
  if (!cfg.payments || typeof cfg.payments !== "object" || Array.isArray(cfg.payments)) {
    throw new Error("Missing gateway payment configuration.");
  }
  const pay = cfg.payments as Partial<GatewayPaymentConfig>;
  if ((pay.preset !== "base-sepolia-usdc" && pay.preset !== "base-mainnet-usdc" && pay.preset !== "custom") ||
      typeof pay.chainId !== "number" || !Number.isSafeInteger(pay.chainId) || pay.chainId < 1 ||
      pay.network !== `eip155:${pay.chainId}` || typeof pay.asset !== "string" || !pay.asset.trim() ||
      typeof pay.tokenAddress !== "string" || !isAddress(pay.tokenAddress, { strict: false }) || pay.tokenAddress === zeroAddress ||
      typeof pay.decimals !== "number" || !Number.isSafeInteger(pay.decimals) || pay.decimals < 0 || pay.decimals > 18 ||
      typeof pay.eip712Name !== "string" || !pay.eip712Name || typeof pay.eip712Version !== "string" || !pay.eip712Version ||
      (pay.extraRails !== undefined && !validStellarRails(pay.extraRails, pay.preset)) ||
      typeof pay.facilitatorUrl !== "string" ||
      (pay.recipient !== undefined && pay.recipient !== "" && (!isAddress(pay.recipient, { strict: false }) || pay.recipient === zeroAddress))) {
    throw new Error("Invalid gateway payment configuration.");
  }
  const payments: GatewayPaymentConfig = {
    preset: pay.preset,
    ...(pay.extraRails && { extraRails: pay.extraRails }),
    chainId: pay.chainId,
    network: pay.network,
    name: typeof pay.name === "string" && pay.name ? pay.name : pay.network,
    asset: pay.asset,
    tokenAddress: getAddress(pay.tokenAddress),
    decimals: pay.decimals,
    eip712Name: pay.eip712Name,
    eip712Version: pay.eip712Version,
    recipient: pay.recipient ? getAddress(pay.recipient) : "",
    realm: typeof pay.realm === "string" ? pay.realm : cfg.deployment,
    facilitatorUrl: pay.facilitatorUrl,
    rpcUrl: typeof pay.rpcUrl === "string" ? pay.rpcUrl : "",
  };
  return {
    ...(pool !== undefined && { pool: readPoolConfig(pool) }),
    deployment: cfg.deployment,
    corsOrigins: Array.isArray(cfg.corsOrigins) ? cfg.corsOrigins : [],
    allowInlinePolicies: cfg.allowInlinePolicies !== false,
    policyCacheTtlSeconds: typeof cfg.policyCacheTtlSeconds === "number" ? cfg.policyCacheTtlSeconds : 3600,
    previewCacheTtlSeconds: typeof cfg.previewCacheTtlSeconds === "number" ? cfg.previewCacheTtlSeconds : 21600,
    maxLiveAgeSeconds: typeof cfg.maxLiveAgeSeconds === "number" ? cfg.maxLiveAgeSeconds : 60,
    maxFutureSkewMs: typeof cfg.maxFutureSkewMs === "number" ? cfg.maxFutureSkewMs : 1000,
    deadlineSeconds: typeof cfg.deadlineSeconds === "number" ? cfg.deadlineSeconds : 90,
    limits: cfg.limits && typeof cfg.limits === "object" ? cfg.limits : {},
    approvedSources: Array.isArray(cfg.approvedSources) ? cfg.approvedSources : [],
    tracked: Array.isArray(cfg.tracked) ? cfg.tracked : [],
    access,
    payments,
    collectorUrl: typeof cfg.collectorUrl === "string" ? cfg.collectorUrl.trim() : "",
  };
}
