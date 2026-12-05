# `@nanofetch/service`

Hosted NanoFetch oracle gateway and live web console built for **Cloudflare Workers + D1 + R2** (via **SST v4**), backed by an external **AWS Nitro EC2** prover host from [`packages/tee`](../tee/).

## Architecture

NanoFetch splits deployment cleanly across two independent SST stacks:

- **AWS Nitro Prover (`packages/tee/sst.config.ts`, `home: "aws"`)**: runs the Go parent proxy and Nitro Enclave (`GET /health`, `POST /observe`) and returns signed attestation/evidence envelopes.
- **Cloudflare Service Gateway (`packages/service/sst.config.ts`, `home: "cloudflare"`)**:
  - `GatewayApi` (`sst.cloudflare.Worker`): Hono HTTP API running on Cloudflare Workers (`nodejs_compat`), with catalog policy resolution, canonical payload decoding & verification, unified API key / MPP (`mppx`) / x402 payment gating (settle-after-verify), and a pluggable `ProverCacheAdapter`.
  - `ServiceDb` (`sst.cloudflare.D1`, SQLite): stores `api_keys`, `jobs`, `observations` metadata, `purchases`, and `prover_cache` index rows (see [migrations/0001_init.sql](migrations/0001_init.sql)).
  - `EvidenceBucket` (`sst.cloudflare.Bucket`, R2): stores opaque, multi-MB-safe observation evidence envelopes offloaded from D1.
  - `DemoUi` (`sst.cloudflare.StaticSiteV2`): React + Vite demo console and feed explorer in [`web/`](web/).

## Endpoints

- `GET /v1/health`: Service, storage, prover health, pricing, and verifier contract status
- `GET /v1/policies`: Bundled policy catalog (`feeds`), measurements, and pricing
- `POST /v1/observe`: Observe a catalog `feed` or inline `policy` via `X-API-Key` / `Authorization: Bearer ...` or MPP / x402 payment (`402` challenge with `WWW-Authenticate` and `PAYMENT-REQUIRED`); credentialed requests may pass `?jobId=job_<uuid>` for live stage polling
- `GET /v1/jobs/:id`: Execution timeline for a job (`auth_checked`, `cache_checked`, `prover_dispatched`, `enclave_observed`, `archived_r2`, `payment_settled`)
- `GET /v1/archive` and `GET /v1/archive/:id`: Settled observation summaries and full R2-backed observation evidence
- `GET /v1/cache`: Active prover cache adapter entries (metadata-free public view)
- `POST /v1/verify`: Off-chain canonical payload decoder and commitment verifier
- `GET /openapi.json` and `GET /llms.txt`: OpenAPI 3.1 payment discovery and agent instructions

## Policy Catalog

The gateway embeds generated catalog metadata from [`packages/policies`](../policies/) via `scripts/sync-catalog.ts`:

```bash
pnpm --dir packages/service sync:catalog
pnpm --dir packages/service verify:catalog
```

## Local Development

Run checks across TypeScript (Worker + Web), Vitest, catalog sync, esbuild Worker bundle, and Vite Web bundle:

```bash
pnpm --dir packages/service check
pnpm --dir packages/service test
```

Run the local Node development server and web UI against a local or remote `packages/tee` prover parent:

```bash
# Terminal 1: gateway server (point NANOFETCH_PROVER_URL at packages/tee parent :8080)
NANOFETCH_PROVER_URL=http://127.0.0.1:8080 pnpm --dir packages/service dev

# Terminal 2: Vite frontend
pnpm --dir packages/service dev:web
```

Local dev environment variables (`src/dev.ts`):

- `PORT`: Listening port (default `8787`)
- `DEMO_API_KEY`: Seeded local demo API key with 100,000 quota (default `nf_demo_local_key`)
- `NANOFETCH_PROVER_URL`: Upstream Nitro prover parent URL (default `http://127.0.0.1:8080`)
- `NANOFETCH_PROVER_MOCK=1`: Serve the local `packages/tee/verify/testdata/nitro-v2.json` fixture for `hyperliquid-perp-btc-mark` without running a live prover
- `NANOFETCH_PROVER_TOKEN`, `MPP_RECIPIENT`, `MPP_SECRET_KEY`, `MPP_REALM`, `X402_FACILITATOR_URL`, `PAYMENT_RPC_URL`
- `NITRO_ROOT_PEM` / `NITRO_ROOT_PEM_FILE`: Override the embedded AWS Nitro Root-G1 PEM (e.g. `dev-nitro-root.pem` for local dev enclave testing)
- `NITRO_EXPECTED_PCRS`: Comma-separated `PCR0,PCR1,PCR2` SHA-384 hex digests (defaults to bundled release measurements)
- `TRUSTED_CA_HASHES`: Optional comma-separated SHA-256 hex allowlist of trusted HTTPS CA bundle digests

Apply local Wrangler D1 migrations if running under `wrangler`:

```bash
pnpm --dir packages/service db:migrate:local
```

## Cloudflare Deployment (SST v4)

1. Install SST providers and type-check the infrastructure config:

```bash
pnpm --dir packages/service sst:install
pnpm --dir packages/service check:infra
```

2. Configure SST secrets (`MppSecretKey`, `ProverToken`, `DemoApiKey`):

```bash
pnpm --dir packages/service exec sst secret set MppSecretKey <hex-or-secret> --stage <stage>
pnpm --dir packages/service exec sst secret set ProverToken <token> --stage <stage>
pnpm --dir packages/service exec sst secret set DemoApiKey <demo-key> --stage <stage>
```

3. Deploy a TLS-terminating reverse proxy with bearer-token verification in front of the `packages/tee` AWS Nitro EC2 parent (the Go parent listens on plain HTTP without bearer auth), then deploy the SST stack first to provision `ServiceDb` and output its real D1 database ID (`d1Id`), pointing `NANOFETCH_PROVER_URL` over HTTPS at that proxy:

```bash
NANOFETCH_PROVER_URL=https://<tls-auth-proxy-for-ec2-prover> \
  TRUSTED_CA_HASHES=<sha256-ca-bundle-hash> \
  PAYMENT_RPC_URL=https://sepolia.base.org \
  MPP_RECIPIENT=<recipient-address> \
  pnpm --dir packages/service exec sst deploy --stage <stage>
```

4. Apply [`migrations/0001_init.sql`](migrations/0001_init.sql) directly to the SST-created D1 database ID (`d1Id` from `sst deploy` output) before routing traffic:

```bash
pnpm --dir packages/service exec wrangler d1 execute <d1Id> --remote --file=migrations/0001_init.sql
```

Environment variables defined in [`sst.config.ts`](sst.config.ts):

- `NANOFETCH_PROVER_URL`: HTTPS URL of a TLS-terminating bearer-auth proxy fronting the Nitro prover parent (`http://127.0.0.1:8080` in local [`wrangler.jsonc`](wrangler.jsonc))
- `MPP_RECIPIENT`: EVM payment recipient address for MPP / x402 charges
- `MPP_REALM`: Optional MPP authentication realm
- `X402_FACILITATOR_URL`: x402 facilitator URL (default `https://x402.org/facilitator`)
- `PAYMENT_RPC_URL`: Optional read-only Base Sepolia EVM JSON-RPC endpoint used to reconcile `pending` purchases via `USDC.authorizationState(authorizer, nonce)` without re-submitting settlement
- `PRICE_RAW_USD`: Price per `raw-nitro-v2` observation (default `0.001`)
- `PRICE_ZK_USD`: Price per `zk` observation (default `0.01`)
- `VERIFIER_CONTRACT_ADDRESS` / `VERIFIER_CHAIN_ID` / `VITE_VERIFIER_SELECTORS`: Build-time pinned on-chain verifier contract, chain ID, and allowed 4-byte function selectors
- `NITRO_ROOT_PEM` / `NITRO_EXPECTED_PCRS` / `TRUSTED_CA_HASHES`: Attestation & CA bundle trust overrides for [`verifyNitroAttestationDoc`](src/protocol/nitro.ts)
