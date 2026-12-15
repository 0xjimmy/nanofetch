# NanoFetch v1 Codebase Refactor Plan & Target Workspace Layout

**Status:** Refactor Plan for Review (2026-12-15)  
**Baseline Audited:** `0xjimmy/nanofetch` @ `fd3226f` (**336 tracked files** across repo)  
**Target:** **~85–95 files** (~72% reduction), fresh `v1` setup, exact-pinned dependencies, Preact + Signals UI, clean TS Worker/DO, Rust `nanofetch-core` + TEE + SVM, isolated Go `gnark` prover, pure Solidity `0.8.30` EVM contracts.

---

## 1. Current Codebase Audit (336 Tracked Files)

| Area | Current Files | Target Files | Primary Complexity Removed |
| --- | ---: | ---: | --- |
| `packages/service` → `gateway` + `web` | 155 | ~26 | React 19, Radix, `@ui-sdk`, 25 `liquid-glass/` files, `tsconfig.liquid-glass.json`, Auth.js + WebAuthn + 5 `auth_*` D1 tables, Hono, chained migrations |
| `packages/tee` | 55 | ~14 | Legacy binary `PayloadHeaderBytes`, duplicate dev/prod shims, singleton AWS-only fleet controller |
| `packages/circuits` → `prover` + `contracts` | 51 | ~24 | Rigid v2/v3 custom payload layout, non-ABI single-`u128` consumer coupling; clean split into pluggable `prover/` + EVM & SVM `contracts/` |
| `packages/policies` | 23 | ~8 | Feed-name coupled `feedId`, redundant 18-feed boilerplate → clean `PolicyV1` schema + curated examples + CA refresh |
| `scripts/` & `docs/` & root/CI | 52 | ~18 | 25-file custom CLI (`scripts/nf/*`), email-domain scripts, redundant/contradictory v2/v3 docs |
| `packages/sdk` *(new)* | 0 | ~6 | Host-agnostic TS client + offline verifier + EVM/SVM calldata/ix helpers |
| **Total** | **336** | **~96** | **~71% file reduction** |

### Concrete Pre-v1 Debt Resolved by This Reset
1. **Unpinned `^` ranges in `packages/service/package.json`** despite `saveExact: true` in `pnpm-workspace.yaml`.
2. **Mixed protocol versions** (`raw-nitro-v2`, `nanofetch:observe:v2`, `zk-nitro-v3`, `nanofetch:stmt:v3`, policy `version: 1`, packages `0.0.0`).
3. **Mandatory nonzero `challenge`** forced dropping `prover_cache` (migration `0003`) and blocked proof sharing across callers.
4. **Custom binary payload** prevented native `abi.decode(payload, (OurParsedType))` on EVM and clean ABI parity on SVM.
5. **Single-host EC2 bottleneck** in `FleetControl` and 5× P-384 per-request constraint ceiling in `gnark` without a 2-tier or multi-profile router.

---

## 2. Target Workspace Structure & Exact-Pinned Dependencies

```text
nanofetch/
├── packages/
│   ├── web/                     # ~12 files — Vite + Preact + @preact/signals + Tailwind v4
│   │   ├── index.html, package.json, tsconfig.json, vite.config.ts
│   │   └── src/
│   │       ├── main.tsx, state.ts, api.ts, verify-worker.ts, styles.css
│   │       ├── ui/              # Preact + Signals shadcn primitives
│   │       └── pages/           # Playground.tsx, Feeds.tsx, Status.tsx, Admin.tsx
│   ├── gateway/                 # ~14 files — Pure TS Cloudflare Worker + 1 Durable Object
│   │   ├── package.json, tsconfig.json, wrangler.jsonc
│   │   ├── migrations/0001_v1.sql
│   │   └── src/
│   │       ├── worker.ts, auth.ts, payments.ts, fleet-do.ts, host-ctrl.ts, store.ts, protocol.ts, types.ts
│   │       └── routes/          # observe.ts, public.ts, admin.ts
│   ├── policies/                # ~8 files — PolicyV1 schema + example feeds + CA bundle
│   │   ├── policy-v1.schema.json
│   │   ├── feeds/               # 4–6 clean PolicyV1 JSON feeds
│   │   └── ca/                  # ca-bundle.pem + refresh script
│   ├── tee/                     # ~14 files — Rust Enclave + Parent + shared no_std core
│   │   ├── Cargo.toml, measurements.json
│   │   ├── core/                # hashes.rs, policy.rs, dsl.rs (nf-dsl-v1), abi.rs (alloy-dyn-abi)
│   │   ├── enclave/             # main.rs, fetch.rs (TLS 1.3 + PQ hybrid), nsm.rs (t1/t2 + public_key)
│   │   ├── parent/              # main.rs, proxy.rs
│   │   └── deploy/              # Dockerfile, bootstrap-host.sh, vpc-proxy.ts
│   ├── prover/                  # ~12 files — Pluggable profileId backends
│   │   ├── go.mod
│   │   ├── cmd/                 # prover/main.go, wasm/main.go
│   │   └── profiles/
│   │       └── gnark-bn254/     # profile 0x0001 (circuit.go, certificate.go, sha384.go, statement.go)
│   │       # Future drop-ins: sp1-bls12381/ (0x0002), session-eddsa/ (0x0003), leanvm-pq/ (0x0004)
│   ├── contracts/               # ~12 files — Solidity 0.8.30 EVM + bare Rust SVM + shared vectors
│   │   ├── vectors/             # Golden v1 test vectors shared by EVM, SVM, WASM, and SDK
│   │   ├── evm/                 # INanoFetchVerifier.sol, NanoFetchRouter.sol, GnarkBn254V1.sol, BtcPriceConsumer.sol, Forge tests
│   │   └── svm/                 # lib.rs, verify.rs, abi.rs, litesvm.rs (zero Anchor)
│   └── sdk/                     # ~6 files — Host-agnostic TS client + offline WASM verify + EVM/SVM helpers
├── scripts/                     # ~6 files — Lean nf.ts (doctor, secrets, sync, deploy, destroy, qualify)
├── sst.config.ts                # Unified AWS + Cloudflare SST v4 stack
├── nanofetch.config.json        # Declarative variant, trust, and infra config
└── docs/                        # Canonical v1 specs, ADRs, self-hosting, operations
```

### Exact Dependency Pinning Policy (Zero `^` or `~`)

| Package | Allowed Runtime Dependencies (Exact Pins) | Dev / Test Only |
| --- | --- | --- |
| `packages/web` | `preact`, `@preact/signals`, `tailwindcss`, `@tailwindcss/vite`, `viem` *(lazy)* | `vite`, `typescript`, `vitest` |
| `packages/gateway` | `viem`, `mppx` | `@cloudflare/workers-types`, `esbuild`, `wrangler`, `vitest`, `typescript` |
| `packages/tee` (Rust) | `alloy-sol-types`, `alloy-dyn-abi`, `rustls`, `aws-lc-rs`, `ciborium`, `serde_json`, `sha2`, `tiny-keccak`, `aws-nitro-enclaves-nsm-api`, `vsock` | `proptest` / Foundry diff harness |
| `packages/prover` (Go) | `consensys/gnark`, `consensys/gnark-crypto`, `fxamacker/cbor/v2` | Go `testing` |
| `packages/contracts/evm` | Solidity `0.8.30` *(zero runtime deps)* | Foundry `forge-std` |
| `packages/contracts/svm` | `solana-program`, `solana-bn254`, `alloy-sol-types` *(no_std)* | `litesvm` |
| `packages/sdk` | `viem` *(optional peer)* | `typescript`, `vitest` |

CI enforces a lockfile + exact-pin check rejecting any `^` or `~` specifier across all `package.json` files.

---

## 3. Phased Execution & Safety Gates

```mermaid
flowchart TD
    P0[Phase 0: v1 Specs, ADRs & Issue Graph\nZero production impact]
    P1[Phase 1: Exact Pins, Preact Web & Slim Gateway\nSingle-seed 0001_v1.sql + CF Access + viem/mppx]
    P2[Phase 2: PolicyV1, Rust TEE Core, Prover v1 & EVM/SVM Contracts\n2-hash feedId + pure Solidity ABI + diff fuzzing]
    P3[Phase 3: Shared feedId Cache, HostController Pool & Lean Infra\nMulti-host Spot/GCP + SST v4 cutover]
    P4[Phase 4: Client SDK, v1 Circuit Audit/Ceremony & Fast/PQ Profiles\n0x0002 SP1, 0x0003 2-Tier <50ms, 0x0004 leanXMSS+leanVM]

    P0 --> P1 --> P2 --> P3 --> P4
```

### Mandatory Verification Gates
- **Phase 1 Gate:** Zero `^`/`~` in all `package.json`; browser WASM verifier `<20 ms` p50; archive-before-settle unit tests pass for API key, `x402`, and `MPP`; CF Access JWT auth rejects missing/invalid tokens fail-closed.
- **Phase 2 Gate:** Differential fuzz tests prove 100% byte-identical Solidity ABI encoding between `packages/tee/core/abi.rs` and `solc 0.8.30`; `gnark` v1 circuit compiles under $2^{23}$ constraints (`ppot_0080_23.ptau`); EVM (`forge test`) and SVM (`litesvm`) pass identical golden vectors and reject malformed points / stale timestamps / replay.
- **Phase 3 Gate:** `feedId` TTL cache + in-flight coalescing verified; multi-host `HostController` passes wake/failover/idle-stop tests; temporary-stage `sst` deploy + verify + teardown succeeds cleanly.
- **Phase 4 Gate:** Third-party v1 circuit constraint audit + open multi-party Phase 2 ceremony pinned in `nanofetch.config.json`; 100-proof / 5-wake live Nitro qualification passes; `0x0002`–`0x0004` profiles plug into `NanoFetchRouter` with zero consumer contract changes.
