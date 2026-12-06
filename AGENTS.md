# NanoFetch Agent Instructions

NanoFetch uses Go for the measured enclave, EC2 parent and gnark circuit. The Solidity, Rust and browser consumers check one observation proof. The Cloudflare gateway serves the web app (`/`, `/playground`, `/docs`, `/status`) and Admin Panel (`/admin`).

## Canonical Entry Points
- Declarative variant & infrastructure config: [`nanofetch.config.json`](nanofetch.config.json) (schema: [`nanofetch.config.schema.json`](nanofetch.config.schema.json))
- Unified AWS + Cloudflare SST v4 stack: [`sst.config.ts`](sst.config.ts)
- Self-hosting & operations CLI: `pnpm nf <command>` ([`scripts/nf.ts`](scripts/nf.ts))
- Human self-hosting guide: [`docs/self-hosting.md`](docs/self-hosting.md)
- Variant customization guide: [`docs/variant-customization.md`](docs/variant-customization.md)
- Day-2 operations runbooks: [`docs/operations.md`](docs/operations.md)
- Autonomous agent deployment runbook: [`docs/self-hosting-agent.md`](docs/self-hosting-agent.md)

## Required Verification Commands
Install the local hook with `pnpm hooks:install`. It runs `pnpm check:local` on the staged files before each commit. The command runs these checks:
```bash
pnpm check                 # All package tests, builds, scripts typecheck/tests, and variant sync --check
pnpm check:infra           # Root SST v4 TypeScript check (requires prior 'pnpm sst:install')
pnpm nf sandbox --smoke-test
```

If you edit `nanofetch.config.json`, `packages/policies/feeds/*.json`, or `packages/tee/measurements.json`, regenerate derived artifacts with:
```bash
pnpm nf variant sync
```

## Non-Negotiable Security & Operations Rules
1. **Provider auth pre-check:** Never deploy or destroy without verified AWS CLI auth (`aws sts get-caller-identity`) and, for `hosted` tier, verified Wrangler/Cloudflare auth (`wrangler whoami` / `CLOUDFLARE_API_TOKEN`). Always run `pnpm nf doctor --tier <tier> --json` first; exit code `2` is a hard stop requiring user auth.
2. **Never commit or echo secrets:** `.env`, `.env.*` (except `.env.example` / `.env.selfhost.example`), `.tmp/`, and `.sst/` are gitignored. Use `pnpm nf secrets ensure --stage <stage>` to provision SST secrets without printing values.
3. **Never weaken cryptographic pins:** Never alter `PCR0–PCR2` in `packages/tee/measurements.json`, CA digests in `nanofetch.config.json`, or VK pins in `packages/service/web/src/lib/verification/trust.generated.ts` unless performing an explicit enclave/circuit upgrade or CA rotation.
4. **Admin authentication:** `/admin` uses Auth.js with **Email (Cloudflare Email Sending or Resend) + Passkey (`WebAuthn`) only**, strictly gated by `ADMIN_EMAILS`. Do not add password login or weaken same-origin CSRF checks.
5. **Prevent runaway AWS spend:** Always deploy with `--stop-after-verify` when fleet control is enabled, and always tear down temporary stages with `pnpm nf destroy --stage <stage> --yes`.
6. **Production target:** Merging to `main` deploys to `nanofetch.0xjimmy.xyz` via [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml). Do not deploy directly to `production` from a local dev branch unless explicitly instructed by the user.
