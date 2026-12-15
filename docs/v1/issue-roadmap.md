# NanoFetch v1 Issue Roadmap & Dependency Graph

This document defines the **Main v1 Tracking Issue (Epic `#27`)**, the ordered **Dependency Sub-Issues (`#28`–`#40`)**, and how superseded pre-1.0 GitHub issues (`#14`–`#17`) map into the clean `v1` plan.

---

## Dependency Graph

```mermaid
flowchart TD
    I28["#28 (Prep PR): v1 Specs, ADRs, Roadmap & README"]
    I29["#29: Exact Dependency Pins & Workspace Cleanup"]
    I30["#30: packages/web — Minimal Vite + Preact + Signals UI"]
    I31["#31: packages/gateway — Native Worker, viem+mppx, CF Access, 0001_v1.sql"]
    I32["#32: packages/policies — PolicyV1 Schema, Curated Feeds & CA Tooling"]
    I33["#33: packages/tee — Rust Core (hashes, nf-dsl-v1, alloy ABI) & Nitro Enclave/Parent"]
    I34["#34: packages/prover — gnark BN254 v1 Circuit (2-Hash feedId, No Challenge, Profile Packing)"]
    I35["#35: packages/contracts — EVM & SVM Verifiers (Solidity ABI Parity) + Browser WASM"]
    I36["#36: Shared feedId TTL Cache & Multi-Cloud HostController Pool"]
    I37["#37: Lean SST v4, scripts/nf CLI & CI Cutover for v1"]
    I38["#38: Host-Agnostic v1 Client SDK (@nanofetch/sdk)"]
    I39["#39: v1 Circuit Constraint Audit, Public Phase 2 Ceremony & Live Qualification"]
    I40["#40: Fast 2-Tier Session Keys (0x0003), Multi-Feed Bundling & PQ/SP1 Profiles (0x0002, 0x0004)"]

    I28 --> I29
    I28 --> I32
    I29 --> I30
    I29 --> I31
    I30 --> I37
    I31 --> I36
    I31 --> I37
    I32 --> I33
    I33 --> I34
    I34 --> I35
    I34 --> I36
    I35 --> I37
    I36 --> I37
    I35 --> I38
    I37 --> I38
    I34 --> I39
    I35 --> I39
    I37 --> I39
    I33 --> I40
    I34 --> I40
    I35 --> I40
```

---

## Superseded Pre-1.0 Issues (`#14`–`#17`)

| Existing Issue | Pre-1.0 Target | v1 Disposition |
| --- | --- | --- |
| `#14` Deploy & generalize EVM/SVM verifier & consumer contracts | `zk-nitro-v3` | Closed as superseded by **`#35`** (`INanoFetchVerifier`, `NanoFetchRouter`, EVM + SVM Solidity-ABI parity) |
| `#15` Host-agnostic Client SDK (`@nanofetch/sdk`) | `zk-nitro-v3` | Closed as superseded by **`#38`** (`ObserveResponse` with `feedId`, `trustId`, `specId`, `proof`, `payload`) |
| `#16` Independent circuit audit, Phase 2 ceremony & PQ R&D | `zk-nitro-v3` | Closed as superseded (preserving beta ceremony log); split into **`#39`** (v1 audit/ceremony, blocked until `#34` freezes) and **`#40`** (fast 2-tier + PQ profiles) |
| `#17` Ops hardening: Spot resilience, alerts & CA rotation | Singleton EC2 | Closed as superseded by **`#36`** (`HostController` multi-host/multi-cloud pool + alerts + monthly CA rotation PRs) |

---

## Main Tracking Issue (Epic `#27`)

**Issue:** `#27` — `v1.0: Clean Architecture Reset, Minimalist Refactor & Protocol v1`

- **Goal:** Prepare and execute a clean, from-first-principles **NanoFetch v1** reset (~85–95 files, down from 336) with exact-pinned dependencies, 2-hash `feedId` (`trustId` + `specId`), zero `challenge`, pure Solidity ABI payloads across EVM & Solana SVM, single-seed D1 schema (`0001_v1.sql`), Preact + Signals UI, Rust `nanofetch-core` + TEE, isolated Go `gnark` prover, and a clean path to 2-tier `<50 ms` & PQ `leanXMSS` + `leanVM` proving.
- **Release Exit Criteria (`v1.0.0`):**
  - All protocol tags, schemas, migrations, packages, and docs normalized cleanly to `v1`.
  - Differential ABI fuzz tests pass 100% between Rust TEE encoder and Foundry `solc 0.8.30`.
  - EVM (`forge test`), Solana SVM (`litesvm`), and browser WASM (`<20 ms` p50) pass identical golden v1 vectors.
  - `pnpm check`, `pnpm check:infra`, and live temporary-stage AWS Nitro qualification pass on v1 ceremony keys.
  - Existing pre-1.0 issues (`#14`–`#17`) cleanly superseded into this v1 graph.

---

## Sub-Issues Summary

| Issue | Title | Depends On | Primary Packages | Key Gate |
| --- | --- | --- | --- | --- |
| **#28** | `[v1] Publish v1 specs, ADRs, issue roadmap & ETHGlobal finalist README badge` *(Prep PR)* | — | `docs/v1`, `README.md`, `.github` | `pnpm check` passes |
| **#29** | `[v1] Enforce exact dependency pins & prune legacy workspace/tsconfig bloat` | `#28` | root, `packages/*` | Zero `^`/`~` CI check |
| **#30** | `[v1] Build minimal packages/web (Vite + Preact + @preact/signals + Tailwind v4)` | `#29` | `packages/web` | WASM verify `<20 ms` p50 |
| **#31** | `[v1] Build slim packages/gateway (native Worker, viem + mppx, CF Access JWT & single-seed 0001_v1.sql)` | `#29` | `packages/gateway` | Archive-before-settle + JWT tests |
| **#32** | `[v1] Define PolicyV1 schema, curated example feeds & CA bundle tooling (packages/policies)` | `#28` | `packages/policies` | Schema + deterministic `specId` tests |
| **#33** | `[v1] Implement Rust nanofetch-core (hashes, nf-dsl-v1, alloy ABI) & Nitro enclave/parent (packages/tee)` | `#32` | `packages/tee` | Diff fuzz vs Foundry `abi.encode`, reproducible EIF |
| **#34** | `[v1] Refactor gnark BN254 circuit to v1 (2-hash feedId, no challenge, in-circuit duration, profileId packing)` | `#33` | `packages/prover` | `< 2^23` R1CS constraints + mutation tests |
| **#35** | `[v1] Build EVM & SVM v1 verifiers, NanoFetchRouter, 2-hash reference consumers & WASM verifier` | `#34` | `packages/contracts`, `packages/prover/cmd/wasm` | Shared golden vectors on EVM + SVM + WASM |
| **#36** | `[v1] Enable unconditional feedId TTL cache, multi-cloud HostController pool & ops hardening` | `#31`, `#34` | `packages/gateway`, `packages/tee` | Coalesce/cache tests + multi-AZ Spot/GCP interface |
| **#37** | `[v1] Slim SST v4 stack, scripts/nf CLI & CI workflows for v1 layout + clean cutover` | `#30`, `#31`, `#35`, `#36` | `sst.config.ts`, `scripts/`, `.github/workflows` | Clean temp-stage deploy + verify + destroy |
| **#38** | `[v1] Build host-agnostic Client SDK (@nanofetch/sdk)` | `#35`, `#37` | `packages/sdk` | Browser + Node offline verify + EVM/SVM helpers |
| **#39** | `[v1] v1 circuit constraint audit, public Phase 2 ceremony & production qualification` | `#34`, `#35`, `#37` | `packages/prover`, `nanofetch.config.json` | Audit sign-off + 100-proof / 5-wake live test |
| **#40** | `[v1+] Fast 2-tier session keys (0x0003), multi-feed bundling & multi-vendor/PQ provers (0x0002 SP1, 0x0004 leanXMSS + leanVM)` | `#33`, `#34`, `#35` | `packages/tee`, `packages/prover`, `packages/contracts` | Zero consumer changes; router allowlist profiles |
