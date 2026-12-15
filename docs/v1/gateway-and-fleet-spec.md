# NanoFetch v1 Gateway, Fleet, Cache & Web UI Specification

**Status:** Canonical Target Specification (`v1`)  
**Applies To:** `packages/gateway`, `packages/web`

---

## 1. Edge Gateway (`packages/gateway` — ~14 Files)

Runs as a single Cloudflare Worker + 1 Durable Object (`FleetDO`) with **no Hono**, **no Auth.js**, and **no WebAuthn server packages**.

### Runtime Dependencies (Exact Pins Only)
- `viem` — EIP-3009 signature verification, ABI helpers, hex/address primitives.
- `mppx` — unified `x402` (`PAYMENT-SIGNATURE` / `PAYMENT-REQUIRED` / `PAYMENT-RESPONSE`) and `MPP` (`Authorization: Payment` / `WWW-Authenticate` / `Payment-Receipt`) payment gate.
- WebCrypto (`crypto.subtle`) — Cloudflare Access JWT JWKS verification & SHA-256 hashing.

### HTTP Routes (Native `URLPattern` Router)

| Route | Auth | Behavior |
| --- | --- | --- |
| `POST /v1/observe` | API key, `x402`, `MPP`, or demo key | Validates feed/policy + CA hash → checks fresh `feedId` cache → checks settled payment replay → enqueues/coalesces in `FleetDO` → verifies proof → archives to R2/D1 → settles payment/quota → returns `ObserveResponse`. |
| `GET /v1/jobs/:id` | Public (opaque job ID) | Returns queued/running/complete status (`202` → `200`) for cold-wake or async observations. |
| `POST /v1/verify` | Public | Stateless offline verification of `(feedId, proof, payload)` against pinned VK + optional freshness bounds. |
| `GET /v1/feeds` | Public | Returns configured `PolicyV1` catalog with precomputed `specId`, active `trustId`, and `feedId`. |
| `GET /v1/archive/:id` | Public | Serves archived `ObserveResponse` from R2/D1 (never wakes compute hosts). |
| `GET /v1/health` | Public | Gateway runtime status, active `trustId` / `profileId`, and fleet pool state. |
| `/v1/admin/*` | **Cloudflare Access JWT** | Single-operator feed catalog, API key, and payment/cache config management. |

### Payment & Settlement Invariants
1. **Archive-Before-Settle (Mandatory):** A paid `x402` or `MPP` observation MUST pass independent verification and be persisted to R2 + D1 *before* calling facilitator `settle` or decrementing API key quota.
2. **Idempotent Paid Replay:** Re-submitting an already-settled `x402`/`MPP` payment authorization returns the archived `ObserveResponse` + original receipt without re-charging or waking a prover host.
3. **Zero Fee on Failure:** Pending, timed-out, or failed proof jobs never settle payment or consume quota.

### Single Fresh D1 Migration Seed (`packages/gateway/migrations/0001_v1.sql`)
Fresh v1 deploys start from one clean schema—zero legacy `auth_*` tables and zero chained migrations:

```sql
CREATE TABLE api_keys (
  key_hash TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  quota_limit INTEGER NOT NULL,
  quota_used INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE observations (
  observation_id TEXT PRIMARY KEY,
  feed_id TEXT NOT NULL,
  trust_id TEXT NOT NULL,
  spec_id TEXT NOT NULL,
  profile_id INTEGER NOT NULL,
  observed_at_ms INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX idx_obs_feed_time ON observations (feed_id, observed_at_ms DESC);

CREATE TABLE purchases (
  purchase_id TEXT PRIMARY KEY,
  protocol TEXT NOT NULL,
  payer TEXT,
  amount TEXT NOT NULL,
  tx_hash TEXT,
  receipt_json TEXT,
  observation_id TEXT,
  status TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE gateway_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  settings_json TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
```

---

## 2. Shared Cache & Multi-Cloud Fleet (`FleetDO` + `HostController`)

### Unconditional Shared Proof Cache
Because `v1` removes `challenge`, **every verified observation is shareable**:
- **Cache Key:** `feedId` (which already binds `profileId`, `rootCaHash`, `PCR0..2`, `caHash`, `schemaHash`, `policyHash`, and `requestHash`).
- **Hit Condition:** `nowMs - cached.observedAtMs < feedCacheTtlMs` (default e.g. `15_000 ms`, configurable per feed or caller `maxAgeMs`).
- **In-Flight Coalescing:** Concurrent cache-miss requests for the same `feedId` coalesce onto a single active prover job in `FleetDO`—1 enclave fetch + 1 proof serves all waiters.

### Cloud-Agnostic `HostController` Interface
Replaces the singleton EC2 `InstanceId` controller with a DO SQLite `hosts` pool table:

```ts
export interface ProverHost {
  id: string;
  provider: "aws-nitro" | "gcp-sevsnp" | "intel-tdx";
  zone: string;
  profiles: number[];     // supported profileIds (e.g. [0x0001, 0x0003])
  endpointUrl: string;
  state: "stopped" | "starting" | "ready" | "draining" | "stopping";
  activeJobs: number;
  lastActiveMs: number;
}

export interface HostController {
  status(hostId: string): Promise<ProverHost["state"]>;
  start(hostId: string): Promise<void>;
  stop(hostId: string): Promise<void>;
  health(host: ProverHost): Promise<boolean>;
}
```

- Supports `N >= 1` concurrent prover hosts, cross-AZ Spot interruption fallback, scale-to-zero idle shutdown, and future GCP Confidential VM (AMD SEV-SNP) / Intel TDX providers without changing `FleetDO` scheduling logic.

---

## 3. Minimal Web UI (`packages/web` — ~12 Files)

- **Stack:** `vite`, `preact`, `@preact/signals`, `tailwindcss`, `@tailwindcss/vite` (exact pins), plus Preact + Signals shadcn primitives. Lazy-loaded `viem` chunk only for wallet signing / on-chain test submission.
- **Removed Bloat:** `react`, `react-dom`, `radix-ui`, `@ui-sdk/*`, `class-variance-authority`, `cn`, `@simplewebauthn/browser`, 25 `liquid-glass/` components, and `tsconfig.liquid-glass.json`.
- **Pages:**
  - `/playground` — Request live observations (API key / x402 / MPP), inspect `trustId`/`specId`/`feedId`, run browser WASM verification (`<20 ms` p50), and copy EVM/SVM calldata.
  - `/feeds` — Catalog explorer + `PolicyV1` / `SolType` ABI preview.
  - `/status` — Fleet pool health, proving latency, and archive replay browser.
  - `/admin` — Minimal single-operator controls behind Cloudflare Access JWT.
