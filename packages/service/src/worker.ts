import type { D1Database, ExecutionContext, R2Bucket } from "@cloudflare/workers-types";
import { isAddress } from "viem";

import { createApp, DEFAULT_PRICING } from "./gateway/index.ts";
import type { GatewayOptions } from "./gateway/index.ts";
import { createPaymentGate } from "./payments/index.ts";
import { parseNitroTrustEnv, sha256Hex } from "./protocol/index.ts";
import { HttpProverClient, NoopProverCache } from "./prover/index.ts";
import { D1R2Store } from "./store/index.ts";

interface WorkerBindings {
  SERVICE_DB?: D1Database;
  EVIDENCE_BUCKET?: R2Bucket;
  ServiceDb?: D1Database;
  EvidenceBucket?: R2Bucket;
  MppSecretKey?: string;
  MPP_SECRET_KEY?: string;
  NANOFETCH_PROVER_URL?: string;
  ProverToken?: string;
  NANOFETCH_PROVER_TOKEN?: string;
  DemoApiKey?: string;
  DEMO_API_KEY?: string;
  MPP_RECIPIENT?: string;
  MPP_REALM?: string;
  X402_FACILITATOR_URL?: string;
  PRICE_RAW_USD?: string;
  PRICE_ZK_USD?: string;
  VERIFIER_CONTRACT_ADDRESS?: string;
  VERIFIER_CHAIN_ID?: string;
  PAYMENT_RPC_URL?: string;
  NITRO_ROOT_PEM?: string;
  NITRO_EXPECTED_PCRS?: string;
  TRUSTED_CA_HASHES?: string;
}

function configured(value: unknown): string | undefined {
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

export default {
  async fetch(request: Request, env: WorkerBindings, _ctx: ExecutionContext): Promise<Response> {
    try {
      // This SST entrypoint selects the Worker runtime under the workerd export condition.
      const resources = (await import("sst/resource").catch(() => undefined))?.Resource;
      const linkedDb = linked(resources, "ServiceDb");
      const linkedBucket = linked(resources, "EvidenceBucket");
      const db = isD1(linkedDb) ? linkedDb : env.ServiceDb ?? env.SERVICE_DB;
      const bucket = isR2(linkedBucket) ? linkedBucket : env.EvidenceBucket ?? env.EVIDENCE_BUCKET;
      if (!db || !bucket) {
        return Response.json({ code: "storage_unavailable", message: "The D1 or R2 binding is missing." }, { status: 503 });
      }
      const store = new D1R2Store(db, bucket);
      const demoKey = linkedSecret(resources, "DemoApiKey") ?? configured(env.DemoApiKey) ?? configured(env.DEMO_API_KEY);
      if (demoKey) {
        await store.seedApiKey({
          keyHash: await sha256Hex(demoKey), label: "Demo", quotaLimit: 100, quotaUsed: 0,
          disabled: false, createdAtMs: Date.now(),
        });
      }

      const secretKey = linkedSecret(resources, "MppSecretKey") ??
        configured(env.MppSecretKey) ?? configured(env.MPP_SECRET_KEY);
      const recipient = configured(env.MPP_RECIPIENT);
      const facilitatorUrl = configured(env.X402_FACILITATOR_URL);
      const rpcUrl = configured(env.PAYMENT_RPC_URL);
      if (recipient && !isAddress(recipient)) throw new Error("Invalid MPP recipient.");
      const paymentGate = secretKey && recipient && isAddress(recipient) ? createPaymentGate({
        recipient, secretKey, realm: configured(env.MPP_REALM) ?? "nanofetch",
        ...(facilitatorUrl === undefined ? {} : { facilitatorUrl }),
        ...(rpcUrl === undefined ? {} : { rpcUrl }),
      }) : undefined;

      const token = linkedSecret(resources, "ProverToken") ??
        configured(env.ProverToken) ?? configured(env.NANOFETCH_PROVER_TOKEN);
      const prover = new HttpProverClient({
        baseUrl: configured(env.NANOFETCH_PROVER_URL) ?? "",
        ...(token === undefined ? {} : { token }),
      });
      const verifierAddress = configured(env.VERIFIER_CONTRACT_ADDRESS);
      const chain = configured(env.VERIFIER_CHAIN_ID);
      const chainId = Number(chain ?? "84532");
      const contracts = (verifierAddress || chain) && Number.isSafeInteger(chainId) && chainId > 0
        ? { chainId, ...(verifierAddress === undefined ? {} : { verifierAddress }) }
        : undefined;

      const pricing = { ...DEFAULT_PRICING };
      const rawPrice = configured(env.PRICE_RAW_USD);
      const zkPrice = configured(env.PRICE_ZK_USD);
      if (rawPrice !== undefined) pricing["raw-nitro-v2"] = rawPrice;
      if (zkPrice !== undefined) pricing["zk"] = zkPrice;
      const nitroTrust = parseNitroTrustEnv({
        NITRO_ROOT_PEM: configured(env.NITRO_ROOT_PEM),
        NITRO_EXPECTED_PCRS: configured(env.NITRO_EXPECTED_PCRS),
        TRUSTED_CA_HASHES: configured(env.TRUSTED_CA_HASHES),
      });
      const options: GatewayOptions = {
        store, prover, cacheAdapter: new NoopProverCache(), pricing, nitroTrust, runtime: "cloudflare-worker",
        ...(paymentGate ? { paymentGate } : {}),
        ...(contracts ? { contracts } : {}),
        async claimPurchase(purchase) {
          const result = await db.prepare(`
            INSERT INTO purchases (
              purchase_id, payer, protocol, amount, asset, tx_hash, receipt_json,
              observation_id, status, created_at_ms
            ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, 'pending', ?)
            ON CONFLICT(purchase_id) DO UPDATE SET
              payer = excluded.payer, protocol = excluded.protocol, amount = excluded.amount,
              asset = excluded.asset, observation_id = excluded.observation_id, status = 'pending'
            WHERE purchases.status = 'failed'
          `).bind(
            purchase.purchaseId, purchase.payer, purchase.protocol, purchase.amount, purchase.asset,
            purchase.observationId, purchase.createdAtMs,
          ).run();
          return result.meta.changes === 1;
        },
      };
      return await createApp(options).fetch(request);
    } catch {
      return Response.json({ code: "worker_unavailable", message: "The Worker could not serve the request." }, { status: 503 });
    }
  },
};
