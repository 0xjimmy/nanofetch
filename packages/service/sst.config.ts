/// <reference path="./.sst/platform/config.d.ts" />

import type { WorkersScriptArgs } from "./.sst/platform/node_modules/@pulumi/cloudflare/index.js";

export default $config({
  app(input) {
    return {
      name: "nanofetch-service",
      home: "cloudflare",
      removal: input?.stage === "production" ? "retain" : "remove",
    };
  },
  async run() {
    const db = new sst.cloudflare.D1("ServiceDb");
    const evidenceBucket = new sst.cloudflare.Bucket("EvidenceBucket");

    const mppSecretKey = new sst.Secret("MppSecretKey");
    const proverToken = new sst.Secret("ProverToken", "unset");
    const bbVerifierToken = new sst.Secret("BbVerifierToken");
    const demoApiKey = new sst.Secret("DemoApiKey", "unset");
    const fleetUrl = process.env["NANOFETCH_FLEET_CONTROL_URL"]?.trim() ?? "";
    const fleetToken = fleetUrl ? new sst.Secret("FleetControlToken") : undefined;
    const accessId = process.env["NANOFETCH_PROVER_ACCESS_CLIENT_ID"]?.trim() ?? "";
    const accessSecret = accessId ? new sst.Secret("ProverAccessClientSecret") : undefined;

    const api = new sst.cloudflare.Worker("GatewayApi", {
      handler: "src/worker.ts",
      url: true,
      compatibility: {
        date: "2026-12-01",
        flags: ["nodejs_compat"],
      },
      build: {
        esbuild: {
          external: ["@modelcontextprotocol/sdk/types.js"],
        },
      },
      link: [db, evidenceBucket, mppSecretKey, proverToken, bbVerifierToken, demoApiKey,
        ...(fleetToken ? [fleetToken] : []), ...(accessSecret ? [accessSecret] : [])],
      migrations: [{ tag: "nitro-fleet-v1", newSqliteClasses: ["NitroFleet"] }],
      transform: {
        worker: (args: WorkersScriptArgs) => {
          args.bindings = $resolve(args.bindings ?? []).apply((bindings) => [
            ...bindings, { name: "NITRO_FLEET", type: "durable_object_namespace", className: "NitroFleet" },
          ]);
        },
      },
      environment: {
        NANOFETCH_PROVER_URL: process.env["NANOFETCH_PROVER_URL"] ?? "",
        NANOFETCH_PROVER_ACCESS_CLIENT_ID: accessId,
        NANOFETCH_FLEET_CONTROL_URL: fleetUrl,
        NANOFETCH_FLEET_IDLE_SECONDS: process.env["NANOFETCH_FLEET_IDLE_SECONDS"] ?? "300",
        NANOFETCH_BB_VERIFIER_URL: process.env["NANOFETCH_BB_VERIFIER_URL"] ?? "",
        NANOFETCH_BB_OBSERVATION_VK_SHA256: process.env["NANOFETCH_BB_OBSERVATION_VK_SHA256"] ?? "",
        NANOFETCH_BB_CHAIN_VK_SHA256: process.env["NANOFETCH_BB_CHAIN_VK_SHA256"] ?? "",
        MPP_RECIPIENT: process.env["MPP_RECIPIENT"] ?? "",
        MPP_REALM: process.env["MPP_REALM"] ?? "",
        X402_FACILITATOR_URL: process.env["X402_FACILITATOR_URL"] ?? "https://x402.org/facilitator",
        PRICE_ZK_USD: process.env["PRICE_ZK_USD"] ?? "0.01",
        VERIFIER_CONTRACT_ADDRESS: process.env["VERIFIER_CONTRACT_ADDRESS"] ?? "",
        VERIFIER_CHAIN_ID: process.env["VERIFIER_CHAIN_ID"] ?? "84532",
        PAYMENT_RPC_URL: process.env["PAYMENT_RPC_URL"] ?? "",
        NITRO_ROOT_PEM: process.env["NITRO_ROOT_PEM"] ?? "",
        NITRO_EXPECTED_PCRS: process.env["NITRO_EXPECTED_PCRS"] ?? "",
        TRUSTED_CA_HASHES: process.env["TRUSTED_CA_HASHES"] ?? "",
      },
    });

    const web = new sst.cloudflare.StaticSiteV2("DemoUi", {
      path: "web",
      build: {
        command: "pnpm --dir .. build:web",
        output: "dist",
      },
      notFound: "single-page-application",
      environment: {
        VITE_API_URL: api.url,
        VITE_VERIFIER_CONTRACT_ADDRESS: process.env["VERIFIER_CONTRACT_ADDRESS"] ?? "",
        VITE_VERIFIER_CHAIN_ID: process.env["VERIFIER_CHAIN_ID"] ?? "84532",
        VITE_VERIFIER_SELECTORS: process.env["VITE_VERIFIER_SELECTORS"] ?? "",
      },
    });

    return {
      stage: $app.stage,
      apiUrl: api.url,
      webUrl: web.url,
      d1Id: db.id,
      r2Bucket: evidenceBucket.name,
    };
  },
});
