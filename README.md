# NanoFetch

[![ETHGlobal Finalist](https://img.shields.io/badge/ETHGlobal-Finalist-7C3AED?style=flat-square)](https://ethglobal.com/showcase/nanofetch-oex9o)

NanoFetch turns a public HTTPS response into a signed Solidity ABI value. A policy defines the request, the data to extract and the checks to run. Applications can verify the same observation in a browser, on the EVM or on Solana.

[Specification](docs/README.md) · [HTTP API](docs/api.md) · [Example policy](docs/examples/policy.json) · [Implementation tracker](https://github.com/0xjimmy/nanofetch/issues/27) · [Website](https://nanofetch.dev)

**Branch status.** The `v1` branch runs the unified Hono + Preact Cloudflare Worker, D1/R2/KV/DO gateway, real API key / x402 / MPP payments, PolicyV1 engine, and SDK request layer. Nitro collection, registration proving, and BLS12-381 / Groth16 verification fail closed until implemented. The running production service stays on `main` until the [release tests](docs/implementation.md#release-tests) pass.

## Run locally

Use Node.js 24, Bun 1.5 and the pinned pnpm version. In the repository root, run:

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open [the app](http://127.0.0.1:5173) or [Builder](http://127.0.0.1:5173/playground).
Bun forwards `/api/*` to the local Wrangler Worker running the production Hono API, D1, R2, KV preview cache, and `PoolCoordinator` Durable Object from [`nanofetch.config.json`](nanofetch.config.json). Point `gateway.payments` to a testnet (e.g. Base Sepolia) or mainnet without changing code.

See the [service guide](packages/service/README.md#run-locally) and [SDK examples](packages/sdk/README.md).
The following sections describe the target production protocol.

## One proof per session

1. A Nitro enclave creates a BLS12-381 key in memory. Nitro attests to the key commitment and issuance time.
2. A separate prover produces one Groth16 proof for the session. The gateway verifies and stores it. The default session lasts 24 hours.
3. The enclave fetches each new observation over TLS, encodes the result and checks the policy guards. It signs the payload digest and times under the session and feed IDs.
4. The consumer verifies registration once and checks the signature and freshness of every observation. A new policy can reuse the same session.

Anyone can submit the same registration proof to each supported chain. Each registry stores the issuance and expiry times under the public key hash. The enclave keeps the private key until retirement or expiry.

## Read a price

The [example policy](docs/examples/policy.json) extracts a trade price and timestamp. It converts the exact price `"4.00000100"` to `uint128(400000100)` at eight decimal places.

Send the full policy or its stored hash to `POST /api/observe`. Set `observedAfterMs` to an exclusive cutoff in Unix milliseconds.

```json
{
  "policyHash": "0x6e2f214bc019d2d1bb1685631dba3beccefa12254b96323c6bc7ff048e1d5c44",
  "observedAfterMs": 1800000000250
}
```

The [sample observation](docs/examples/observation.json) ends at `1800000000400`, so it passes the cutoff. The trade itself is 400 ms old. The policy checks the trade time with [DSL guards](docs/policy.md#source-freshness). A recent fetch alone cannot establish that a price is current.

The response contains `payload`, `keyHash`, `startedAtMs`, `observedAtMs` and `signature`. Resolve the key and proof with `GET /api/sessions/{keyHash}`. The SDK verifies registration locally by default. A caller can opt in to a trusted registry.

The [sample session](docs/examples/registration.json) deliberately omits a registration proof. Use the example to check encoding and the signature. A verifier must reject the incomplete session.

## Verification and trust

- Use `verifyLive` for current values and `verifyHistory` for archived observations. A historical result cannot update live state.
- Pin the expected deployment and policy independently. The proof binds a key to measured enclave code. The origin can still supply inaccurate data.
- Paid requests return signed observations. Public feeds expose tracked values and observation times only.

## Build NanoFetch

| Task | Reference |
| --- | --- |
| Trace a request from the gateway to the origin | [Architecture](docs/architecture.md) |
| Define an HTTPS request and encode its outputs | [Policy and DSL](docs/policy.md) |
| Check the registration proof and BLS receipt | [Protocol](docs/protocol.md) |
| Plan billing, caching, renewal and recovery | [Gateway and fleet](docs/gateway.md) |
| Find package boundaries and acceptance tests | [Implementation plan](docs/implementation.md) |
| Review measured proving times, chain costs and open experiments | [Research](docs/research/README.md) |

## Check the workspace

Use Node.js from [`.node-version`](.node-version), pnpm from [`package.json`](package.json), Bun 1.5.0, and Go from [the circuit module](packages/circuits/go.mod).
Run these commands at the repository root. The install steps download dependencies and SST providers. The checks need no cloud credentials.

```sh
pnpm install --frozen-lockfile
pnpm hooks:install
pnpm check:local
```

The pre-commit hook checks the staged tree. CI runs the same checks on pull requests and pushes to `main` and `v1`.
Only a push to `main` saves deployment artifacts. Production deployment requires `main`, including manual runs.

| Command | Scope |
| --- | --- |
| `pnpm check:app` | Check the SDK, service, scripts types and a local Worker. Skip Go and SST. |
| `pnpm check:pins` | Check exact direct versions, workspace links, overrides, and workflow tool versions. Use `workspace:*` for local packages. |
| `pnpm check` | Check pins, run package checks, build the service, and check and test the scripts. |
| `pnpm sst:install` then `pnpm check:infra` | Install providers and check the SST configuration types. |
| `pnpm nf sandbox --smoke-test` | Build the service and test static files, server rendering, health, public feeds, and errors in local workerd. |

`pnpm check:local` runs `pnpm check`, installs providers, checks infrastructure types, and tests the existing build.
The smoke test uses a temporary port and an isolated local database. It does not contact feed providers.

## Package ownership

The [workspace](pnpm-workspace.yaml) lists current packages. The [proposed file tree](docs/implementation.md#proposed-file-tree) shows the planned layout.

| Current package | Planned changes |
| --- | --- |
| `packages/tee` | Keep the beta Go enclave and parent until the Rust replacements pass their tests. |
| `packages/policies` | Keep the beta feed files and roots. Check the feeds with `pnpm --dir packages/policies verify`. |
| `packages/circuits` | Keep the beta observation circuit and consumers. [#34](https://github.com/0xjimmy/nanofetch/issues/34) owns the registration circuit in `packages/circuit`. |
| `packages/circuits/consumers` | [#35](https://github.com/0xjimmy/nanofetch/issues/35) owns the planned EVM and Solana code in `packages/contracts`. |
| `packages/sdk` and `packages/service` | The Worker and web app use the SDK through a workspace link. |
