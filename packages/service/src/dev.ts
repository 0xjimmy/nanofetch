import { serve } from "@hono/node-server";
import { isAddress } from "viem";

import { createMemoryAuthAdapter } from "./auth/adapter.ts";
import type { AdminAuthOptions } from "./auth/config.ts";
import { VARIANT_CONFIG } from "./config/variant.generated.ts";
import { createApp, DEFAULT_PRICING } from "./gateway/index.ts";
import { registerAdminAndAuthRoutes } from "./gateway/routes/admin.ts";
import { buildDefaultRuntimeSettings } from "./gateway/runtime-config.ts";
import { httpFleetControl } from "./fleet/control.ts";
import { createPaymentGate } from "./payments/index.ts";
import { parseNitroTrustEnv, sha256Hex } from "./protocol/index.ts";
import { createWakingProverClient, HttpProverClient, ZK_EVIDENCE, httpProofs } from "./prover/index.ts";
import { createSandboxRuntime } from "./prover/sandbox.ts";
import { MemoryStore } from "./store/memory.ts";

const env = process.env;
const sandbox = env["NANOFETCH_SANDBOX"] === "1" || process.argv.includes("--sandbox");
const store = new MemoryStore();
const demoKey = env["DEMO_API_KEY"] || "nf_demo_local_key";
await store.seedApiKey({
  keyHash: await sha256Hex(demoKey), label: "Local demo", quotaLimit: 100_000, quotaUsed: 0,
  disabled: false, createdAtMs: Date.now(),
});

let prover;
let proofs;
let fleetEnabled = false;
if (sandbox) {
  const sb = await createSandboxRuntime({ store });
  prover = sb.prover;
  proofs = sb.proofs;
} else {
  const token = env["NANOFETCH_PROVER_TOKEN"];
  const httpProver = new HttpProverClient({
    baseUrl: env["NANOFETCH_PROVER_URL"] || "http://127.0.0.1:8080",
    ...(token ? { token } : {}),
  });
  const fleetUrl = env["NANOFETCH_FLEET_CONTROL_URL"]?.trim();
  const fleetToken = env["NANOFETCH_FLEET_CONTROL_TOKEN"]?.trim();
  if (fleetUrl && fleetToken) {
    fleetEnabled = true;
    prover = createWakingProverClient({
      prover: httpProver,
      fleet: httpFleetControl({ url: fleetUrl, token: fleetToken, allowLoopback: true }),
    });
  } else {
    prover = httpProver;
  }
  proofs = httpProofs({
    url: env["NANOFETCH_VERIFIER_URL"] || "http://127.0.0.1:8791",
    token: env["NANOFETCH_VERIFIER_TOKEN"] ?? "",
    allowLoopback: true,
  });
}

const recipient = env["MPP_RECIPIENT"];
const secretKey = env["MPP_SECRET_KEY"] || (sandbox ? "sandbox-local-mpp-secret-key-0000" : undefined);
const facilitatorUrl = env["X402_FACILITATOR_URL"];
const rpcUrl = env["PAYMENT_RPC_URL"];
if (recipient && !isAddress(recipient)) throw new Error("Invalid MPP recipient.");
const paymentGate = recipient && isAddress(recipient) && secretKey ? createPaymentGate({
  recipient, secretKey, realm: env["MPP_REALM"] || `${VARIANT_CONFIG.variant.id}-local`,
  ...(facilitatorUrl ? { facilitatorUrl } : {}),
  ...(rpcUrl ? { rpcUrl } : {}),
}) : undefined;

const pricing = { ...DEFAULT_PRICING };
if (env["PRICE_ZK_USD"]) pricing[ZK_EVIDENCE] = env["PRICE_ZK_USD"];

const consumerAddress = env["CONSUMER_CONTRACT_ADDRESS"];
const chain = env["CONSUMER_CHAIN_ID"];
const chainId = Number(chain || "84532");
const contracts = (consumerAddress || chain) && Number.isSafeInteger(chainId) && chainId > 0
  ? { chainId, ...(consumerAddress ? { consumerAddress } : {}) }
  : undefined;

const nitroTrust = parseNitroTrustEnv({
  TRUSTED_CA_HASHES: env["TRUSTED_CA_HASHES"],
});

const localDevAuth = sandbox || env["NANOFETCH_DEV_LOCAL_AUTH"] === "1";
const adminEmails = (env["ADMIN_EMAILS"] || (localDevAuth ? "admin@localhost.test" : ""))
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const authSecret = env["AUTH_SECRET"] || (localDevAuth ? "sandbox-auth-secret-local-dev-only-0123456789" : undefined);
const authResendKey = env["AUTH_RESEND_KEY"];
const adminApiToken = env["ADMIN_API_TOKEN"] || (localDevAuth ? "nf_sandbox_admin_token" : undefined);

const adminAuth: AdminAuthOptions | undefined = authSecret && adminEmails.length > 0
  ? {
      adapter: createMemoryAuthAdapter(),
      secret: authSecret,
      adminEmails,
      emailFrom: env["AUTH_EMAIL_FROM"] || `${VARIANT_CONFIG.variant.name} Admin <no-reply@localhost>`,
      brandName: VARIANT_CONFIG.variant.name,
      sandbox: localDevAuth,
      ...(authResendKey ? { resendApiKey: authResendKey } : {}),
      ...(adminApiToken ? { adminApiToken } : {}),
    }
  : undefined;

const runtimeDefaults = buildDefaultRuntimeSettings({
  priceZkUsd: pricing[ZK_EVIDENCE],
  demoKeyEnabled: true,
  ...(recipient ? { recipient } : {}),
  ...(env["MPP_REALM"] ? { realm: env["MPP_REALM"] } : {}),
  ...(facilitatorUrl ? { facilitatorUrl } : {}),
  ...(rpcUrl ? { rpcUrl } : {}),
});

const app = createApp({
  store, prover, proofs, pricing, nitroTrust, runtime: "node-dev",
  sandbox,
  runtimeDefaults,
  demoKey,
  adminAuthEnabled: Boolean(adminAuth),
  ...(secretKey ? { mppSecretKey: secretKey } : {}),
  ...(paymentGate ? { paymentGate } : {}),
  ...(contracts ? { contracts } : {}),
  ...(adminAuth
    ? {
        registerExtraRoutes(honoApp, deps) {
          registerAdminAndAuthRoutes(honoApp, deps, adminAuth);
        },
      }
    : {}),
});

const port = Number(env["PORT"] || "8787");
serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, ({ port: bound }) => {
  const modeLabel = sandbox
    ? ` [SANDBOX MODE | adminEmail=${adminEmails[0] ?? "none"}]`
    : ` [LIVE PROVER | target=${env["NANOFETCH_PROVER_URL"] || "http://127.0.0.1:8080"} | fleet=${fleetEnabled ? "auto-wake" : "direct"}]`;
  console.info(`${VARIANT_CONFIG.variant.name} service listens on http://127.0.0.1:${bound}${modeLabel}`);
});
