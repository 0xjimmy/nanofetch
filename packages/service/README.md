# NanoFetch service

The service combines the Cloudflare Worker, the Hono and Preact web app, and the TypeScript SDK.
The [V1 API](../../docs/api.md) uses the same origin as the web app.

## Run the service locally

Use Node.js 24 or later, Bun 1.5.0, and the pnpm version in the root package.
Run these commands from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open <http://127.0.0.1:5173>. Press Ctrl+C to stop both servers.

| Command | What starts |
| --- | --- |
| `pnpm dev` | The service and the EC2 stub |
| `pnpm dev:service` | The service with an in-memory gateway |
| `pnpm dev:ec2` | The EC2 stub at <http://127.0.0.1:8080> |
| `pnpm dev:prod` or `pnpm dev:service:prod` | The local web app with a remote V1 API |

Use `HOST` and `PORT` to change the service address. Use `EC2_PORT` to change the stub port.
The launcher sets `NANOFETCH_EC2_URL` when it starts both servers.
If you start the servers separately, set this variable on the service to check the stub.

The mock gateway generates synthetic observations. It cannot prove that an enclave collected data.
Check `/v1/health` for the collector state. The stub responds to `GET /health`.
It returns HTTP 501 for `POST /observe` until the [Rust parent](https://github.com/0xjimmy/nanofetch/issues/33) replaces it.

## Use a remote API

Remote mode sends all `/v1/*` requests to the selected origin, including POST requests and API credentials.
Use a trusted origin. The default is `https://nanofetch.dev`.

```sh
NANOFETCH_API_ORIGIN=http://127.0.0.1:9000 pnpm dev:prod
```

The service also accepts `NANOFETCH_PROD_URL` if you omit `NANOFETCH_API_ORIGIN`.
Set `NANOFETCH_DEV_MODE=prod` to select remote mode without the command flag.
The server reads feeds, policies, history, and health from the remote API.
If that API fails or returns incompatible data, the affected pages return HTTP 503.
The playground still uses test payment headers and checks mock receipts only.

## Build and test

Run `pnpm build` to generate the CSS, browser assets, and server module.
The build writes the home page and docs to `dist/public`. The Worker imports `dist/server/index.js` for dynamic pages.

- Run `pnpm test` for the service and CLI tests.
- Run `pnpm check` for the full workspace checks.
- After a build, run `pnpm --dir packages/service run preview` to serve the build on port 4173.
- After a build, run `pnpm --dir packages/service run dev:worker` to test the Worker with Wrangler.

Wrangler uses `mock-local` mode. The Worker returns HTTP 503 for API requests and dynamic pages without a configured backend.
