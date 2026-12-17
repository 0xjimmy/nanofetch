# Self-Hosting NanoFetch

Self-host NanoFetch—or fork and launch your own verifiable HTTPS oracle variant—using a single declarative config ([`nanofetch.config.json`](../nanofetch.config.json)), a unified root [`sst.config.ts`](../sst.config.ts), and the `pnpm nf` CLI.

## Deployment Tiers

| Tier | What runs | Cloud accounts required | Idle monthly cost | Active proving cost | Best for |
| --- | --- | --- | --- | --- | --- |
| **Tier 1: Local Sandbox** (`sandbox`) | Local Node gateway + Demo UI + Admin Panel + simulated observations | **None** | **$0/mo** | **$0/hr** | Evaluating the UI/Admin Panel, prototyping custom feeds, CI smoke tests |
| **Tier 2: Prover-Only** (`prover-only`) | AWS Nitro EC2 + `NitroProverProxy` VPC streaming Lambda + `NitroProofVerifier` stateless Lambda + `NitroFleetControl` + S3 | **AWS only** | **~$2.45/mo** *(30 GB gp3 EBS + S3; EC2 stopped idle)* | **$0.2564/hr on 6 Dec 2026 in us-east-1c** *(`c8a.4xlarge`)* | Direct prover integrations, backend services, custom gateways |
| **Tier 3: Full Hosted** (`hosted`) | Everything in Tier 2 + Cloudflare Worker (`GatewayApp` serving API + Demo UI + `/admin` from one origin), D1, R2, and `NitroFleet` Durable Object | **AWS + Cloudflare** | **~$7.45/mo** *(Workers Paid $5 + EBS $2.40 + S3)* | **$0.2564/hr on 6 Dec 2026 in us-east-1c** *(`c8a.4xlarge`)* | Public or private hosted oracle with an archive, x402/MPP/API keys, and Admin Panel |

Run `pnpm nf cost` (or `pnpm nf cost --tier prover-only --active-hours-per-day 2 --json`) for an itemized estimate using your `nanofetch.config.json`.

> **No Cloudflare Tunnel, Cloudflare Access, or custom DNS zone required.**
> `GatewayApp` calls `NitroProverProxy` (an AWS regional API Gateway endpoint backed by a VPC Lambda with bearer-token auth) over HTTPS, which reaches EC2's static private IP over the private VPC. EC2 exposes **zero** public inbound ports and needs no NAT Gateway ($0/mo idle). Non-production stages and forks default to `*.workers.dev`.

---

## Prerequisites & Mandatory Provider Auth

All cloud actions (`deploy`, `destroy`, `secrets`, `verify-deploy`, `d1 migrate`, `keys`) **verify provider CLI authentication before making any changes** and fail fast with remediation steps if unauthenticated.

### 1. Local Tools
- **Node.js >= 24**, **pnpm 12+**, **Go 1.26+**, **jq**, **openssl**, **tar**
- **Tier 2 & 3:** **AWS CLI v2** (`aws`)
- **Tier 3:** **Wrangler 4+** (`wrangler`, installed automatically via workspace dependencies)

### 2. Authenticate AWS CLI (Required for Tier 2 & Tier 3)
Authenticate before running any deploy or teardown command:

```bash
# Option A: AWS IAM Identity Center (SSO) — recommended
aws sso login --profile <your-profile>
export AWS_PROFILE=<your-profile>
export AWS_REGION=us-east-1

# Option B: Standard IAM credentials / aws configure
aws configure

# Verify authentication:
aws sts get-caller-identity
```

Your AWS account also needs at least **16 vCPUs** of Standard Spot EC2 quota (`L-34B43A08`) in the chosen region for `c8a.4xlarge`. `pnpm nf doctor` checks this automatically.

### 3. Authenticate Wrangler / Cloudflare (Required for Tier 3)
```bash
# Option A: Interactive Wrangler login (bridged automatically into SST)
pnpm --dir packages/service exec wrangler login
pnpm --dir packages/service exec wrangler whoami

# Option B: Explicit Cloudflare API Token (required for headless/CI environments)
# Create a token with: Workers Scripts Edit, D1 Edit, R2 Edit, Account Settings Read
# For a custom domain and Cloudflare email, add Zone Read, Workers Routes Edit, DNS Edit
# on the target zone, and Email Sending Edit on the account.
export CLOUDFLARE_API_TOKEN="<your-token>"
export CLOUDFLARE_DEFAULT_ACCOUNT_ID="<your-32-char-account-id>"
```

Check everything at once before deploying:
```bash
pnpm install
pnpm sst:install
pnpm nf doctor --tier hosted --stage staging
```
Exit codes: `0` = ready, `1` = fixable local/config issue, `2` = auth/quota/tool blocker.

---

## Quickstart by Tier

### Tier 1: Local Sandbox (Zero Cloud Accounts)
Runs the Hono gateway, web app (Home, Playground, Docs, Status), Admin Panel (`/admin`), live HTTPS sandbox fetcher and in-memory archive for simulated observations:

```bash
pnpm install
pnpm nf sandbox
```
- Web App / Home: `http://127.0.0.1:5173/`
- Playground & Browser Verifier: `http://127.0.0.1:5173/playground`
- Docs & Status: `http://127.0.0.1:5173/docs`, `http://127.0.0.1:5173/status`
- Admin Panel: `http://127.0.0.1:5173/admin` (magic sign-in links print directly to the terminal—no Resend key needed!)
- API Health: `http://127.0.0.1:8787/v1/health`

Run a non-interactive end-to-end smoke check (great for CI):
```bash
pnpm nf sandbox --smoke-test
```

#### Local dev against a deployed AWS Nitro stage
Run the local gateway (`:8787`) and Vite dev UI (`:5173`) directly against a live deployed AWS Nitro prover and verifier (loads stage URLs and secrets from SST in memory without writing them to disk, and auto-wakes a stopped EC2 host on demand):

```bash
pnpm nf dev --stage production
# Optional: pre-wake EC2 upfront and stop it on exit
pnpm nf dev --stage production --wake --stop-on-exit
```

### Tier 2: Prover-Only (AWS Only)
```bash
# 1. Confirm AWS CLI auth & tools
pnpm nf doctor --tier prover-only --stage my-prover

# 2. Fetch the authenticated production parameters
pnpm nf proof fetch

# 3. Deploy Nitro EC2, NitroProverProxy, NitroProofVerifier, and NitroFleetControl
pnpm nf deploy --stage my-prover --tier prover-only --stop-after-verify
```
The command outputs `proverProxyUrl`, `verifierUrl`, and `fleetControlUrl`, verifies live enclave `PCR0–PCR2` against [`packages/tee/measurements.json`](../packages/tee/measurements.json), installs the verified proof release, probes `/health`, stops EC2 to keep idle compute at `$0/hr`, and writes a redacted manifest to `.tmp/deployments/<variant>-<stage>.json`.

### Tier 3: Full Hosted (AWS + Cloudflare, Same-Origin UI + Admin Panel)
```bash
# 1. Confirm AWS CLI + Wrangler/Cloudflare auth
pnpm nf doctor --tier hosted --stage staging

# 2. Ensure pinned proof release is ready
pnpm nf proof fetch

# 3. Set your admin allowlist and sender domain
export ADMIN_EMAILS="you@example.com"
export AUTH_EMAIL_FROM="login@oracle.example.com"

# 4. Deploy unified AWS + Cloudflare stack, build UI, run D1 migrations, and verify
pnpm nf deploy --stage staging --tier hosted --stop-after-verify
```

#### Use your own domain and sender

Set `cloudflare.productionDomain` to a hostname in your Cloudflare account. Set
`gateway.admin.emailDelivery` to `"cloudflare"` and add your addresses to
`gateway.admin.emails`. With an empty `gateway.admin.emailFrom`, SST uses
`login@<configured-domain>`. For a staging domain, set `NANOFETCH_DOMAIN`.
To host on `workers.dev`, clear the custom domain and set `gateway.admin.emailFrom`
to a plain address on a domain you control.

SST enables the sender domain and binds email delivery to the Worker. It limits the
binding to the configured sender and admin recipients. A stage can reuse an existing
sender. Teardown keeps the sender domain because other stages may use it.
On Workers Free, register each admin with `pnpm exec wrangler email routing addresses create you@example.com`. Open the confirmation link in that inbox. Check the result with `pnpm exec wrangler email routing addresses list`.
For Resend, set `gateway.admin.emailDelivery` to `"resend"`, configure a verified
sender, and set `AUTH_RESEND_KEY`.

Your single-origin Cloudflare URL serves:
- `/` — Home overview
- `/playground` — Interactive Playground & WASM browser verifier
- `/docs` — Documentation guides & API reference
- `/status` — Service & fleet status
- `/admin` — Admin Panel (Auth.js Email magic link + Passkey sign-in)
- `/v1/*` — Public oracle API (`/v1/health`, `/v1/policies`, `/v1/observe`, `/v1/jobs/:id`, `/v1/archive`, `/v1/verify`)
- `/api/auth/*` — Auth.js Email + Passkey endpoints

---

## Admin Panel & Auth.js (Email + Passkey)

The Admin Panel at `/admin` is served from the **same origin** as the API so Auth.js session cookies stay first-party (`SameSite=Lax`, `HttpOnly`, `Secure`).

- **Supported login methods:** **Email magic link** (Cloudflare Email Sending or Resend) and **Passkey** (`WebAuthn`, enrolled after initial Email sign-in). No password login or third-party OAuth providers are used.
- **Strict allowlist:** Only addresses listed in `ADMIN_EMAILS` (or `gateway.admin.emails` in `nanofetch.config.json`) can request a sign-in email or authenticate. Requests for unlisted emails never trigger outbound email.
- **What you can manage live in `/admin` (persisted in D1, zero EC2 rebuild required):**
  - **Dynamic feed policies:** Add, edit, enable/disable, or delete HTTPS feeds live.
  - **Auth & pricing controls:** Independently toggle API keys, x402, and MPP; set separate USD prices for x402 and MPP; toggle inline policies and demo-key mode.
  - **Payment network settings:** Switch between `base-sepolia-usdc`, `base-mainnet-usdc`, or a custom EIP-3009 EVM token/chain; update recipient address, facilitator URL, realm, and RPC URL.
  - **API key lifecycle:** Issue hashed API keys with quotas, inspect usage, and revoke keys.
- **Headless CI / agent admin access:** Optionally set SST secret `AdminApiToken` to access `/v1/admin/*` via `Authorization: Bearer <token>`.

---

## Production deployment and forks

NanoFetch separates fast Cloudflare service CI/CD from manual AWS Nitro & circuit releases:

- **PR & `main` CI ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)):** Runs variant sync, `@nanofetch/service` typecheck/tests, Worker & Vite web builds, and CLI script tests, then uploads the built `web/dist` artifact on `main`. Heavy Go + EVM + Solana archived proof verification is available on demand via `workflow_dispatch` (or locally via `pnpm proof:qualify`) rather than running on every web/docs change.
- **Automatic deploy on merge to `main` ([`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml), `service-only`):** Runs `pnpm nf deploy --stage production --tier hosted --service-only --verify-mode service`, updating only the Cloudflare `GatewayApp` Worker, web assets, and D1 migrations without touching or waking the AWS Nitro EC2 host.
- **Manual AWS / full-stack deploy (`workflow_dispatch` or `pnpm nf deploy`):** Choose `hosted` (AWS + Cloudflare) or `prover-only` (AWS only) when provisioning a new stage or updating the enclave, circuit release, or AWS infrastructure. EC2 auto-starts on demand via `NitroFleetControl` and stops after idle (`--stop-after-verify`).
- For forks, change `cloudflare.productionDomain` to your own hostname. Clear it to use `*.workers.dev`. Run `pnpm nf variant sync` before the web build. The build uses this hostname for public page metadata and the sitemap.
- For upstream production, follow the [domain rollout procedure](operations.md#production-domain). Cloudflare already has both custom domains.
- **GitHub environment settings for each stage**
  - For AWS OIDC, set `AWS_ROLE_ARN` as an environment variable or secret. The role must trust the repository and its GitHub environment. If the role requires a permissions boundary, set the `AWS_RUNTIME_PERMISSIONS_BOUNDARY` variable to that policy ARN. SST applies it to the instance and Lambda roles under `/<variant>-<stage>/`.
  - For AWS access keys, set `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` as environment secrets.
  - For Cloudflare, store `CLOUDFLARE_API_TOKEN` as a secret and `CLOUDFLARE_DEFAULT_ACCOUNT_ID` as a variable or secret.
  - Admin Panel (optional): `ADMIN_EMAILS`, `AUTH_RESEND_KEY`, `ADMIN_API_TOKEN`
- **Optional GitHub Environment variables:** `AWS_REGION`, `AUTH_EMAIL_FROM`, `MPP_RECIPIENT`, `NANOFETCH_DOMAIN`.
- All internal secrets (`ProverToken`, `FleetControlToken`, `VerifierToken`, `MppSecretKey`, `AuthSecret`) are auto-generated once per stage into SST's encrypted secret backend by `pnpm nf deploy`.

---

## Environment Variables & Secrets Reference

See [`.env.selfhost.example`](../.env.selfhost.example) and the canonical schema in [`scripts/nf/env-schema.ts`](../scripts/nf/env-schema.ts) for every variable, format, scope, and rotation procedure.

| Variable | SST Secret | Auto-generated | Scope | Purpose |
| --- | --- | --- | --- | --- |
| `AWS_REGION` | — | No | AWS, Hosted, CI | AWS deployment region (default `us-east-1`) |
| `CLOUDFLARE_API_TOKEN` | — | No *(bridged locally from `wrangler login`)* | Hosted, CI | Cloudflare API token (Workers, D1, R2, Account Settings) |
| `CLOUDFLARE_DEFAULT_ACCOUNT_ID` | — | No *(auto-detected via `wrangler whoami`)* | Hosted, CI | 32-char Cloudflare account ID |
| `PROVER_TOKEN` | `ProverToken` | **Yes** | AWS, Hosted | Bearer auth: Gateway -> `NitroProverProxy` -> EC2 parent |
| `FLEET_CONTROL_TOKEN` | `FleetControlToken` | **Yes** | AWS, Hosted | Bearer auth: `NitroFleet` DO -> `NitroFleetControl` Lambda |
| `NANOFETCH_VERIFIER_TOKEN` | `VerifierToken` | **Yes** | AWS, Hosted | Bearer auth: Gateway -> `NitroProofVerifier` Lambda |
| `MPP_SECRET_KEY` | `MppSecretKey` | **Yes** | Hosted | HMAC secret for stateless MPP challenges |
| `AUTH_SECRET` | `AuthSecret` | **Yes** | Hosted | Auth.js cookie/token signing secret |
| `ADMIN_EMAILS` | — | No | Hosted, Sandbox | Comma-separated allowlist for `/admin` Email + Passkey login |
| `AUTH_RESEND_KEY` | `AuthResendKey` | No | Hosted | API key for the optional Resend delivery mode |
| `AUTH_URL` | — | Derived | Hosted | SST sets this Worker variable from the public hostname. Do not set it in GitHub. |
| `AUTH_EMAIL_FROM` | — | No | Hosted | Verified sender for magic links. Overrides `gateway.admin.emailFrom`. |
| `ADMIN_API_TOKEN` | `AdminApiToken` | No | Hosted, Sandbox | Optional bearer token for headless `/v1/admin/*` automation |
| `DEMO_API_KEY` | `DemoApiKey` | No | Hosted, Sandbox | Optional pre-seeded demo API key |
| `NANOFETCH_DOMAIN` | — | No | Hosted | Custom Cloudflare hostname override |
| `MPP_RECIPIENT` | — | No | Hosted, Sandbox | Default EVM payment recipient (also editable in `/admin`) |
| `X402_FACILITATOR_URL` | — | No | Hosted, Sandbox | Default x402 facilitator URL (also editable in `/admin`) |
| `PRICE_ZK_USD` | — | No | Hosted, Sandbox | Default observation price in USD (also editable in `/admin`) |

---

## Teardown

Tear down any non-production stage and confirm zero AWS orphans (EC2, EBS, ENI, VPC, SG, S3, IAM):
```bash
pnpm nf destroy --stage staging --yes
```

Tearing down `production` requires an explicit confirmation string:
```bash
pnpm nf destroy --stage production --confirm-production=nanofetch-production
```
