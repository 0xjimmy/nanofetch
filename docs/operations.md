# NanoFetch Operations & Day-2 Runbooks

Operational procedures for running NanoFetch in production (`nanofetch.0xjimmy.xyz` or self-hosted variants).

## 1. Rotate the Pinned HTTPS CA Bundle (Zero-Downtime)

When `curl.se` publishes a new Mozilla CA root bundle:

```bash
# 1. Fetch & verify the new bundle checksum, pin it in nanofetch.config.json,
#    and retain the previous CA digest in additionalTrustedHashes during overlap:
pnpm nf variant sync --bump-ca latest --keep-previous-ca

# 2. Verify all offline checks pass
pnpm check

# 3. Redeploy the stage (uploads new cacert-YYYY-MM-DD.pem to S3, updates TRUSTED_CA_HASHES on Gateway & Verifier)
pnpm nf deploy --stage production --stop-after-verify
```

After old observations age out of active consumption (or whenever you want to retire the previous CA bundle), remove the old digest from `trust.ca.additionalTrustedHashes` in `nanofetch.config.json`, run `pnpm nf variant sync`, and redeploy.

---

## 2. Update Feed Policies Without Rebuilding EC2

- **Live via Admin Panel:** Sign in at `<appUrl>/admin` -> **Policies** -> add, edit, or toggle feeds. Changes write to D1 immediately and apply to `/v1/policies` and `/v1/observe`.
- **Via Git (`packages/policies/feeds/*.json`):**
  ```bash
  pnpm nf variant sync --fix
  pnpm check
  pnpm nf deploy --stage production --stop-after-verify
  ```
  `deploy` syncs `feeds/` to S3 with `--delete` and skips rebuilding the Nitro EIF because `tee-src.tar.gz`'s SHA-256 is unchanged.

---

## 3. Rotate Internal & Operator Secrets

Never print or commit secrets. Inspect status without revealing values:
```bash
pnpm nf secrets status --stage production
```

Rotate any internal SST secret (`ProverToken`, `FleetControlToken`, `BbVerifierToken`, `MppSecretKey`, `AuthSecret`):
```bash
pnpm nf secrets rotate ProverToken --stage production
pnpm nf deploy --stage production --stop-after-verify
```
> **Note:** Rotating `ProverToken` automatically stages the new token over private AES256 S3 to `/opt/nanofetch/prover-token.env` (`chmod 600`) on EC2 and immediately deletes the temporary S3 object. Rotating `AuthSecret` signs out active `/admin` sessions.

---

## 4. Manage API Keys & Remote D1 Migrations

Apply SQL migrations idempotently (`0001_init.sql`, `0002_admin_and_auth.sql`):
```bash
pnpm nf d1 migrate --stage production
```

Manage API keys from the CLI (or via `/admin` -> **API Keys**):
```bash
pnpm nf keys create --stage production --label "partner-bot" --quota 5000
pnpm nf keys list --stage production
pnpm nf keys revoke --stage production --key-hash <64-char-sha256>
```

---

## 5. Upgrade the Nitro Enclave Image (PCR0–PCR2 Rotation)

Only needed when modifying Go code inside `packages/tee/enclave` or `packages/tee/protocol`:

1. Reproduce measurements on an x86-64 Linux host with Docker + pinned Amazon Linux 2023 Nitro CLI (`1.5.3-0.amzn2023`):
   ```bash
   cd packages/tee
   docker build --platform linux/amd64 -f build/Dockerfile --target enclave -t nanofetch-enclave:release .
   nitro-cli build-enclave --docker-uri nanofetch-enclave:release --output-file /tmp/nanofetch.eif > measurements.json
   ```
2. Regenerate the bundled catalog & verify:
   ```bash
   pnpm nf variant sync
   pnpm check
   ```
3. Commit the updated `packages/tee/measurements.json` and `catalog.generated.ts`, then deploy to staging first (`--verify-mode full-zk`) before merging to `main`.

---

## 6. Upgrade Noir Circuits / Barretenberg Verification Keys

Only needed when modifying `packages/circuits/`:

1. Build a reproducible x86-64 proof release:
   ```bash
   pnpm nf proof build --docker --force
   ```
2. Update VK SHA-256 pins in `nanofetch.config.json` and regenerate `packages/service/web/src/lib/verification/trust.generated.ts`:
   ```bash
   pnpm nf variant sync --proof-release packages/circuits/target/release --update-vk-pins
   pnpm check
   ```
3. Tag `circuits-v<version>` to publish the verified tarball + `.sha256` via [`.github/workflows/release-proofs.yml`](../.github/workflows/release-proofs.yml), set `trust.proofRelease.url` and `sha256` in `nanofetch.config.json`, and deploy.

---

## 7. Verify Archived Observations Offline

- **In the browser:** Open `<appUrl>` -> **Archive** -> select any observation -> click **Verify in browser** (runs Barretenberg 6.0.0 WASM offline with pinned VKs in `trust.generated.ts`, zero gateway requests).
- **Via CLI (zero AWS/network needed):**
  ```bash
  packages/tee/scripts/verify-zk.sh <absolute-zk-dir> historical
  ```

---

## 8. Troubleshooting Matrix

| Symptom | Likely Cause | Resolution |
| --- | --- | --- |
| `deploy` exits `2` immediately | AWS CLI or Wrangler not authenticated | Run `aws sso login` (or `aws configure`) and `wrangler login` (or export `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_DEFAULT_ACCOUNT_ID`). Check with `pnpm nf doctor`. |
| `aws:vcpu-quota` blocker in `doctor` | Account has < 8 On-Demand Standard vCPUs (`L-1216C47A`) | Request an EC2 quota increase for `L-1216C47A` in AWS Service Quotas, or switch `aws.region`. |
| `/v1/health` shows `d1Ready: false` | D1 migrations not applied | Run `pnpm nf d1 migrate --stage <stage>`. |
| `/admin` returns `503 admin_not_configured` | `ADMIN_EMAILS` empty or `AuthSecret` missing | Set `ADMIN_EMAILS` (env or `nanofetch.config.json`) and run `pnpm nf secrets ensure --stage <stage>` + `pnpm nf deploy`. |
| `/admin` magic link not received | `AuthResendKey` unset or unverified sender domain | Check the Worker email binding, Cloudflare sender domain and verified destination on Free. For Resend, verify the sender domain and set `AUTH_RESEND_KEY` SST secret; in local sandbox, read the link directly from terminal output. |
| `verify-deploy` fails `prover-proxy:health` after deploy | EC2 was stopped by `NitroFleet` idle timer or `--stop-after-verify` | Run `pnpm nf verify-deploy --stage <stage> --mode fleet` or wake the host via an authorized `/v1/observe` request. |
| `Enclave PCR mismatch!` during `deploy` | Local enclave code modified without updating `measurements.json` | Do **not** ignore. Either revert enclave edits or follow [Section 5](#5-upgrade-the-nitro-enclave-image-pcr0pcr2-rotation). |
