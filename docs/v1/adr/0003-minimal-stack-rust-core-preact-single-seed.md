# ADR-0003: Minimalist Stack — Rust `nanofetch-core`, Preact + Signals, CF Access Admin, `mppx`, and Single Migration Seed

- **Status:** Proposed (2026-12-15)
- **Scope:** Workspace architecture, dependencies, security rules (`AGENTS.md` Rule #4 update)

## Context

The pre-1.0 repository grew to 336 files largely due to frontend/auth complexity (`packages/service` alone has 155 files including React 19, Radix, `@ui-sdk`, 25 `liquid-glass` components, Auth.js + WebAuthn + 5 `auth_*` D1 tables, Hono, and 3 chained migrations) plus a 25-file custom deployment CLI (`scripts/nf/*`). Meanwhile, supporting canonical Solidity ABI encoding across both TEE and Solana SVM requires reliable, zero-drift ABI tooling.

## Decision

1. **Frontend (`packages/web`):** Replace React + Radix + `@ui-sdk` + `liquid-glass` with minimal **Vite + Preact + `@preact/signals` + Tailwind v4** using Preact shadcn primitives (~12 files). Keep browser WASM verification `<20 ms` p50.
2. **Gateway (`packages/gateway`):** Native Cloudflare Worker (`Fetch` + `URLPattern`, zero Hono) + 1 Durable Object (`FleetDO`). Keep exact-pinned **`viem` + `mppx`** as the only runtime dependencies (`mppx` provides both `x402` and `MPP` cleanly in one dependency).
3. **Admin Auth (Updates `AGENTS.md` Rule #4 on v1 cutover):** Replace `@auth/core`, `@simplewebauthn/*`, email domain provisioning, and the 5 `auth_*` D1 tables with **Cloudflare Access JWT verification** via WebCrypto JWKS (zero passwords, zero session DB tables, same-origin CSRF checks preserved).
4. **Single Migration Seed (`0001_v1.sql`):** Fresh v1 deployments initialize from one seed file (`api_keys`, `observations`, `purchases`, `gateway_settings`); no continuing migration history from pre-1.0 schemas.
5. **Rust `nanofetch-core` + TEE + SVM, Isolated Go `gnark` Prover:**
   - Use Rust for `packages/tee` (`aws-nitro-enclaves-nsm-api`, `rustls` + `aws-lc-rs`, `alloy-sol-types`/`alloy-dyn-abi`, `ciborium`, `vsock`) and `packages/contracts/svm` (`solana-program`, `solana-bn254`, `alloy-sol-types` `no_std`, zero Anchor).
   - Share `packages/tee/core` (`hashes`, `policy`, `nf-dsl-v1`, `abi`) across TEE, SVM, and future Rust zkVMs (`SP1` / `leanVM`).
   - Isolate Go `consensys/gnark` cleanly inside `packages/prover/profiles/gnark-bn254` behind the prover worker socket.
6. **Exact Dependency Pins Everywhere:** Strip all `^` and `~` ranges across every `package.json` and enforce exact pins in CI.

## Consequences

- Reduces repository footprint from 336 files to ~85–95 files (~72% reduction) with dramatically smaller attack surface and faster CI.
- Requires updating `AGENTS.md` Rule #4 when Phase 1 replaces Auth.js with Cloudflare Access JWT.
