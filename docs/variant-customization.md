# Launching a Custom NanoFetch Variant

NanoFetch separates cryptographic protocol invariants from operator configuration so you can fork and launch your own oracle (custom HTTPS feeds, custom pricing/payment network, custom branding/domain) **without rebuilding the Nitro enclave EIF or Noir circuits**.

## Customization Blast-Radius Matrix

| Layer | What you customize | Rebuild EIF (PCR0–2)? | Rebuild Circuits (VKs)? | Redeploy required? |
| --- | --- | --- | --- | --- |
| **Layer 0: Live Admin Panel (`/admin`)** | Add/edit/disable feed policies, toggle API keys / x402 / MPP, change x402 & MPP USD prices independently, switch payment network (`base-sepolia-usdc`, `base-mainnet-usdc`, custom EIP-3009), manage API keys | **No** | **No** | **No** *(persisted live in D1)* |
| **Layer 1: Declarative Config (`nanofetch.config.json` + `feeds/`)** | Variant ID, branding/name/tagline/theme color, default feed catalog, CA bundle date/pins, AWS region & instance type, fleet idle timeout, custom Cloudflare domain, default payment/auth config | **No** | **No** | `pnpm nf variant sync` + `pnpm nf deploy` |
| **Layer 2: Enclave Code (`packages/tee/enclave` or `protocol`)** | New extraction operators, TLS/HTTP framing rules, wire format changes | **Yes** *(updates `measurements.json`)* | Only if public inputs change | Full EIF build + PCR pin update |
| **Layer 3: ZK Circuits (`packages/circuits`)** | Circuit constraints, curve/hash profile, Barretenberg version | Only if attestation layout changes | **Yes** *(updates VK pins + `trust.generated.ts`)* | `pnpm nf proof build` + `--update-vk-pins` |

> **Keep Layer 1 free of EIF/circuit rebuilds:** Never modify wire domain tags (`nanofetch:policy:v1`, `nanofetch:observe:v2`, `nanofetch:feed-id:v1`, `User-Agent: NanoFetch/2`) when customizing a variant. Keeping those tags preserves identical `PCR0–PCR2` and Barretenberg VKs across all forks.

---

## Fork-and-Launch Checklist (5 Steps)

### 1. Edit [`nanofetch.config.json`](../nanofetch.config.json)
Update your variant identity, domain, defaults, and admin allowlist:

```json
{
  "variant": {
    "id": "acme-oracle",
    "name": "Acme Oracle",
    "shortMark": "A",
    "tagline": "Verifiable Commodity & FX Feeds",
    "description": "Attested HTTPS oracle powered by AWS Nitro + Barretenberg.",
    "themeColor": "#0f172a"
  },
  "cloudflare": {
    "productionDomain": "oracle.acme.example",
    "compatibilityDate": "2026-12-01"
  },
  "gateway": {
    "admin": {
      "emails": ["ops@acme.example"],
      "emailFrom": "Acme Oracle Admin <no-reply@acme.example>"
    }
  }
}
```
Set `cloudflare.productionDomain` to `""` if you want to deploy on your free `*.workers.dev` subdomain without a custom DNS zone.

### 2. Add Custom HTTPS Feed Policies
You have two ways to add feeds:

- **Option A — Live via Admin Panel (`/admin`)**: Sign in with your allowlisted Email or Passkey and create policies directly in the browser. They take effect immediately in `/v1/policies` and `/v1/observe` (sent as inline policies to the EC2 prover with policy snapshots preserved in R2).
- **Option B — Checked-in JSON files (`packages/policies/feeds/` or a custom `feeds.dir`)**:
  1. Add a draft policy JSON (you can omit `feedId`):
     ```json
     {
       "version": 1,
       "name": "coingecko-spot-eth-usd",
       "description": "CoinGecko simple ETH/USD spot price",
       "request": {
         "method": "GET",
         "url": "https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd"
       },
       "output": [
         { "name": "price", "type": "u128", "scale": 8, "expr": "dec($.ethereum.usd, 8)" }
       ],
       "time": { "mode": "fetch", "maxRequestDurationMs": 10000 }
     }
     ```
  2. Run `pnpm nf variant sync --fix` to compute missing `feedId` hashes with the Go enclave validator and regenerate `catalog.generated.ts` and `variant.generated.ts`.
  3. Set `feeds.defaultFeed` in `nanofetch.config.json` to your new feed name.

### 3. Customize Payments & Access Controls
Choose any combination of API keys, x402, and MPP—either in `nanofetch.config.json` (defaults) or live in `/admin`:

- **API-key only (private/internal oracle):**
  Set `auth.apiKey.enabled = true`, `auth.x402.enabled = false`, `auth.mpp.enabled = false`.
- **Base Mainnet USDC with independent protocol pricing:**
  ```json
  "auth": {
    "apiKey": { "enabled": true },
    "x402": { "enabled": true, "priceUsd": "0.02" },
    "mpp": { "enabled": true, "priceUsd": "0.015" }
  },
  "payments": {
    "preset": "base-mainnet-usdc",
    "recipient": "0xYourTreasuryAddress000000000000000000000",
    "realm": "acme-oracle",
    "facilitatorUrl": "https://x402.org/facilitator"
  }
  ```
- **Custom EIP-3009 EVM Token / Chain:**
  Set `"preset": "custom"` and fill `payments.custom`:
  ```json
  "payments": {
    "preset": "custom",
    "custom": {
      "chainId": 42161,
      "name": "Arbitrum One",
      "symbol": "USDC",
      "address": "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
      "decimals": 6,
      "eip712Name": "USD Coin",
      "eip712Version": "2"
    },
    "recipient": "0xYourTreasuryAddress000000000000000000000",
    "facilitatorUrl": "https://your-facilitator.example"
  }
  ```

### 4. Validate Locally (Zero Cloud Needed)
```bash
pnpm nf variant sync
pnpm check
pnpm nf sandbox
```
Open `http://127.0.0.1:5173/` and `http://127.0.0.1:5173/admin` to inspect your branding, feeds, pricing, and 402 payment terms.

### 5. Deploy Your Variant
Authenticate AWS CLI and Wrangler first (see [Self-Hosting Guide](self-hosting.md#prerequisites--mandatory-provider-auth)), then:
```bash
pnpm nf doctor --tier hosted --stage production
pnpm nf deploy --stage production --tier hosted --stop-after-verify
```
Or configure your fork's GitHub Environment secrets and trigger [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml).
