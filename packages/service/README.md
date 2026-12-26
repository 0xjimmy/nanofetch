# NanoFetch service

The Cloudflare Worker serves the [HTTP API](../../docs/api.md) and a Hono and Preact app on one origin.
The app imports [`@nanofetch/sdk`](../sdk/src/index.ts) from the workspace. See the [frontend guidelines](../../docs/frontend.md) for component, signal, and `0xjimmy/preact` registry conventions.

## Run locally

Use Node.js 24, Bun 1.5, and the pnpm version in the root package.
Run these commands from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open <http://127.0.0.1:5173>. Check `/api/health` for the collector state.
The EC2 stub answers at <http://127.0.0.1:8080/health>. Press Ctrl+C to stop both servers.

- `pnpm dev:service` runs the service alone. Set `HOST` and `PORT` to change its address.
- `pnpm dev:ec2` runs the stub alone. Set `EC2_PORT` to change its port.
  If you start them separately, set `NANOFETCH_EC2_URL` on the service to enable the probe.
- `pnpm dev:prod` and `pnpm dev:service:prod` forward `/api/*` requests and credentials to a remote API.
  Set `NANOFETCH_API_ORIGIN` to a trusted origin. It defaults to `NANOFETCH_PROD_URL` or `https://nanofetch.dev`.
  If the API fails or returns invalid data, affected pages return HTTP 503.

The local gateway stores synthetic chart and observation data in memory.
In Builder, **Fetch response** calls an approved public source or reuses its unsigned preview for up to 24 hours.
Use pasted JSON to inspect a custom source without sending its request.
Builder generates integration code. It does not submit a payment.
Outside `mock-local` mode, the Worker returns HTTP 503 for routes that require the observation store.
The preview endpoint works independently of that store.

## Find the code

| Path | Purpose |
| --- | --- |
| `src/app.tsx`, `src/client.ts` | Hono routes and island hydration |
| `src/cloudflare/` | Worker, scheduled events, pool coordinator, and mock store |
| `src/routes/` | Pages, API handlers, and playground verifier worker |
| `src/ui/` | Layout, copied components, helpers, and styles |
| `tooling/` | Build, dev server, Preact runtime, and UI installer |
| `migrations/0001_init.sql` | Initial D1 schema |

Run `pnpm build` to write assets and static pages to `dist/public` and the Fetch handler to `dist/server/index.js`.
Run `pnpm --dir packages/service run preview` to serve the build on port 4173.
Use `pnpm --dir packages/service run dev:worker` to test it with Wrangler.
Run `pnpm test` for the SDK, service, and CLI tests. Run `pnpm check` for all workspace checks.
