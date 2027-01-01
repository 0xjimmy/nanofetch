# NanoFetch service

The Cloudflare Worker serves the [HTTP API](../../docs/api.md) (via Hono) and a Hono + Preact app on one origin.
The app imports [`@nanofetch/sdk`](../sdk/src/index.ts) from the workspace. See the [frontend guidelines](../../docs/frontend.md) for component, signal, and `0xjimmy/preact` registry conventions.

## Run locally

Use Node.js 24, Bun 1.5, and the pnpm version in the root package.
Run these commands from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open [the app](http://127.0.0.1:5173) and check [service status](http://127.0.0.1:5173/status).
Bun watches the frontend and SDK and forwards `/api/*` to the local Wrangler Worker on port 8787 (with local D1, R2, KV, and `PoolCoordinator` Durable Object persisted under `.wrangler/state`). Set `PORT` and `WORKER_PORT` to override ports.

The Worker runs the exact same production code path locally and remotely, configured solely by [`nanofetch.config.json`](../../nanofetch.config.json):
- **Builder previews (`POST /api/preview`)** fetch public HTTPS URLs with SSRF/size/timeout/DO rate-limit guards and cache responses globally in Cloudflare KV (`gateway.previewCacheTtlSeconds`).
- **Payments & access** use real D1 API keys and real EIP-3009 x402 / MPP (`gateway.payments` + `gateway.access`). Point `gateway.payments` at Base Sepolia (`base-sepolia-usdc`) for testnet or Base Mainnet (`base-mainnet-usdc`) for mainnet, and supply `MPP_SECRET_KEY` when enabling MPP.
- **Collection & verification** fail closed (`503 COLLECTOR_UNAVAILABLE` / `VERIFIER_UNAVAILABLE`) when `gateway.collectorUrl` or cryptographic verifiers are unconfigured.

### Manage the gateway CLI

| Command | Effect |
| --- | --- |
| `pnpm nf d1 migrate --local` | Apply D1 migrations to local Wrangler state (use `--stage <stage>` for remote). |
| `pnpm nf d1 reset --local --yes` | Move local state to a timestamped backup and apply migrations fresh. |
| `pnpm nf keys create --local --label <name>` | Create a SHA-256 hashed API key in D1 and write the raw key to `.tmp/keys/`. |
| `pnpm nf keys list --local` | List API keys in D1. |
| `pnpm nf keys revoke --local --key-hash <sha256>` | Revoke an API key in D1. |
| `pnpm nf feeds list --local` | Show tracked feeds and pause status. |
| `pnpm nf feeds pause --local --policy-hash <hash>` | Pause scheduled collection for a tracked feed (`resume` to re-enable). |

### Other development commands

- `pnpm check:app` checks the SDK, service, script types, and runs the local Worker smoke test.
- `pnpm dev:service` starts only Bun pointing at `NANOFETCH_LOCAL_ORIGIN` (`http://127.0.0.1:8787` by default).
- `pnpm dev:prod` and `pnpm dev:service:prod` forward API requests to a remote origin (`NANOFETCH_API_ORIGIN`, defaulting to `https://nanofetch.dev`).

## Find the code

| Path | Purpose |
| --- | --- |
| `src/app.tsx`, `src/client.ts` | Hono SSR routes and island hydration |
| `src/cloudflare/` | Worker entry, config, D1/R2 archive, real x402/MPP/API payments, `PoolCoordinator` DO, verifier boundary |
| `src/routes/` | Hono `/api/*` handlers, global KV preview, web pages, and playground verifier worker |
| `src/ui/` | Layout, copied `0xjimmy/preact` components, helpers, and styles |
| `tooling/` | Bun build, dev server, Preact runtime, and UI installer |
| `migrations/0000_init.sql` | Initial D1 schema |

Run `pnpm build` to write assets and static pages to `dist/public` and the Fetch handler to `dist/server/index.js`.
Run `pnpm test` for SDK, service, and infra suites. Run `pnpm check:local` for full workspace, SST, and Worker smoke checks.
