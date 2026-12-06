# Autonomous Agent Self-Hosting Runbook

This runbook defines the deterministic, non-interactive command contract for AI agents deploying, customizing, verifying, or tearing down NanoFetch.

Every `pnpm nf` subcommand supports `--json` and deterministic exit codes:
- `0`: success / ready
- `1`: fixable local error, schema drift, or verification failure
- `2`: missing provider authentication, missing required CLI tool, or AWS quota blocker (stop and ask the operator to authenticate!)

---

## Mandatory Safety Invariants

1. **Never bypass or synthesize credentials.** If `pnpm nf doctor` or `pnpm nf deploy` exits `2` due to missing AWS CLI or Wrangler/Cloudflare auth, **stop immediately** and ask the human operator to run `aws sso login` / `wrangler login` (or provide CI secrets).
2. **Never log, print, or commit secrets.** Never inspect or echo SST secret values (`ProverToken`, `FleetControlToken`, `BbVerifierToken`, `MppSecretKey`, `AuthSecret`, `AuthResendKey`, `AdminApiToken`, `DemoApiKey`) or raw API keys into commits, logs, or issue comments.
3. **Never trust prover-supplied measurements or VKs.** `PCR0–PCR2` come exclusively from `packages/tee/measurements.json`; Barretenberg VK SHA-256 pins come exclusively from `nanofetch.config.json` and `packages/service/web/src/lib/verification/trust.generated.ts`. Never overwrite pins to silence a mismatch unless the user explicitly requested an enclave or circuit upgrade.
4. **Never leave idle EC2 instances running.** Always deploy with `--stop-after-verify` (enabled by default when `aws.fleet.enabled` is `true`) and verify zero orphans after tearing down temporary stages.
5. **Never touch `production` without explicit confirmation.** Deploying to or destroying `--stage production` requires explicit user intent; `destroy --stage production` additionally requires `--confirm-production=<variant-id>-production`.

---

## Standard Agent Workflows

### Workflow A: Local Verification & Sandbox Smoke Test (Zero Cloud)
```bash
pnpm install --frozen-lockfile
pnpm nf doctor --tier sandbox --json
pnpm check
pnpm nf sandbox --smoke-test --json
```

### Workflow B: Customize a Variant (Feeds / Pricing / Branding)
1. Edit [`nanofetch.config.json`](../nanofetch.config.json) (validated against [`nanofetch.config.schema.json`](../nanofetch.config.schema.json)).
2. Add or edit feed JSON files in `feeds.dir` (default `packages/policies/feeds/`).
3. Sync & verify:
   ```bash
   pnpm nf variant sync --fix --json
   pnpm check
   pnpm nf sandbox --smoke-test --json
   ```

### Workflow C: Deploy a Stage (`prover-only` or `hosted`)
```bash
# 1. Estimate cost and report to operator before provisioning billable resources
pnpm nf cost --tier hosted --json

# 2. Run preflight (exit 2 => stop & ask operator to authenticate AWS CLI / Wrangler)
pnpm nf doctor --tier hosted --stage <stage> --json

# 3. Ensure pinned proof release exists
pnpm nf proof fetch --json
# If exit != 0 and operator approves local Docker build:
# pnpm nf proof build --docker --force --json

# 4. Dry-run first to verify secrets and inputs without cloud mutations
pnpm nf deploy --stage <stage> --tier hosted --dry-run --json

# 5. Execute idempotent deploy (auto-provisions SST secrets, uploads S3 artifacts,
#    verifies PCR0-2, applies D1 migrations, verifies live endpoints, stops EC2)
pnpm nf deploy --stage <stage> --tier hosted --stop-after-verify --json
```
Read the redacted manifest written to `.tmp/deployments/<variant>-<stage>.json` to report `appUrl`, `proverProxyUrl`, `verifierUrl`, and verified `trust` pins back to the user.

### Workflow D: Post-Deploy Deep Verification
```bash
# Lightweight health + PCR/VK pin check
pnpm nf verify-deploy --stage <stage> --mode health --json

# Full cold + warm cached-chain ZK observation probe (wakes EC2 if running)
pnpm nf verify-deploy --stage <stage> --mode full-zk --json
```

### Workflow E: Teardown & Zero-Orphan Proof
```bash
# Non-production stage
pnpm nf destroy --stage <stage> --yes --json

# Production stage (only when explicitly requested by user)
pnpm nf destroy --stage production --confirm-production=<variant>-production --json
```
Confirm `"ok": true` and `"remainingOrphans": []` in the JSON output before reporting completion.
