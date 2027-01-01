# NanoFetch Agent Instructions

Use the [specification](docs/README.md) and [implementation plan](docs/implementation.md). Target implementation pull requests at `v1`.

The Rust collector signs observations. The Go gnark prover certifies each session once.
The Worker and consumers verify the registration proof and the signed receipts.

## Entry points

- [Configuration](nanofetch.config.json) and [schema](nanofetch.config.schema.json)
- [SST stack](sst.config.ts), [proxy](packages/tee/proxy/handler.ts), and [fleet controller](packages/tee/fleet/handler.ts)
- [Operations CLI](scripts/nf.ts) and [Nitro operations](docs/nitro-operations.md)
- [Policy catalog](packages/service/src/catalog.ts) and [CA bundle tool](scripts/nf/ca.ts)
- [Policy and ABI](docs/policy.md)
- [Registration and receipt verification](docs/protocol.md)
- [Gateway and fleet](docs/gateway.md)
- [Frontend guidelines](docs/frontend.md)

## Required verification

Follow the [workspace instructions](README.md#check-the-workspace). Install the hook with `pnpm hooks:install`.
The hook installs the frozen lockfile and runs `pnpm check:local` on the staged tree.
This command runs `pnpm check`, `pnpm sst:install`, `pnpm check:infra`, the local Worker smoke test,
`pnpm check:nitro`, and `pnpm check:contracts`.
GitHub CI builds the service for pull requests, pushes to `main`, and manual runs.
Only pushes to `main` upload deployment artifacts.
To build and test the Worker separately, run `pnpm nf sandbox --smoke-test`.

Edit the variant in `nanofetch.config.json`. The CLI and SST use the [same loader](scripts/nf/config.ts).
Run `pnpm check` after changes to the configuration, catalog, or release pins.
This command does not regenerate or approve trust pins.

## Security and operations

1. Before deployment or removal, run `pnpm nf doctor --tier hosted --json` with the stage configuration.
   Verify AWS access with `aws sts get-caller-identity` and Cloudflare access with `wrangler whoami`.
   Stop on exit code 2. Resolve the reported authentication, tool, or quota error before retrying.
2. Never commit or print secrets. Keep credentials out of the example files.
   Use `pnpm nf secrets ensure --stage <stage>` to create SST secrets.
3. Change PCR0, PCR1, PCR2, CA digests, or release pins only for an authorized upgrade or CA rotation.
   Keep the signed manifest and the [release checks](scripts/nf/release.ts) intact.
4. Keep Auth.js email and WebAuthn passkey authentication for `/admin`. Allow only addresses in `ADMIN_EMAILS`.
   Use Cloudflare Email Sending or Resend. Do not add passwords or weaken same-origin CSRF checks.
5. Deploy with `--stop-after-verify`. Remove temporary stages with `pnpm nf destroy --stage <stage> --yes`.
   Use the same configuration for both commands.
6. The [deployment workflow](.github/workflows/deploy.yml) deploys `main` to `nanofetch.dev`.
   Never deploy to `production` from a local development branch without explicit user instructions.
