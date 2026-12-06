import { readFile } from "node:fs/promises";
import { serve } from "@hono/node-server";
import { isAddress } from "viem";

import { createApp, DEFAULT_PRICING } from "./gateway/index.ts";
import { createPaymentGate } from "./payments/index.ts";
import { parseNitroTrustEnv, sha256Hex } from "./protocol/index.ts";
import { HttpProverClient, ZK_EVIDENCE, httpBbProofs } from "./prover/index.ts";
import { MemoryStore } from "./store/memory.ts";

const env = process.env;
const store = new MemoryStore();
const demoKey = env["DEMO_API_KEY"] || "nf_demo_local_key";
await store.seedApiKey({
  keyHash: await sha256Hex(demoKey), label: "Local demo", quotaLimit: 100_000, quotaUsed: 0,
  disabled: false, createdAtMs: Date.now(),
});

const token = env["NANOFETCH_PROVER_TOKEN"];
const prover = new HttpProverClient({
  baseUrl: env["NANOFETCH_PROVER_URL"] || "http://127.0.0.1:8080",
  ...(token ? { token } : {}),
});
const proofs = httpBbProofs({
  url: env["NANOFETCH_BB_VERIFIER_URL"] || "http://127.0.0.1:8791",
  token: env["NANOFETCH_BB_VERIFIER_TOKEN"] ?? "",
  observationVkSha256: env["NANOFETCH_BB_OBSERVATION_VK_SHA256"] ?? "",
  chainVkSha256: env["NANOFETCH_BB_CHAIN_VK_SHA256"] ?? "",
  allowLoopback: true,
});

const recipient = env["MPP_RECIPIENT"];
const secretKey = env["MPP_SECRET_KEY"];
const facilitatorUrl = env["X402_FACILITATOR_URL"];
const rpcUrl = env["PAYMENT_RPC_URL"];
if (recipient && !isAddress(recipient)) throw new Error("Invalid MPP recipient.");
const paymentGate = recipient && isAddress(recipient) && secretKey ? createPaymentGate({
  recipient, secretKey, realm: env["MPP_REALM"] || "nanofetch-local",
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

const app = createApp({
  store, prover, proofs, pricing, nitroTrust, runtime: "node-dev",
  ...(paymentGate ? { paymentGate } : {}),
  ...(contracts ? { contracts } : {}),
});

const port = Number(env["PORT"] || "8787");
serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, ({ port }) => {
  console.info(`NanoFetch service listens on http://127.0.0.1:${port}`);
});
