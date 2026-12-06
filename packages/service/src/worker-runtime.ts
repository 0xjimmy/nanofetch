import type { D1Database, DurableObjectNamespace, ExecutionContext, R2Bucket, SendEmail } from "@cloudflare/workers-types";
import { isAddress } from "viem";

import { createD1AuthAdapter } from "./auth/adapter.ts";
import type { AdminAuthOptions } from "./auth/config.ts";
import { VARIANT_CONFIG } from "./config/variant.generated.ts";
import { createApp, DEFAULT_PRICING } from "./gateway/index.ts";
import type { GatewayDependencies } from "./gateway/app.ts";
import { registerAdminAndAuthRoutes } from "./gateway/routes/admin.ts";
import { buildDefaultRuntimeSettings } from "./gateway/runtime-config.ts";
import type { NitroFleet } from "./fleet/object.ts";
import { createPaymentGate } from "./payments/index.ts";
import { parseNitroTrustEnv, sha256Hex } from "./protocol/index.ts";
import { HttpProverClient, ZK_EVIDENCE, httpBbProofs } from "./prover/index.ts";
import { D1R2Store } from "./store/index.ts";

export interface WorkerBindings {
  ASSETS?: { fetch(request: Request): Promise<Response> };
  ADMIN_EMAIL?: SendEmail;
  NITRO_FLEET?: DurableObjectNamespace<NitroFleet>;
  NANOFETCH_FLEET_CONTROL_URL?: string;
  NANOFETCH_FLEET_CONTROL_TOKEN?: string;
  FleetControlToken?: string;
  NANOFETCH_FLEET_IDLE_SECONDS?: string;
  NANOFETCH_PROVER_ACCESS_CLIENT_ID?: string;
  NANOFETCH_PROVER_ACCESS_CLIENT_SECRET?: string;
  ProverAccessClientSecret?: string;
  SERVICE_DB?: D1Database;
  EVIDENCE_BUCKET?: R2Bucket;
  ServiceDb?: D1Database;
  EvidenceBucket?: R2Bucket;
  MppSecretKey?: string;
  MPP_SECRET_KEY?: string;
  AuthSecret?: string;
  AUTH_SECRET?: string;
  AuthResendKey?: string;
  AUTH_RESEND_KEY?: string;
  AdminApiToken?: string;
  ADMIN_API_TOKEN?: string;
  ADMIN_EMAILS?: string;
  AUTH_EMAIL_FROM?: string;
  AUTH_URL?: string;
  CORS_ORIGINS?: string;
  DEMO_API_KEY_QUOTA?: string;
  NANOFETCH_PROVER_URL?: string;
  ProverToken?: string;
  NANOFETCH_PROVER_TOKEN?: string;
  BbVerifierToken?: string;
  NANOFETCH_BB_VERIFIER_URL?: string;
  NANOFETCH_BB_VERIFIER_TOKEN?: string;
  NANOFETCH_BB_OBSERVATION_VK_SHA256?: string;
  NANOFETCH_BB_CHAIN_VK_SHA256?: string;
  DemoApiKey?: string;
  DEMO_API_KEY?: string;
  MPP_RECIPIENT?: string;
  MPP_REALM?: string;
  X402_FACILITATOR_URL?: string;
  PRICE_ZK_USD?: string;
  VERIFIER_CONTRACT_ADDRESS?: string;
  VERIFIER_CHAIN_ID?: string;
  PAYMENT_RPC_URL?: string;
  NITRO_ROOT_PEM?: string;
  NITRO_EXPECTED_PCRS?: string;
  TRUSTED_CA_HASHES?: string;
}

const seededDemoKeyHashes = new Set<string>();

export function configured(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() && value.trim() !== "unset" ? value.trim() : undefined;
}

function linked(res: object | undefined, name: string): unknown {
  try {
    return res ? Reflect.get(res, name) : undefined;
  } catch {
    return undefined;
  }
}

function linkedSecret(res: object | undefined, name: string): string | undefined {
  const value = linked(res, name);
  return configured(value && typeof value === "object" ? Reflect.get(value, "value") : value);
}

function isD1(value: unknown): value is D1Database {
  return !!value && typeof value === "object" && "prepare" in value && typeof value.prepare === "function";
}

function isR2(value: unknown): value is R2Bucket {
  return !!value && typeof value === "object" && "get" in value && typeof value.get === "function" &&
    "put" in value && typeof value.put === "function";
}

async function linkedResources() {
  // Resource is a proxy. Do not return it directly from an async function.
  return { resources: (await import("sst/resource").catch(() => undefined))?.Resource };
}

export async function fleetToken(env: WorkerBindings): Promise<string | undefined> {
  const { resources } = await linkedResources();
  return linkedSecret(resources, "FleetControlToken") ?? configured(env.FleetControlToken)
    ?? configured(env.NANOFETCH_FLEET_CONTROL_TOKEN);
}

export async function gatewayDependencies(env: WorkerBindings): Promise<GatewayDependencies | null> {
  const { resources } = await linkedResources();
  const linkedDb = linked(resources, "ServiceDb");
  const linkedBucket = linked(resources, "EvidenceBucket");
  const db = isD1(linkedDb) ? linkedDb : env.ServiceDb ?? env.SERVICE_DB;
  const bucket = isR2(linkedBucket) ? linkedBucket : env.EvidenceBucket ?? env.EVIDENCE_BUCKET;
  if (!db || !bucket) return null;
  const store = new D1R2Store(db, bucket);
  const demoKey = linkedSecret(resources, "DemoApiKey") ?? configured(env.DemoApiKey) ?? configured(env.DEMO_API_KEY);
  const demoQuotaRaw = Number(configured(env.DEMO_API_KEY_QUOTA) ?? String(VARIANT_CONFIG.defaults.demoKeyQuotaLimit));
  const demoQuota = Number.isSafeInteger(demoQuotaRaw) && demoQuotaRaw > 0 ? demoQuotaRaw : 100;
  if (demoKey) {
    const keyHash = await sha256Hex(demoKey);
    if (!seededDemoKeyHashes.has(keyHash)) {
      await store.seedApiKey({
        keyHash, label: "Demo", quotaLimit: demoQuota, quotaUsed: 0,
        disabled: false, createdAtMs: Date.now(),
      });
      seededDemoKeyHashes.add(keyHash);
    }
  }

  const secretKey = linkedSecret(resources, "MppSecretKey") ??
    configured(env.MppSecretKey) ?? configured(env.MPP_SECRET_KEY);
  const recipient = configured(env.MPP_RECIPIENT);
  const facilitatorUrl = configured(env.X402_FACILITATOR_URL);
  const rpcUrl = configured(env.PAYMENT_RPC_URL);
  if (recipient && !isAddress(recipient)) throw new Error("Invalid MPP recipient.");
  const paymentGate = secretKey && recipient && isAddress(recipient) ? createPaymentGate({
    recipient, secretKey, realm: configured(env.MPP_REALM) ?? VARIANT_CONFIG.variant.id,
    ...(facilitatorUrl === undefined ? {} : { facilitatorUrl }),
    ...(rpcUrl === undefined ? {} : { rpcUrl }),
  }) : undefined;

  const token = linkedSecret(resources, "ProverToken") ??
    configured(env.ProverToken) ?? configured(env.NANOFETCH_PROVER_TOKEN);
  const accessId = configured(env.NANOFETCH_PROVER_ACCESS_CLIENT_ID);
  const accessSecret = linkedSecret(resources, "ProverAccessClientSecret") ?? configured(env.ProverAccessClientSecret)
    ?? configured(env.NANOFETCH_PROVER_ACCESS_CLIENT_SECRET);
  const baseUrl = configured(env.NANOFETCH_PROVER_URL) ?? "";
  if (!!accessId !== !!accessSecret || (accessId && !baseUrl.startsWith("https://"))) {
    throw new Error("Cloudflare Access requires both service credentials and an HTTPS prover URL.");
  }
  const prover = new HttpProverClient({
    baseUrl,
    ...(token === undefined ? {} : { token }),
    ...(accessId && accessSecret ? { access: { clientId: accessId, clientSecret: accessSecret } } : {}),
  });
  const verifierAddress = configured(env.VERIFIER_CONTRACT_ADDRESS);
  const chain = configured(env.VERIFIER_CHAIN_ID);
  const chainId = Number(chain ?? "84532");
  const contracts = (verifierAddress || chain) && Number.isSafeInteger(chainId) && chainId > 0
    ? { chainId, ...(verifierAddress === undefined ? {} : { verifierAddress }) }
    : undefined;

  const pricing = { ...DEFAULT_PRICING };
  const zkPrice = configured(env.PRICE_ZK_USD);
  if (zkPrice !== undefined) pricing[ZK_EVIDENCE] = zkPrice;
  const proofToken = linkedSecret(resources, "BbVerifierToken") ?? configured(env.BbVerifierToken)
    ?? configured(env.NANOFETCH_BB_VERIFIER_TOKEN);
  const proofs = httpBbProofs({
    url: configured(env.NANOFETCH_BB_VERIFIER_URL) ?? "",
    token: proofToken ?? "",
    observationVkSha256: configured(env.NANOFETCH_BB_OBSERVATION_VK_SHA256) ?? VARIANT_CONFIG.proofRelease.observationVkSha256,
    chainVkSha256: configured(env.NANOFETCH_BB_CHAIN_VK_SHA256) ?? VARIANT_CONFIG.proofRelease.chainVkSha256,
    allowLoopback: true,
  });
  const nitroTrust = parseNitroTrustEnv({
    NITRO_ROOT_PEM: configured(env.NITRO_ROOT_PEM),
    NITRO_EXPECTED_PCRS: configured(env.NITRO_EXPECTED_PCRS),
    TRUSTED_CA_HASHES: configured(env.TRUSTED_CA_HASHES),
  });

  const corsRaw = configured(env.CORS_ORIGINS);
  const corsOrigins = corsRaw
    ? (corsRaw === "*" ? "*" : corsRaw.split(",").map((s) => s.trim()).filter(Boolean))
    : "*";

  const authSecret = linkedSecret(resources, "AuthSecret") ?? configured(env.AuthSecret) ?? configured(env.AUTH_SECRET);
  const authResendKey = linkedSecret(resources, "AuthResendKey") ?? configured(env.AuthResendKey) ?? configured(env.AUTH_RESEND_KEY);
  const adminApiToken = linkedSecret(resources, "AdminApiToken") ?? configured(env.AdminApiToken) ?? configured(env.ADMIN_API_TOKEN);
  const adminEmails = (configured(env.ADMIN_EMAILS) ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const authEmailFrom = configured(env.AUTH_EMAIL_FROM) ?? `${VARIANT_CONFIG.variant.name} Admin <no-reply@nanofetch.0xjimmy.xyz>`;

  const adminAuthConfigured = Boolean(authSecret && adminEmails.length > 0);
  const adminAuth: AdminAuthOptions = {
    adapter: createD1AuthAdapter(db),
    ...(env.ADMIN_EMAIL ? { sendEmail: (message) => env.ADMIN_EMAIL!.send(message) } : {}),
    secret: authSecret ?? "",
    adminEmails,
    emailFrom: authEmailFrom,
    brandName: VARIANT_CONFIG.variant.name,
    ...(authResendKey ? { resendApiKey: authResendKey } : {}),
    ...(adminApiToken ? { adminApiToken } : {}),
  };

  const runtimeDefaults = buildDefaultRuntimeSettings({
    priceZkUsd: pricing[ZK_EVIDENCE],
    demoKeyEnabled: Boolean(demoKey) && VARIANT_CONFIG.defaults.demoKeyEnabled,
    ...(recipient ? { recipient } : {}),
    ...(configured(env.MPP_REALM) ? { realm: configured(env.MPP_REALM)! } : {}),
    ...(facilitatorUrl ? { facilitatorUrl } : {}),
    ...(rpcUrl ? { rpcUrl } : {}),
  });

  return {
    store, prover, proofs, pricing, nitroTrust, runtime: "cloudflare-worker",
    runtimeDefaults,
    corsOrigins,
    adminAuthEnabled: adminAuthConfigured,
    ...(secretKey ? { mppSecretKey: secretKey } : {}),
    ...(paymentGate ? { paymentGate } : {}),
    ...(contracts ? { contracts } : {}),
    registerExtraRoutes(app, deps) {
      registerAdminAndAuthRoutes(app, deps, adminAuth);
    },
    async claimPurchase(purchase, claimOptions) {
      const staleBeforeMs = claimOptions?.staleBeforeMs ?? -1;
      const reclaimReserved = claimOptions?.reclaimReserved ? 1 : 0;
      const result = await db.prepare(`
        INSERT INTO purchases (
          purchase_id, payer, protocol, amount, asset, tx_hash, receipt_json,
          observation_id, status, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, 'reserved', ?)
        ON CONFLICT(purchase_id) DO UPDATE SET
          payer = excluded.payer, protocol = excluded.protocol, amount = excluded.amount,
          asset = excluded.asset, observation_id = excluded.observation_id,
          status = 'reserved', created_at_ms = excluded.created_at_ms
        WHERE purchases.status = 'failed'
          OR (purchases.status = 'reserved' AND (purchases.created_at_ms <= ? OR ? = 1))
      `).bind(
        purchase.purchaseId, purchase.payer, purchase.protocol, purchase.amount, purchase.asset,
        purchase.observationId, purchase.createdAtMs, staleBeforeMs, reclaimReserved,
      ).run();
      return result.meta.changes === 1;
    },
  };
}

export default {
  async fetch(request: Request, env: WorkerBindings, _ctx: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(request.url);
      const isApiPath = url.pathname.startsWith("/v1/")
        || url.pathname.startsWith("/api/")
        || url.pathname === "/openapi.json"
        || url.pathname === "/llms.txt";
      if (!isApiPath && env.ASSETS) {
        return await env.ASSETS.fetch(request);
      }

      const options = await gatewayDependencies(env);
      if (!options) {
        return Response.json({ code: "storage_unavailable", message: "The D1 or R2 binding is missing." }, { status: 503 });
      }
      if (configured(env.NANOFETCH_FLEET_CONTROL_URL)) {
        if (!env.NITRO_FLEET || !options.prover.configured || !await fleetToken(env)) {
          throw new Error("The Nitro fleet binding, prover URL, or controller token is missing.");
        }
        const stub = env.NITRO_FLEET.getByName("nitro");
        options.queue = {
          submit: (work) => stub.submit(work), status: () => stub.status(), pending: (id) => stub.pending(id),
          lookup: (key, includeRecent) => stub.lookup(key, includeRecent),
        };
      }
      const response = await createApp(options).fetch(request);
      if (response.status === 404 && !isApiPath && env.ASSETS) {
        return await env.ASSETS.fetch(request);
      }
      return response;
    } catch (error) {
      console.error("Worker request failed:", error);
      return Response.json({ code: "worker_unavailable", message: "The Worker could not serve the request." }, { status: 503 });
    }
  },
};
