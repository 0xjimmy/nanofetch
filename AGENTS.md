# NanoFetch Agent Instructions

Use the [specification](docs/README.md) and [implementation plan](docs/implementation.md) for work on `v1`. Target implementation pull requests at `v1`.

The running beta uses Go for the measured enclave, EC2 parent and gnark circuit. The Solidity, Rust and browser consumers check one observation proof. The Cloudflare gateway serves the web app (`/`, `/playground`, `/docs`, `/status`) and Admin Panel (`/admin`).

## Canonical Entry Points
- Declarative variant & infrastructure config: [`nanofetch.config.json`](nanofetch.config.json) (schema: [`nanofetch.config.schema.json`](nanofetch.config.schema.json))
- Unified AWS + Cloudflare SST v4 stack: [`sst.config.ts`](sst.config.ts)
- Self-hosting & operations CLI: `pnpm nf <command>` ([`scripts/nf.ts`](scripts/nf.ts))
- [Policy and ABI](docs/policy.md)
- [Registration and receipt verification](docs/protocol.md)
- [Gateway and fleet](docs/gateway.md)
- [Frontend guidelines (Hono + Preact)](docs/frontend.md)
- [Beta operator guides at the branch point](https://github.com/0xjimmy/nanofetch/blob/c7159d7d9f6d605b8b3d3918182b4921fcd52884/README.md)

## Required verification

Follow the [workspace instructions](README.md#check-the-workspace). Install the hook with `pnpm hooks:install`.
The hook installs the frozen lockfile and runs `pnpm check:local` on the staged tree.
This command runs `pnpm check`, `pnpm sst:install`, `pnpm check:infra`, and the local Worker smoke test.
To build and test the Worker separately, run `pnpm nf sandbox --smoke-test`.

Edit the variant in `nanofetch.config.json`. The CLI and SST use the [same loader](scripts/nf/config.ts).
Run `pnpm check` after changes to the configuration, feed files, or measurements.
This checks the configuration and beta policies. It does not regenerate or approve trust pins.

## Non-Negotiable Security & Operations Rules
1. **Provider auth pre-check:** Never deploy or destroy without verified AWS CLI auth (`aws sts get-caller-identity`) and, for `hosted` tier, verified Wrangler/Cloudflare auth (`wrangler whoami` / `CLOUDFLARE_API_TOKEN`). Always run `pnpm nf doctor --tier <tier> --json` first; exit code `2` is a hard stop requiring user auth.
2. **Never commit or echo secrets:** `.env`, `.env.*` (except `.env.example` / `.env.selfhost.example`), `.tmp/`, and `.sst/` are gitignored. Use `pnpm nf secrets ensure --stage <stage>` to provision SST secrets without printing values.
3. **Never weaken cryptographic pins:** Never alter `PCR0–PCR2` in `packages/tee/measurements.json`, CA digests in `nanofetch.config.json`, or proof release pins in `nanofetch.config.json` unless performing an explicit enclave/circuit upgrade or CA rotation.
4. **Admin authentication:** `/admin` uses Auth.js with **Email (Cloudflare Email Sending or Resend) + Passkey (`WebAuthn`) only**, strictly gated by `ADMIN_EMAILS`. Do not add password login or weaken same-origin CSRF checks.
5. **Prevent runaway AWS spend:** Always deploy with `--stop-after-verify` when fleet control is enabled, and always tear down temporary stages with `pnpm nf destroy --stage <stage> --yes`.
6. **Production target:** Merging to `main` deploys to `nanofetch.dev` via [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml). Do not deploy directly to `production` from a local dev branch unless explicitly instructed by the user.
