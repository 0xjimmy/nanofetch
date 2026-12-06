import { Hono } from "hono";
import { cors } from "hono/cors";

import { VARIANT_CONFIG } from "../config/variant.generated.ts";
import type { PaymentGate } from "../payments/index.ts";
import { parseStrictJson } from "../protocol/index.ts";
import type { NitroTrustConfig } from "../protocol/index.ts";
import { ZK_EVIDENCE } from "../prover/zk.ts";
import type { BbProofs, ProverClient } from "../prover/index.ts";
import type { ServiceStore } from "../store/index.ts";
import type {
  GatewayRuntimeSettings,
  ObservationDetail,
  PurchaseRecord, ServiceHealthResponse,
  VariantBrandInfo,
} from "../types.ts";
import { llmsText, openApiDocument } from "./discovery.ts";
import type { ObservationQueue } from "./observation-work.ts";
import { buildDefaultRuntimeSettings, resolveActiveRuntime } from "./runtime-config.ts";
import { registerArchiveRoutes } from "./routes/archive.ts";
import { registerCacheRoute } from "./routes/cache.ts";
import { registerHealthRoute } from "./routes/health.ts";
import { registerJobRoute } from "./routes/jobs.ts";
import { registerObserveRoute } from "./routes/observe.ts";
import { registerPoliciesRoute } from "./routes/policies.ts";
import { registerVerifyRoute } from "./routes/verify.ts";

export const JOB_HEADER = "X-NanoFetch-Job-Id";
export const DEFAULT_PRICING = { [ZK_EVIDENCE]: "0.01" };
const MAX_INPUT_BYTES = 128 * 1024;

export type ClaimPurchaseOptions = {
  staleBeforeMs?: number;
  reclaimReserved?: boolean;
};

type ClaimPurchase = (purchase: PurchaseRecord, options?: ClaimPurchaseOptions) => Promise<boolean>;

export interface GatewayOptions {
  store: ServiceStore;
  prover: ProverClient;
  proofs: BbProofs;
  paymentGate?: PaymentGate;
  mppSecretKey?: string;
  runtimeDefaults?: GatewayRuntimeSettings;
  brand?: VariantBrandInfo;
  sandbox?: boolean;
  adminAuthEnabled?: boolean;
  queue?: ObservationQueue;
  pricing?: typeof DEFAULT_PRICING;
  runtime: ServiceHealthResponse["runtime"];
  contracts?: NonNullable<ServiceHealthResponse["contracts"]>;
  nitroTrust?: NitroTrustConfig;
  corsOrigins?: string | string[];
  defaultChallenge?: string;
  nowMs?: () => number;
  maxObservationAgeMs?: number;
  maxClockSkewMs?: number;
  claimPurchase?: ClaimPurchase;
  recordSettledPurchase?: (purchase: PurchaseRecord, detail: ObservationDetail) => Promise<void>;
  saveObservationReceipt?: (detail: ObservationDetail) => Promise<void>;
  registerExtraRoutes?: (app: Hono, deps: GatewayDependencies) => void;
}

export interface GatewayDependencies extends GatewayOptions {
  pricing: typeof DEFAULT_PRICING;
  runtimeDefaults?: GatewayRuntimeSettings;
  brand?: VariantBrandInfo;
  claimPurchase: ClaimPurchase;
  getActiveRuntime?: () => Promise<{ settings: GatewayRuntimeSettings; paymentGate?: PaymentGate }>;
}

export async function getDepsRuntime(deps: GatewayDependencies): Promise<{ settings: GatewayRuntimeSettings; paymentGate?: PaymentGate }> {
  if (deps.getActiveRuntime) return deps.getActiveRuntime();
  const defaults = deps.runtimeDefaults ?? buildDefaultRuntimeSettings({
    priceZkUsd: deps.pricing[ZK_EVIDENCE],
    ...(deps.paymentGate ? { paymentNetwork: deps.paymentGate.network } : {}),
  });
  return resolveActiveRuntime({
    store: deps.store,
    defaults,
    ...(deps.paymentGate ? { staticPaymentGate: deps.paymentGate } : {}),
    ...(deps.mppSecretKey ? { mppSecretKey: deps.mppSecretKey } : {}),
  });
}

export function getDepsBrand(deps: GatewayDependencies): VariantBrandInfo {
  return deps.brand ?? {
    id: VARIANT_CONFIG.variant.id,
    name: VARIANT_CONFIG.variant.name,
    shortMark: VARIANT_CONFIG.variant.shortMark,
    tagline: VARIANT_CONFIG.variant.tagline,
    description: VARIANT_CONFIG.variant.description,
    defaultFeed: VARIANT_CONFIG.defaultFeed,
  };
}

export function createApp(options: GatewayOptions): Hono {
  const claims = new Set<string>();
  const pricing = { ...DEFAULT_PRICING, ...options.pricing };
  const runtimeDefaults = options.runtimeDefaults ?? buildDefaultRuntimeSettings({
    priceZkUsd: pricing[ZK_EVIDENCE],
    ...(options.paymentGate ? { paymentNetwork: options.paymentGate.network } : {}),
  });
  const brand: VariantBrandInfo = options.brand ?? {
    id: VARIANT_CONFIG.variant.id,
    name: VARIANT_CONFIG.variant.name,
    shortMark: VARIANT_CONFIG.variant.shortMark,
    tagline: VARIANT_CONFIG.variant.tagline,
    description: VARIANT_CONFIG.variant.description,
    defaultFeed: VARIANT_CONFIG.defaultFeed,
  };
  const deps: GatewayDependencies = {
    ...options,
    pricing,
    runtimeDefaults,
    brand,
    getActiveRuntime: () => resolveActiveRuntime({
      store: options.store,
      defaults: runtimeDefaults,
      ...(options.paymentGate ? { staticPaymentGate: options.paymentGate } : {}),
      ...(options.mppSecretKey ? { mppSecretKey: options.mppSecretKey } : {}),
    }),
    claimPurchase: options.claimPurchase ?? (async (purchase, claimOptions) => {
      if (claims.has(purchase.purchaseId)) return false;
      claims.add(purchase.purchaseId);
      try {
        const existing = await options.store.getPurchase(purchase.purchaseId);
        const reclaimable = existing === null
          || existing.status === "failed"
          || (existing.status === "reserved" && (
            claimOptions?.reclaimReserved === true
            || (claimOptions?.staleBeforeMs !== undefined && existing.createdAtMs <= claimOptions.staleBeforeMs)
          ));
        if (!reclaimable) return false;
        await options.store.upsertPurchase(purchase);
        return true;
      } finally {
        claims.delete(purchase.purchaseId);
      }
    }),
  };
  const app = new Hono();
  app.use("/v1/*", cors({
    origin: options.corsOrigins ?? "*",
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "X-API-Key", "PAYMENT-SIGNATURE"],
    exposeHeaders: [
      "WWW-Authenticate", "Payment-Receipt", "PAYMENT-REQUIRED", "PAYMENT-RESPONSE",
      JOB_HEADER, "X-RateLimit-Remaining", "X-RateLimit-Limit", "Retry-After",
    ],
  }));
  app.use("/openapi.json", cors({ origin: options.corsOrigins ?? "*", allowMethods: ["GET", "OPTIONS"] }));
  app.use("/llms.txt", cors({ origin: options.corsOrigins ?? "*", allowMethods: ["GET", "OPTIONS"] }));
  registerHealthRoute(app, deps);
  registerPoliciesRoute(app, deps);
  registerObserveRoute(app, deps);
  registerJobRoute(app, deps);
  registerArchiveRoutes(app, deps);
  registerCacheRoute(app, deps);
  registerVerifyRoute(app, deps);
  options.registerExtraRoutes?.(app, deps);
  app.get("/openapi.json", async (c) => {
    const { settings } = await getDepsRuntime(deps);
    return c.json(openApiDocument(deps.pricing, { brand: getDepsBrand(deps), settings }));
  });
  app.get("/llms.txt", async (c) => {
    const { settings } = await getDepsRuntime(deps);
    return c.text(llmsText(deps.pricing, new URL(c.req.url).origin, { brand: getDepsBrand(deps), settings }));
  });
  app.onError(() => Response.json({
    stage: "gateway",
    code: "internal_error",
    message: "The gateway could not complete the request.",
  }, { status: 500 }));
  return app;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function readJsonBody(
  request: Request,
  parseOptions?: { integerTokensOnly?: boolean },
  limit = MAX_INPUT_BYTES,
): Promise<{ raw: string; value: unknown }> {
  if (!request.body) throw new Error("The request body must contain JSON.");
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let raw = "";
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      size += next.value.byteLength;
      if (size > limit) throw new Error("The request body exceeds the size limit.");
      raw += decoder.decode(next.value, { stream: true });
    }
    raw += decoder.decode();
  } catch (error) {
    // Some runtimes wait for the other tee branch before cancel() resolves.
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  return { raw, value: parseStrictJson(raw, parseOptions) };
}

export const isHash = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
