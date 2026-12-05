/// <reference path="./.sst/platform/config.d.ts" />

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
    const demoApiKey = new sst.Secret("DemoApiKey", "unset");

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
      link: [db, evidenceBucket, mppSecretKey, proverToken, demoApiKey],
      environment: {
        NANOFETCH_PROVER_URL: process.env["NANOFETCH_PROVER_URL"] ?? "",
        MPP_RECIPIENT: process.env["MPP_RECIPIENT"] ?? "",
        MPP_REALM: process.env["MPP_REALM"] ?? "",
        X402_FACILITATOR_URL: process.env["X402_FACILITATOR_URL"] ?? "https://x402.org/facilitator",
        PRICE_RAW_USD: process.env["PRICE_RAW_USD"] ?? "0.001",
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
