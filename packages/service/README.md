# NanoFetch beta gateway

See the [V1 gateway specification](../../docs/gateway.md) for the replacement service.

The Worker serves the web app (`/` Home, `/playground` Playground & browser verifier, `/docs` Docs, `/status` Status) and the Admin Panel at `/admin`. Use `/openapi.json` for the HTTP API and `/llms.txt` for discovery. The gateway verifies the proof before it settles a purchase or consumes quota.

A Durable Object queues new observations and controls the EC2 host through an authenticated AWS endpoint. The verifier Lambda runs independently. D1 stores metadata, API keys, purchases and receipts. R2 stores proof envelopes under `observations/zk-nitro-v3/`. Archive reads can complete while EC2 is stopped.

Run `pnpm nf sandbox --smoke-test` from the repository root to exercise a local observation. The sandbox uses simulated proofs. Run `pnpm --dir packages/service check` to test the gateway and build the Worker and web application.
