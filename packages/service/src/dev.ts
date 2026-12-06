import { readFile } from "node:fs/promises";
import { serve } from "@hono/node-server";
import { isAddress } from "viem";

import { createMemoryAuthAdapter } from "./auth/adapter.ts";
import type { AdminAuthOptions } from "./auth/config.ts";
import { VARIANT_CONFIG } from "./config/variant.generated.ts";
import { createApp, DEFAULT_PRICING } from "./gateway/index.ts";
import { registerAdminAndAuthRoutes } from "./gateway/routes/admin.ts";
import { buildDefaultRuntimeSettings } from "./gateway/runtime-config.ts";
import { createPaymentGate } from "./payments/index.ts";
import { parseNitroTrustEnv, sha256Hex } from "./protocol/index.ts";
import { HttpProverClient, ZK_EVIDENCE, httpBbProofs } from "./prover/index.ts";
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
if (sandbox) {
  const sb = await createSandboxRuntime({ store });
  await sb.seedSampleArchive();
  prover = sb.prover;
  proofs = sb.proofs;
} else {
  const token = env["NANOFETCH_PROVER_TOKEN"];
  prover = new HttpProverClient({
    baseUrl: env["NANOFETCH_PROVER_URL"] || "http://127.0.0.1:8080",
    ...(token ? { token } : {}),
  });
  proofs = httpBbProofs({
    url: env["NANOFETCH_BB_VERIFIER_URL"] || "http://127.0.0.1:8791",
    token: env["NANOFETCH_BB_VERIFIER_TOKEN"] ?? "",
    observationVkSha256: env["NANOFETCH_BB_OBSERVATION_VK_SHA256"] ?? VARIANT_CONFIG.proofRelease.observationVkSha256,
    chainVkSha256: env["NANOFETCH_BB_CHAIN_VK_SHA256"] ?? VARIANT_CONFIG.proofRelease.chainVkSha256,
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

const verifierAddress = env["VERIFIER_CONTRACT_ADDRESS"];
const chain = env["VERIFIER_CHAIN_ID"];
const chainId = Number(chain || "84532");
const contracts = (verifierAddress || chain) && Number.isSafeInteger(chainId) && chainId > 0
  ? { chainId, ...(verifierAddress ? { verifierAddress } : {}) }
  : undefined;

const nitroRootFile = env["NITRO_ROOT_PEM_FILE"];
const nitroRootPem = env["NITRO_ROOT_PEM"] ?? (nitroRootFile ? await readFile(nitroRootFile, "utf8") : undefined);
const nitroTrust = parseNitroTrustEnv({
  NITRO_ROOT_PEM: nitroRootPem,
  NITRO_EXPECTED_PCRS: env["NITRO_EXPECTED_PCRS"],
  TRUSTED_CA_HASHES: env["TRUSTED_CA_HASHES"],
});

const adminEmails = (env["ADMIN_EMAILS"] || (sandbox ? "admin@localhost.test" : ""))
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const authSecret = env["AUTH_SECRET"] || (sandbox ? "sandbox-auth-secret-local-dev-only-0123456789" : undefined);
const authResendKey = env["AUTH_RESEND_KEY"];
const adminApiToken = env["ADMIN_API_TOKEN"] || (sandbox ? "nf_sandbox_admin_token" : undefined);

const adminAuth: AdminAuthOptions | undefined = authSecret && adminEmails.length > 0
  ? {
      adapter: createMemoryAuthAdapter(),
      secret: authSecret,
      adminEmails,
      emailFrom: env["AUTH_EMAIL_FROM"] || `${VARIANT_CONFIG.variant.name} Admin <no-reply@localhost>`,
      brandName: VARIANT_CONFIG.variant.name,
      sandbox,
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
  console.info(
    `${VARIANT_CONFIG.variant.name} service listens on http://127.0.0.1:${bound}` +
    (sandbox ? ` [SANDBOX MODE | demoKey=${demoKey} | adminEmail=${adminEmails[0] ?? "none"}]` : ""),
  );
});
