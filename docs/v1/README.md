# NanoFetch v1 Planning Hub

**Status:** Proposal & Pre-Implementation Spec (2026-12-15)  
**Goal:** Reset NanoFetch from pre-1.0 prototypes (`v2`/`v3`/beta) into a clean, minimal, production-grade **v1** codebase (~85–95 files total, down from 336) with exact-pinned dependencies, native Solidity ABI payloads across **EVM and SVM (Solana)**, a 2-hash `feedId` composition model, fast 2-tier session-key proving, and an explicit post-quantum migration path.

---

## Core Design Goals

1. **Clean `v1` Reset (Fresh Setup):** No continuing migration chains (`0001_v1.sql` single seed only) and no legacy `v2`/`v3` wire tags or compatibility shims. Every protocol domain tag, schema, and package starts cleanly at `v1`.
2. **2-Hash `feedId` Composition (`trustId` + `specId` → `feedId`):** Split security/prover/enclave/CA trust (`trustId`) from the HTTP fetch/parse/ABI output definition (`specId`). Consumers pin 2 hashes on-chain and rehash `feedId` when rotating CAs, upgrading enclaves, or moving to a new prover/circuit (`profileId`).
3. **Zero `challenge`, Cacheable by Default:** Drop `challenge` from the core protocol. Consumers enforce freshness and monotonicity via `observedAtMs` (and optional event-time fields inside the decoded payload). Every observation is cacheable and shareable across callers within TTL.
4. **Pure Solidity ABI Payloads on EVM & SVM:** Enclaves emit pure `abi.encode(OurParsedType)` with strict integer/bytes math (no floats, no `"int + decimals"`). Both EVM (`abi.decode`) and Solana SVM (`alloy-sol-types` `no_std` / 32-byte BE words) verify the exact same `feedId`, `proof`, and `payload`.
5. **Fast Proving & Post-Quantum Agility (`profileId`):**
   - `0x0001` — Direct `gnark` Groth16 (BN254) baseline (`~6.6s` CPU, `384 B`).
   - `0x0002` — Multi-vendor zkVM (`SP1` Hypercube + BLS12-381 / VEIL) for Rust verification of AWS Nitro, GCP SEV-SNP, and Intel TDX.
   - `0x0003` — **2-Tier Boot Session-Key Amortization** (bind ephemeral key in Nitro NSM `public_key` once per boot; sign per-request/batch with BabyJubjub EdDSA `<50 ms` or EVM `secp256k1` `ecrecover`).
   - `0x0004` — **Minimalist Post-Quantum** (volatile-RAM single-tree stateful `leanXMSS` bound in NSM `public_key` + transparent `leanVM` Keccak-256 STARK / Ethereum PQAI27 EIP-8288 folding).
   - **Multi-Feed Enclave Bundling:** Fetch `N` feeds in one enclave pass, Merkle-root their statements, and settle all `N` in one proof.
6. **Minimalist Stack & Exact Pins:** Zero `^` or `~` version ranges anywhere. Preact + `@preact/signals` + Tailwind v4 UI; native TS Cloudflare Worker + 1 Durable Object (`viem` + `mppx` + Cloudflare Access JWT admin); Rust `nanofetch-core` + TEE + SVM; isolated Go `gnark` prover; pure Solidity `0.8.30` EVM contracts.

---

## Document Map

| Document | Purpose |
| --- | --- |
| [architecture-spec.md](architecture-spec.md) | Canonical v1 protocol spec: state machine, 2-hash `feedId`, pseudocode, EVM/SVM verifiers, 2-tier fast proving, multi-feed bundling, and PQ roadmap |
| [dsl-and-abi-spec.md](dsl-and-abi-spec.md) | `PolicyV1` JSON schema, `nf-dsl-v1` pure integer/bytes expression grammar, Solidity ABI encoding rules, and EVM/SVM decoding parity |
| [gateway-and-fleet-spec.md](gateway-and-fleet-spec.md) | Edge Worker router, `viem` + `mppx` (x402 + MPP), CF Access JWT admin, single-seed `0001_v1.sql`, `feedId` TTL cache, multi-cloud `HostController`, and Preact UI |
| [migration-and-repo-plan.md](migration-and-repo-plan.md) | Codebase audit (336 → ~85–95 files), package-by-package library & file layout, exact dependency policy, and phase verification gates |
| [issue-roadmap.md](issue-roadmap.md) | Main v1 Epic + ordered dependency DAG (Issues 1–13) and disposition of existing GitHub issues `#14`–`#17` |
| [ADR-0001](adr/0001-v1-clean-reset-and-two-hash-feed-id.md) | Clean `v1` reset, dropping `challenge`, 2-hash `feedId`, and SHA-256 in-circuit vs `keccak256` payload hashing |
| [ADR-0002](adr/0002-fast-2tier-session-keys-and-pq-roadmap.md) | 2-tier NSM `public_key` amortization, multi-feed Merkle bundling, SP1 BLS12-381, and `leanXMSS` + `leanVM` PQ path |
| [ADR-0003](adr/0003-minimal-stack-rust-core-preact-single-seed.md) | Minimalist language/library selection, Rust `nanofetch-core`, Preact + Signals, CF Access admin, `mppx`, and single-seed D1 migration |
