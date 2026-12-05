import { readFile } from "node:fs/promises";
import { serve } from "@hono/node-server";
import { isAddress } from "viem";

import { createApp, DEFAULT_PRICING } from "./gateway/index.ts";
import { createPaymentGate } from "./payments/index.ts";
import { decodeCanonicalPayload, findFeedByName, parseNitroTrustEnv, sha256Hex } from "./protocol/index.ts";
import { HttpProverClient, NoopProverCache } from "./prover/index.ts";
import type { ProverClient } from "./prover/index.ts";
import { MemoryStore } from "./store/memory.ts";
import type { ProverObserveEnvelope } from "./types.ts";

const env = process.env;
const store = new MemoryStore();
const demoKey = env["DEMO_API_KEY"] || "nf_demo_local_key";
await store.seedApiKey({
  keyHash: await sha256Hex(demoKey), label: "Local demo", quotaLimit: 100_000, quotaUsed: 0,
  disabled: false, createdAtMs: Date.now(),
});

const fixtureFeed = "hyperliquid-perp-btc-mark";

async function fixtureProver(): Promise<{ prover: ProverClient; defaultChallenge: string }> {
  const file = new URL("../../tee/verify/testdata/nitro-v2.json", import.meta.url);
  const fixture: ProverObserveEnvelope = JSON.parse(await readFile(file, "utf8"));
  const entry = await findFeedByName(fixtureFeed);
  if (!entry || !fixture.canonicalPayload) throw new Error("The local observation fixture is unavailable.");
  const { header } = await decodeCanonicalPayload(fixture.canonicalPayload, entry.output);
  const prover: ProverClient = {
    configured: true,
    async health() {
      return { ok: true, version: 2, supportedEvidenceKinds: ["raw-nitro-v2"], zkEnabled: false };
    },
    async observe(request) {
      if (request.evidenceKind !== "raw-nitro-v2") {
        return { ok: false, httpStatus: 501, durationMs: 0, failure: {
          stage: "proof", code: "unsupported_evidence", message: "The local fixture has Nitro evidence only.",
        } };
      }
      if ((request.feed ?? request.policy?.name) !== fixtureFeed || request.challenge !== header.challenge) {
        return { ok: false, httpStatus: 400, durationMs: 0, failure: {
          stage: "input", code: "fixture_mismatch",
          message: "The local fixture requires the hyperliquid-perp-btc-mark feed and the challenge in the saved payload.",
        } };
      }
      return { ok: true, envelope: fixture, durationMs: 0 };
    },
  };
  return { prover, defaultChallenge: header.challenge };
}

const token = env["NANOFETCH_PROVER_TOKEN"];
const fixture = env["NANOFETCH_PROVER_MOCK"] === "1" ? await fixtureProver() : undefined;
const prover = fixture?.prover ?? new HttpProverClient({
  baseUrl: env["NANOFETCH_PROVER_URL"] || "http://127.0.0.1:8080",
  ...(token ? { token } : {}),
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
if (env["PRICE_RAW_USD"]) pricing["raw-nitro-v2"] = env["PRICE_RAW_USD"];
if (env["PRICE_ZK_USD"]) pricing["zk"] = env["PRICE_ZK_USD"];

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
  store, prover, cacheAdapter: new NoopProverCache(), pricing, nitroTrust, runtime: "node-dev",
  ...(paymentGate ? { paymentGate } : {}),
  ...(fixture ? { defaultChallenge: fixture.defaultChallenge, nowMs: () => 1796434290500 } : {}),
  ...(contracts ? { contracts } : {}),
});

const port = Number(env["PORT"] || "8787");
serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, ({ port }) => {
  console.info(`NanoFetch service listens on http://127.0.0.1:${port}`);
  if (fixture) console.info(`The local fixture uses the ${fixtureFeed} feed.`);
});
