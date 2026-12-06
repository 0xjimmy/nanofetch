import { Hono } from "hono";
import { cors } from "hono/cors";

import type { PaymentGate } from "../payments/index.ts";
import { parseStrictJson } from "../protocol/index.ts";
import type { NitroTrustConfig } from "../protocol/index.ts";
import { ZK_EVIDENCE } from "../prover/zk.ts";
import type { BbProofs, ProverClient } from "../prover/index.ts";
import type { ServiceStore } from "../store/index.ts";
import type {
  ObservationDetail,
  PurchaseRecord, ServiceHealthResponse,
} from "../types.ts";
import { llmsText, openApiDocument } from "./discovery.ts";
import type { ObservationQueue } from "./observation-work.ts";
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
}

export interface GatewayDependencies extends GatewayOptions {
  pricing: typeof DEFAULT_PRICING;
  claimPurchase: ClaimPurchase;
}

export function createApp(options: GatewayOptions): Hono {
  const claims = new Set<string>();
  const deps: GatewayDependencies = {
    ...options,
    pricing: { ...DEFAULT_PRICING, ...options.pricing },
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
  app.use("*", cors({
    origin: options.corsOrigins ?? "*",
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "X-API-Key", "PAYMENT-SIGNATURE"],
    exposeHeaders: [
      "WWW-Authenticate", "Payment-Receipt", "PAYMENT-REQUIRED", "PAYMENT-RESPONSE",
      JOB_HEADER, "X-RateLimit-Remaining", "X-RateLimit-Limit", "Retry-After",
    ],
  }));
  registerHealthRoute(app, deps);
  registerPoliciesRoute(app, deps);
  registerObserveRoute(app, deps);
  registerJobRoute(app, deps);
  registerArchiveRoutes(app, deps);
  registerCacheRoute(app, deps);
  registerVerifyRoute(app, deps);
  app.get("/openapi.json", (c) => c.json(openApiDocument(deps.pricing)));
  app.get("/llms.txt", (c) => c.text(llmsText(deps.pricing, new URL(c.req.url).origin)));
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
