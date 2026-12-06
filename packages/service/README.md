# NanoFetch service

The Hono gateway serves Barretenberg proofs on Cloudflare Workers. An AWS Nitro EC2 host fetches the data and generates the proofs. A separate native verifier checks each observation before the gateway archives it and settles payment or uses API key quota.

## How the gateway uses the cache

1. Look up unexpired certificate-link proofs in D1. Send up to 16 known chain-state digests to the parent.
2. Request a new observation. The parent always generates an observation proof. It can omit a certificate-link prefix if one of the digests matches.
3. Restore any omitted proofs from R2. Check the request commitments, Nitro evidence, and complete Barretenberg proof against the pinned release. If a cached prefix cannot be restored or fails proof verification, request a complete chain once.
4. Store verified link proofs in R2 and index them by proof profile, chain verification key, and chain state in D1. Store the full observation in the archive with all proofs inline. Archive reads do not need the EC2 host or the cache.

The API and UI serve only `zk-nitro-v2`. The UI offers API key, x402, and MPP access to the same proof path, generates a fresh 32-byte client challenge per request, and verifies Barretenberg UltraHonk proofs + Nitro attestations locally in the browser via a single-threaded WASM Web Worker (zero gateway calls).

## Wake Nitro on demand

With fleet control enabled, the gateway returns HTTP 202 after it authorizes a job. Poll `GET /v1/jobs/:id`. When the job completes, read the saved bundle from `GET /v1/archive/:observationId`. To get the full payment receipt, resend the original request and paid credential. To retry an API key request, send the same key, body, and `?jobId=job_<uuid>`. The queue returns the original job ID while the job runs and for 15 minutes after it completes.

One Durable Object queues work for one EC2 host. It starts the host, waits until the parent reports ZK readiness, and runs one proof at a time. Requests with the same signed inputs and challenge can share a proof job. Each request uses its own quota or settles its own payment after verification. Health and archive requests do not start the host.

When the queue empties, the Durable Object waits five minutes before it checks the parent's active jobs and proof status. It stops the instance only if no work remains. The D1 and R2 archive, certificate cache, and independent native verifier remain available while Nitro is stopped. A new boot can have a different Nitro certificate chain. The parent reuses only the cached links that match.

## Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /v1/health` | Get gateway, prover, verifier, and storage status. |
| `GET /v1/policies` | Get the feed catalog, measurements, and pricing. |
| `POST /v1/observe` | Observe a catalog `feed` or an inline `policy`. Use an API key or the HTTP 402 challenge for MPP or x402. With fleet control enabled, poll the job ID in the HTTP 202 response. |
| `GET /v1/jobs/:id` | Get the job steps and status. |
| `GET /v1/archive` and `GET /v1/archive/:id` | List settled observations or read one complete proof bundle. |
| `GET /v1/cache` | List unexpired certificate-link cache entries without storage keys. |
| `POST /v1/verify` | Headless API helper to verify a complete proof bundle at its signed time (returns HTTP 503 if the native verifier is unavailable). Supply the `feed` or `policy`, `evidence`, and the caller's `expectedChallenge`. |
| `GET /openapi.json` and `GET /llms.txt` | Get the API and payment instructions. |

## Run the service locally

Install the workspace dependencies, Wrangler, and the [pinned proof tools](../circuits/README.md). Prepare a verified proof release and start a [Nitro stage](../tee/README.md#run-the-checks). Use the approved Nitro measurements and CA digest.

Set these variables for the local gateway. Keep the token and API key in an untracked environment file.

| Variable | Value |
| --- | --- |
| `NANOFETCH_PROVER_URL` | URL of the Nitro parent. Use a caller-restricted host for local development. |
| `NANOFETCH_BB_VERIFIER_URL` | `http://127.0.0.1:8791` for a local verifier. |
| `NANOFETCH_BB_VERIFIER_TOKEN` | A shared bearer token for the verifier. |
| `NANOFETCH_BB_OBSERVATION_VK_SHA256` | Trusted SHA-256 digest of `nitro_observation.vk`. |
| `NANOFETCH_BB_CHAIN_VK_SHA256` | Trusted SHA-256 digest of `nitro_chain.vk`. |
| `TRUSTED_CA_HASHES` | Comma-separated SHA-256 digests of approved HTTPS CA bundles. |
| `DEMO_API_KEY` | API key for local requests. |
| `NANOFETCH_FLEET_CONTROL_URL` | Optional HTTPS URL of the stage's EC2 controller. With this set, Wrangler uses the Durable Object queue. |
| `NANOFETCH_FLEET_CONTROL_TOKEN` | Bearer token for the EC2 controller. Use the same token as the AWS stack. |
| `NANOFETCH_FLEET_IDLE_SECONDS` | Seconds to wait after the queue drains. Default 300. Use a shorter value only for tests. |

Export the token, key pins, and CA hashes to the verifier process. Run this command from the repository root with `NANOFETCH_PROOF_RELEASE` set to the absolute path of the approved release.

```sh
go -C packages/circuits run ./cmd/nitro-proof serve \
  --proof-release "$NANOFETCH_PROOF_RELEASE" \
  --measurements "$(pwd)/packages/tee/measurements.json"
```

In another terminal, run the Worker with local D1 and R2. Set `NANOFETCH_PROVER_URL` in this shell and set `GATEWAY_ENV_FILE` to the absolute path of the environment file.

```sh
cd packages/service
pnpm build:worker
pnpm exec wrangler d1 migrations apply nanofetch-service --local
pnpm exec wrangler dev .tmp/worker.mjs --no-bundle --local \
  --ip 127.0.0.1 --port 8787 --env-file "$GATEWAY_ENV_FILE" \
  --var "NANOFETCH_PROVER_URL:$NANOFETCH_PROVER_URL"
```

If Wrangler rejects the compatibility date, update Wrangler or pass `--compatibility-date 2026-09-25` for this local test.

In a third terminal, start the UI from the repository root. The Vite server proxies API calls to port 8787.

```sh
pnpm --dir packages/service dev:web --host 0.0.0.0
```

Open port 5173 on the development host. For the wallet flows, configure the payment recipient and use an HTTPS origin. For a quick test without local D1 and R2, run `pnpm --dir packages/service dev` with the same variables. That server stores observations and proofs in memory.

## Check the gateway

Run `pnpm --dir packages/service check` for the catalog, TypeScript, Vitest, and build checks. Regenerate the catalog with `pnpm --dir packages/service sync:catalog` after a policy change.

To test on Nitro, start Wrangler with an empty local state directory. Pass the same `--persist-to` path to the migration and dev commands. Set `DEMO_API_KEY` to the key seeded by the local Worker, then run this command from the repository root.

```sh
pnpm --dir packages/service test:zk:e2e http://127.0.0.1:8787 "$(pwd)/.tmp/service-zk-e2e"
```

The test checks a cold proof, a fresh observation that reuses all four certificate-link proofs, archive verification, and rejection of modified and raw evidence. It uses an API key and does not move funds. Stop Wrangler, Vite, and the verifier when done. Run `pnpm --dir packages/tee nitro destroy <stage>` to remove the temporary EC2 stage.

To test fleet control, use a dedicated stopped Nitro stage. Set `NANOFETCH_FLEET_CONTROL_TOKEN` and run this command against a Worker configured for that stage. The test wakes the host, submits two matching proof jobs and a retry, and checks four cache hits on a warm request. After idle shutdown, it checks the cache and verifies the archive while the host is stopped. Then it wakes the host for a fresh proof. The host stays up until the idle timer expires or you remove the stage.

```sh
pnpm --dir packages/service test:zk:fleet http://127.0.0.1:8787 "$NANOFETCH_FLEET_CONTROL_URL" "$(pwd)/.tmp/fleet-e2e"
```

## Deploy to Cloudflare with SST

1. Install the providers with `pnpm --dir packages/service sst:install` and run `pnpm --dir packages/service check:infra`.
2. Set the `BbVerifierToken`, `MppSecretKey`, `ProverToken`, and `DemoApiKey` SST secrets for the stage. Use the same verifier token for the native verifier and the Worker. For fleet control, also set `FleetControlToken` to the AWS stage's token.
3. Run the native verifier with the trusted release. Put both the native verifier and Nitro parent behind authenticated HTTPS endpoints. The parent does not check bearer tokens, so its proxy must check them. For a Cloudflare Access-protected tunnel, set `NANOFETCH_PROVER_ACCESS_CLIENT_ID` and the `ProverAccessClientSecret` SST secret for the service token.
4. Set the prover and verifier URLs, verification key pins, and CA hashes from the local setup table. For payments, set `MPP_RECIPIENT` and, if needed, `MPP_REALM`, `X402_FACILITATOR_URL`, and `PAYMENT_RPC_URL`. Set `PRICE_ZK_USD` to change the default price of USD 0.01.
5. Run `pnpm --dir packages/service exec sst deploy --stage <stage>`. Use the `d1Id` output to apply the [D1 migration](migrations/0001_init.sql) before sending traffic.

For fleet control, also set `NANOFETCH_FLEET_CONTROL_URL` to the AWS output of that name. Use a stable authenticated URL for `NANOFETCH_PROVER_URL`. The public IPv4 address of a stopped EC2 instance can change when it starts. The [TEE guide](../tee/README.md#configure-on-demand-start-and-stop) describes the AWS setup. If a published tunnel times out on long proof requests, use a private route or configure the proxy's origin read timeout for the proof deadline.

```sh
cd packages/service
pnpm exec wrangler d1 execute <d1Id> --remote --file=migrations/0001_init.sql
```
