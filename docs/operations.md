# NanoFetch Operations & Day-2 Runbooks

Operational procedures for running NanoFetch in production (`nanofetch.dev` or self-hosted variants).

## Production domain

Use [nanofetch.dev](https://nanofetch.dev) for new clients. Both domains use the
`nanofetch-production-gatewayappscript` Worker. SST owns the existing
`GatewayAppDomain` binding for `nanofetch.0xjimmy.xyz`. Keep the apex binding
and redirect rule in Cloudflare. Do not add an SST alias or a second redirect.

### Roll out the public URL

1. Check DNS and TLS on both hosts. Check that Cloudflare redirects only the old
   public pages (`/`, `/docs`, `/playground`, `/status`). Keep paths and queries.
   Keep `/admin`, `/api/auth/*`, `/v1/*`, `/openapi.json` and `/llms.txt` on both hosts.
2. Keep the existing GitHub `production` variables during rollout. The new code
   accepts the old `NANOFETCH_DOMAIN` value and sets `AUTH_URL=https://nanofetch.dev`.
   Older revisions use that variable for the SST binding. Do not point them at the apex.
3. With production credentials and the same environment as the Deploy workflow,
   run the checks below. Stop on any failure or unexpected resource change.
   Check that D1 has no pending migrations. The workflow runs the migration command.

   ```bash
   pnpm nf doctor --tier hosted --stage production --service-only --json
   aws sts get-caller-identity
   pnpm exec wrangler whoami
   NANOFETCH_SERVICE_ONLY=1 pnpm exec sst diff --stage production --target GatewayApp
   ```

4. After review, the merge to `main` starts CI and the service-only deployment.
   Check both hosts again. Check the canonical links on the four public pages.
   Remove the old `NANOFETCH_DOMAIN` override after rollout to use the config default.
   Leave `VITE_API_URL` unset for same-origin requests.
5. Sign in at `https://nanofetch.dev/admin` by email and register a new passkey.
   Sessions and passkeys stay on their original host. Keep existing passkeys.
   Use the original host to finish outstanding sign-ins and payment retries.

### Change the sender separately

Keep `AUTH_EMAIL_FROM=login@nanofetch.0xjimmy.xyz` until you verify outbound mail.
The catch-all forwards incoming mail, including `james@nanofetch.dev`.
It does not authorize outbound mail.

1. Set up [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/get-started/send-emails/)
   for `nanofetch.dev`. Check the DNS records and keep Email Routing active.
2. Run `pnpm exec wrangler email sending list nanofetch.dev`. Require an exact
   `nanofetch.dev` row with `enabled` set to `yes`. Verify delivery from
   `login@nanofetch.dev` to an existing admin before changing the variable.
3. Set the GitHub `production` variable `AUTH_EMAIL_FROM=login@nanofetch.dev`.
   Run the Deploy workflow on `main` with stage `production`, tier `service-only`
   and verification mode `service`. Test a sign-in. Keep `ADMIN_EMAILS` unchanged.

To roll back, restore the previous sender and run the same workflow.
For a code rollback, restore the old hostname override before reverting this change.
Keep both bindings. Disable the page redirect only if the old site must serve pages
again. Do not destroy the stage or restore the database.

## 1. Rotate the Pinned HTTPS CA Bundle (Zero-Downtime)

When `curl.se` publishes a new Mozilla CA root bundle:

```bash
# 1. Fetch & verify the new bundle checksum, pin it in nanofetch.config.json,
#    and retain the previous CA digest in additionalTrustedHashes during overlap:
pnpm nf variant sync --bump-ca latest --keep-previous-ca

# 2. Verify all offline checks pass
pnpm check

# 3. Redeploy the stage (uploads new cacert-YYYY-MM-DD.pem to S3, updates TRUSTED_CA_HASHES on Gateway & Verifier)
pnpm nf deploy --stage qualification --stop-after-verify
```

After old observations age out of active consumption (or whenever you want to retire the previous CA bundle), remove the old digest from `trust.ca.additionalTrustedHashes` in `nanofetch.config.json`, run `pnpm nf variant sync`, and redeploy.

---

## 2. Update Feed Policies Without Rebuilding EC2

- **Live via Admin Panel:** Sign in at `<appUrl>/admin` -> **Policies** -> add, edit, or toggle feeds. Changes write to D1 immediately and apply to `/v1/policies` and `/v1/observe`.
- **Via Git (`packages/policies/feeds/*.json`):**
  ```bash
  pnpm nf variant sync --fix
  pnpm check
  pnpm nf deploy --stage qualification --stop-after-verify
  ```
  `deploy` syncs `feeds/` to S3 with `--delete` and skips rebuilding the Nitro EIF because `tee-src.tar.gz`'s SHA-256 is unchanged.

---

## 3. Rotate Internal & Operator Secrets

Never print or commit secrets. Inspect status without revealing values:
```bash
pnpm nf secrets status --stage production
```

Rotate any internal SST secret (`ProverToken`, `FleetControlToken`, `VerifierToken`, `MppSecretKey`, `AuthSecret`):
```bash
pnpm nf secrets rotate ProverToken --stage qualification
pnpm nf deploy --stage qualification --stop-after-verify
```
> **Note:** Rotating `ProverToken` automatically stages the new token over private AES256 S3 to `/opt/nanofetch/prover-token.env` (`chmod 600`) on EC2 and immediately deletes the temporary S3 object. Rotating `AuthSecret` signs out active `/admin` sessions.

---

## 4. Manage API Keys & Remote D1 Migrations

Apply SQL migrations idempotently in numerical order:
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

## Install proof parameters

Obtain the manifest hash and VK hash from the reviewed ceremony record. Pin both in the variant configuration. Run `pnpm nf variant sync` and `pnpm nf proof fetch`. The installer checks each artifact before it activates a release. A verifier-only install uses `pnpm nf proof fetch --verifier-only`. The release mirror contains the verifier archive and numbered prover archive parts. To install a mirror, run `sha256sum -c SHA256SUMS`, extract `cat prover.tgz.part* | tar -xz -C "$RELEASE_DIR"` and run `pnpm nf proof verify --dir "$RELEASE_DIR"` against the independent pins.

Before cutover, stop new observations at the ingress. Keep job status and receipt reads available. Wait for active and queued jobs to finish. Reconcile pending purchases with their original authorization. Run the forward D1 migrations, deploy the approved release, verify a fresh observation and enable new requests. Keep customer, quota and receipt records.

Archive verification uses the expected policy and challenge, the signed observation time and the CA acceptance interval. [Native command](../packages/circuits/README.md)

## Restore the production prover

Run the GitHub Deploy workflow on `main` with stage `production`, tier `hosted`, verification mode `full-zk`, and `stop_after_verify` enabled. The deployment stops the new instance after it verifies a proof. After the workflow succeeds, start the instance from the deployment summary. Check `/v1/health` for a reachable prover with ZK enabled. Production does not stop the instance when the queue is empty. EC2 compute charges continue while the instance runs.

## Measure a temporary host

Run `pnpm nf verify-deploy --stage qualification --mode full-zk --benchmark --json` on an isolated deployment. It stops and starts the host five times and submits 100 sequential requests. Each sample uses fresh HTTPS data and a new challenge. It records the time to readiness, time through first verification, fetch and proof durations, and peak worker RSS. The command stops the host when the measurements finish. Check the Spot quote for the host's actual zone and interval. EBS storage and applicable public address charges are separate from running-instance time.

A merge to `main` runs the fast service & web build CI (`.github/workflows/ci.yml`), followed by an automatic Cloudflare `--service-only` deploy (`GatewayApp` Worker, web assets from CI, and D1 migrations) without touching or waking AWS EC2. Use manual `workflow_dispatch` on `CI` (`run_proof_verification=true`) to verify the archived proof on Go, EVM, and Solana in GitHub Actions, and manual `workflow_dispatch` on `Deploy` (`hosted` or `prover-only`) or `pnpm nf deploy --stage <stage> --tier hosted --stop-after-verify` whenever updating AWS Nitro infrastructure, enclave measurements, or proof release parameters.
