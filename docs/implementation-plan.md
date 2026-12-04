# NanoFetch Implementation Plan

This document translates [spec.md](./spec.md) and [README.md](../README.md) into a minimal, zero-boilerplate repository layout, technology stack, ordered implementation roadmap, and component-level invariant and end-to-end (E2E) test requirements.

## Core Architectural Principles

1. **Minimal stack, zero framework bloat.** Everything running on the EC2 host (`protocol`, `circuits`, `enclave`, `prover`) lives in **one pure-Go module** (`Go 1.26+`, `CGO_ENABLED=0`) using **`gnark v0.16.5`** directly (no Noir, no Sunspot, no Rust host workspace, no external prover subprocesses). The only Rust in the repo is the Solana program (`packages/contracts/svm/`).
2. **One generic declarative engine for arbitrary data.** There are no venue-specific extractor modules. Launch feeds (Binance, Lighter, Hyperliquid) and custom public JSON APIs all run through **one bounded fixed-point expression interpreter** and **one generic big-endian binary output encoder**.
3. **Extend by data and thin adapters.**
   - New feeds are declarative policy JSONs.
   - CA updates pin dated Mozilla/cURL snapshots (`https://curl.se/ca/cacert-YYYY-MM-DD.pem` + `.sha256`) and rotate on-chain through a narrow `caAdmin` permission without changing feed policies, enclave code, or circuit VKs.
   - AWS-only and AWS + Cloudflare deployments share one Hono gateway and one root `sst.config.ts`.
4. **Locked v1 cryptographic scope & transparent PQ upgrade path.**
   - **Enclave TLS:** Go 1.26 stdlib `crypto/tls` (**TLS 1.3 + hybrid `X25519MLKEM768` / `SecP384r1MLKEM1024`**; feeds may require hybrid KEX or permit classical fallback).
   - **Locked v1 scheme IDs (bound inside `enclaveCodeHash`):**
     - `proofSystemId = 1` — **`gnark v0.16.5` Groth16 over BN254** (single-tx ~200k gas on EVM L1 and ~165k CU within Solana's 1,232B transaction cap; requires a verified Phase-1 + circuit-specific Phase-2 MPC ceremony before mainnet release, while `groth16.Setup` stays dev-only).
     - `proofSystemId = 2` *(reserved)* — **Transparent hash-based post-quantum SNARK (`Spartan + WHIR` / `sol-whir-p3`)** as the researched zero-trusted-setup upgrade path once L1 hash-proof gas and Solana Tx v1 / buffering ergonomics make it viable for live updates or amortized hourly registration.
     - `keySchemeId = 1` — **`secp256k1`** ephemeral 1-hour keys (`keySchemeId = 2` reserved for PQC signatures such as `ML-DSA` / `SLH-DSA` once target chains expose native verification).
   - HTTPS cert authentication, Nitro ES384, `secp256k1`, and Groth16 BN254 remain classical in v1; future scheme migrations require new circuits/keys/verifiers and explicit consumer approval.
5. **Passive archiving & golden vectors.** Concurrent live requests coalesce into a single proof job; completed proofs are passively archived on write so offline archive reads need zero prover compute. Every runtime validates against the exact same golden vectors in `packages/policies/vectors/`.

---

## 1. Target Project File Structure

Consolidated into **4 packages + a single root SST v3 project**:

```text
nanofetch/
├── package.json                        # Root pnpm scripts invoking TS, Go, Foundry, & SBF tools directly
├── pnpm-workspace.yaml                 # Workspace manifest covering packages/policies & packages/service
├── sst.config.ts                       # Single SST v3 config: gatewayTarget (aws | cloudflare) + AWS Nitro EC2 fleet
├── docs/
│   ├── spec.md                         # Product and technical specification
│   └── implementation-plan.md          # This document
├── README.md
└── packages/
    ├── policies/                       # Declarative feed policies, pinned curl.se CA registry, golden vectors
    │   ├── package.json                # Schema validation & CA checksum verification scripts
    │   ├── schema/                     # JSON Schemas for generic feed policies, CA registry, & binary output descriptors
    │   ├── ca/                         # Pinned curl.se/ca/cacert-YYYY-MM-DD.pem snapshots + bundles.json provenance
    │   ├── feeds/                      # Binance, Lighter, Hyperliquid, & custom JSON feed definitions
    │   └── vectors/                    # Single canonical copy of HTTP samples, payloads, hashes, proofs, & release manifest
    │
    ├── tee/                            # Single Go 1.26+ module (CGO_ENABLED=0) for protocol, circuits, enclave, & prover
    │   ├── go.mod                      # github.com/consensys/gnark v0.16.5+, mdlayher/vsock, fxamacker/cbor
    │   ├── protocol/                   # Domain tags, canonical bytes, generic expression evaluator, big-endian codec
    │   ├── circuits/                   # gnark v0.16.5 registration & update circuits, Solidity & Solana VK exporters
    │   ├── enclave/                    # Static Go binary: pure-Go /dev/nsm ioctl, strict HTTP/1.1 & JSON, TLS 1.3, signer
    │   ├── prover/                     # Single static Go EC2 parent binary: vsock TLS relay, job API, in-process gnark prover
    │   └── build/                      # Deterministic Dockerfile + nitro-cli script producing .eif & PCR0/1/2
    │
    ├── contracts/                      # On-chain key registries & observation verifiers
    │   ├── evm/                        # Foundry (Solidity): KeyRegistry, gnark Groth16Verifier, NanoFetchVerifier
    │   └── svm/                        # Pinocchio (#![no_std]) + groth16-solana (bsb22) + Mollusk / LiteSVM
    │
    └── service/                        # Consumer gateway, fleet controller, & off-chain TS SDK
        ├── package.json                # Workspace TS package
        ├── gateway/                    # Single Hono app (AWS Lambda & Cloudflare Workers)
        │   ├── src/
        │   │   ├── app.ts              # Routes: /v1/policies, /v1/observe, /v1/archive, /v1/purchases/:id
        │   │   ├── adapters/           # Thin interfaces: storage, coalescer, payment (@x402/core / API key / free)
        │   │   ├── aws.ts              # Lambda entrypoint + DynamoDB/S3 wiring
        │   │   └── cloudflare.ts       # CF Worker + Durable Object entrypoint + KV/R2/D1 wiring
        │   └── wrangler.jsonc          # Local Miniflare/DO config (single migration owner with sst.config.ts)
        ├── fleet/                      # Scoped AWS EC2 Nitro start/stop controller
        └── sdk/                        # Off-chain TS verifier (full EVM/SVM parity), request builder, chain encoders
```

### Component Stack, Features & Responsibilities

| Component | Stack & Baseline | Features & Responsibilities |
| --- | --- | --- |
| **Root & SST Project** (`package.json`, `sst.config.ts`) | `pnpm` + **SST v3 (Ion / Pulumi)** | Root `package.json` runs TS, Go, Foundry (`forge`), and Solana (`cargo build-sbf` / `cargo test`) directly without redundant nested `package.json` wrappers. One `sst.config.ts` deploys `gatewayTarget="aws"` (API GW, Lambda, DynamoDB, S3) or `gatewayTarget="cloudflare"` (`sst.cloudflare.Worker`, Durable Objects, KV, R2, D1) plus the shared preprovisioned AWS Nitro EC2 fleet and authenticated fleet controller. |
| **Policies & Vectors** (`packages/policies/`) | Declarative JSON + JSON Schema + pinned `cacert-YYYY-MM-DD.pem` | Generic feed policies (inline exact-decimal expressions + ordered binary output schemas) covering Binance, Lighter, Hyperliquid, and custom public JSON APIs. Pins immutable dated bundles from `https://curl.se/ca/cacert-YYYY-MM-DD.pem` + `.sha256` in `ca/bundles.json`. Holds the single canonical set of golden vectors and release artifact hashes. |
| **Go Protocol Package** (`packages/tee/protocol/`) | Pure Go (`CGO_ENABLED=0`) | Single source of truth for canonical byte serialization, domain-separated SHA-256 hashes, strict HTTP/1.1 & duplicate-key-rejecting JSON parsers, bounded exact-decimal expression evaluator, and big-endian binary payload codec. |
| **ZK Circuits** (`packages/tee/circuits/`) | **Go `gnark v0.16.5`** (Groth16 over BN254) | Patched beyond `GHSA-7fx8-hmgc-82jp`, `GHSA-3mvx-pp85-pm65`, and `GHSA-4g5f-3gmm-9q87`. Two circuits: `registration` (AWS Nitro COSE ES384 + DER X.509 chain + PCR0/1/2 + fixed/attested lease) and `update` (low-S `secp256k1` over tagged digest). Enforces one unified BSB22 hash-to-field function across `groth16.Prove`, EVM `ExportSolidity`, `groth16-solana`, and the TS SDK. |
| **Nitro Enclave** (`packages/tee/enclave/`) | Single static Go 1.26+ binary (`CGO_ENABLED=0`) | Trusted computing base inside `.eif`: pure-Go `/dev/nsm` `ioctl` + CBOR attestation; `crypto/tls` (TLS 1.3 + hybrid ML-KEM); fail-closed raw `cacert.pem` loader; strict custom HTTP/1.1 reader & duplicate-key-rejecting JSON walker; single signing path; key slice zeroing on rotation. |
| **EC2 Parent Prover** (`packages/tee/prover/`) | Single static Go binary (`mdlayher/vsock` + embedded `gnark v0.16.5`) | Untrusted EC2 parent: relays opaque TLS records over `vsock`; exposes direct HTTP job API (`/health`, `/registration`, `/observe`); manages cold/warm key rotation; generates Groth16 registration & update proofs directly in-process. |
| **Enclave Build** (`packages/tee/build/`) | Deterministic Docker + `nitro-cli` | Reproducible static Go build (`-trimpath -buildvcs=false`) packaged into `.eif`, verifying identical `PCR0`/`PCR1`/`PCR2` (and pinned EIF metadata when comparing full `.eif` hashes). |
| **EVM Verifier** (`packages/contracts/evm/`) | **Foundry (`forge`)**, minimal Solidity, EIP-197 + `ecrecover` | Permissionless `KeyRegistry`, gnark-exported `Groth16Verifier` matched to our unified BSB22 hash-to-field, and transparent `NanoFetchVerifier` (`ConsumerPolicy` + optional narrow `caAdmin`). |
| **SVM Verifier** (`packages/contracts/svm/`) | **Pinocchio** (`#![no_std]`) + **`groth16-solana` (`bsb22`)** + **Mollusk / LiteSVM** | Identical semantics on Solana: PDA key registry, consumer policy account, native `alt_bn128` Groth16 and `secp256k1_recover` syscalls, explicit CU and 1,232-byte serialized transaction budget enforcement. |
| **Off-Chain SDK** (`packages/service/sdk/`) | Minimal TypeScript (`tsc`/`tsup`, `vitest`, `@noble/curves`, BSB22-aware BN254 Groth16 verifier) | Canonical request/policy hashing, complete off-chain verification with full EVM/SVM parity (including BSB22 commitment PoK), and EVM calldata / Solana instruction encoders. |
| **Gateway Service** (`packages/service/gateway/`) | **Hono** + **`@x402/core`** (direct handler integration) + thin cloud adapters | Exposes `/v1/policies` (supported feeds, active configs/VKs, dated `curl.se` CA provenance), `/v1/observe` (free / API key + quota / x402 v2 explicitly gated on verified results—never settling `202 Pending`), `/v1/archive` (passive offline reads of pre-stored proofs), and `/v1/purchases/:id` (authenticated idempotent retry & settlement reconciliation). |
| **Fleet Controller** (`packages/service/fleet/`) | Thin TypeScript AWS Lambda (`@aws-sdk/client-ec2`) | Tag-scoped `StartInstances`/`StopInstances` (+ `DescribeInstances` on `*`, per AWS IAM limits) over preprovisioned Nitro-enabled EC2 instances; authenticated entrypoint for Cloudflare gateway; enforces `minHosts` (including `0`), `maxHosts`, and `idleTimeout`. |

---

## 2. Shared Protocol Contract (Canonical Commitments, Generic Schema & Wire Budgets)

### Canonical Serialization & Independent Commitments (Domain-Separated SHA-256)
All variable-length inputs in canonical preimages are explicitly **length-prefixed (`u32` big-endian)** with canonical UTF-8, deterministic key sorting (RFC 8785 for policy JSON; exact decimal strings where precision matters), normalized lowercase HTTP header names sorted lexicographically (preserving multi-value order), and canonical percent-encoding:

- **`caBundleHash`** = `SHA256(exact raw cacert-YYYY-MM-DD.pem bytes)` — matches `https://curl.se/ca/cacert-YYYY-MM-DD.pem.sha256` 1-to-1 (e.g., `2026-12-03` → `e356a5219f234da64b8589947e3a6f1ed9fc0906358c8d354d804bf3c0ff2f12`).
- **`policyHash`** = `SHA256("nanofetch:policy:v1" || canonicalBytes(feedPolicy))` — commits to the complete feed definition: params schema, request template, response limits, extraction expressions, ordered binary output descriptor, and time policy.
- **`requestHash`** = `SHA256("nanofetch:request:v1" || lp(method) || lp(canonicalUrl) || headersHash || bodyHash || paramsHash)` — pins the exact HTTP request **and all validated extraction selector parameters** (`paramsHash`), preventing multi-instrument collisions on endpoints like Hyperliquid `POST /info` (`metaAndAssetCtxs`).
- **`enclaveCodeHash`** = `SHA256("nanofetch:enclave-code:v1" || nitroRootHash || pcr0 || pcr1 || pcr2 || proofSystemId || keySchemeId)` — immutable enclave identity and cryptographic scheme versions (`proofSystemId = 1` for v1 `gnark v0.16.5` Groth16/BN254, `2` reserved for transparent PQ WHIR; `keySchemeId = 1` for `secp256k1`, `2` reserved for PQC signatures).
- **`signerConfigHash`** = `SHA256("nanofetch:signer-config:v1" || enclaveCodeHash || caBundleHash)` — composes immutable enclave code with a dated CA bundle in one SHA-256 step.
- **`keyId`** = `SHA256("nanofetch:key:v1" || pubKey64)` where `pubKey64` is the fixed uncompressed 64-byte `secp256k1` public key (`X || Y`, validated on-curve; EVM address derived deterministically via `keccak256(pubKey64)[12:]`).

### Generic Feed Policy & Exact-Decimal Expression Format
One bounded interpreter (~250 lines of Go; no loops, no recursion, checked `i128` decimal math—zero IEEE-754 floats) executes all venue and custom feeds:

```json
{
  "params": {
    "coin": { "type": "utf8", "maxLen": 16, "pattern": "^[A-Z0-9]+$" }
  },
  "request": {
    "method": "POST",
    "url": "https://api.hyperliquid.xyz/info",
    "headers": { "content-type": "application/json" },
    "body": { "type": "metaAndAssetCtxs" }
  },
  "extract": {
    "idx": "find_index($.0.universe, .name == $coin)",
    "ctx": "$.1[idx]"
  },
  "output": [
    { "name": "coin",            "type": "utf8",  "maxLen": 16, "expr": "$coin" },
    { "name": "markPrice",       "type": "i128",  "scale": 8,   "expr": "dec(ctx.markPx, 8)" },
    { "name": "midPrice",        "type": "i128",  "scale": 8,   "expr": "(dec(ctx.impactPxs[0], 8) + dec(ctx.impactPxs[1], 8)) / 2" },
    { "name": "fundingRate",     "type": "i128",  "scale": 10,  "expr": "dec(ctx.funding, 10)" },
    { "name": "fundingInterval", "type": "u32",                 "expr": "3600" }
  ]
}
```

- **Supported extraction ops (5 primitives):** path navigation (`$.a.b[0]`), `find_index` / `select_one` (fails unless **exact 1 match**), sibling indexed lookup (`$.1[idx]`), `dec(val, scale)` + checked `i128` arithmetic (`+ - * /` with explicit rounding mode & overflow rejection), and `$param` / constants.
- **Supported generic output types (big-endian binary layout in exact `output[]` order):** `u8..u128`, `i8..i128`, `bool` (`0`/`1`), length-prefixed `utf8`/`bytes` (`u16` len + bytes, bounded by `maxLen`), bounded `list<T>` (`u16` count + elements), and ordered nested `struct`. Decoders must consume `resultLen` bytes exactly with zero trailing bytes.

### Chain-Neutral Packed `canonicalPayload` & Compressed Circuit Public Inputs
Passed outside the circuit; hashed natively (`payloadDigest = SHA256("nanofetch:payload:v1" || canonicalPayload)`):

```text
Header (181 bytes fixed):
  version: u16 (2B)
  feedId: bytes32 (32B)
  policyHash: bytes32 (32B)
  requestHash: bytes32 (32B)
  caBundleHash: bytes32 (32B)
  observedAtMs: u64 (8B)
  hasSourceTime: u8 (1B, strictly 0 or 1)
  sourceTimestampMs: u64 (8B, 0 if hasSourceTime == 0)
  challenge: bytes32 (32B, all-zero = absent)
  resultLen: u16 (2B)
Body:
  packedResultBytes: [u8; resultLen]
```

- **Compressed circuit public inputs (2 field elements per circuit!):**
  - Instead of exposing 8–10 separate curve/hash limbs, each circuit computes a single tagged SHA-256 public-input commitment in-circuit and exposes only its **two range-checked 128-bit limbs (`< 2^128`)**:
    - **Registration `publicInputsHash`** = `SHA256("nanofetch:reg-pub:v1" || pubKey64 || signerConfigHash || caBundleHash || startMs || endMs)` where `endMs = startMs + leaseMs` is fixed/bound inside the Nitro-attested `user_data` (preventing first-submitter lease truncation DoS) and Nitro `user_data` carries a distinct `"nanofetch:nitro-reg:v1"` domain tag (preventing per-fetch timestamp attestations from being replayed as registrations).
    - **Update `publicInputsHash`** = `SHA256("nanofetch:upd-pub:v1" || pubKey64 || signerConfigHash || payloadDigest)` verifying low-S `secp256k1` over `SHA256("nanofetch:update:v1" || signerConfigHash || payloadDigest)`.
  - Verifiers derive the 2 limbs natively from stored key/policy state + `canonicalPayload` bytes — never duplicating public inputs in transaction calldata.
- **Explicit Solana & EVM wire budgets:**
  - Solana legacy/v0 transactions cap at **1,232 bytes** total. With 181B header + ~388B BSB22 proof = ~569B before accounts, signatures, and framing, Stage 1 measures exact serialized Solana consumer transactions and pins a hard `MAX_ONCHAIN_RESULT_LEN` cap (expected ~350–450B for single-tx Solana verification).

### Transparent On-Chain Consumer Policy & Narrow CA Rotation
```text
ConsumerPolicy (immutable / readable on-chain):
  version, feedId
  requestMethod, requestUrl          # Plaintext on-chain; combined with headersHash/bodyHash/paramsHash
  headersHash, bodyHash, paramsHash  # Contract derives exact requestHash at init
  policyHash                         # Hash of the full JSON schema & expression rules
  enclaveCodeHash                    # Immutable H(nitroRoot, PCR0..2, proofSystemId, keySchemeId)
  requiresSourceTime, maxLeaseMs, maxAgeMs, maxSkewMs, zkOnly, allowPostExpiryDelivery
  caAdmin                            # Optional narrow role (set to none/address(0) for permanent pin)

AcceptedCaBundles (updatable ONLY by caAdmin; cannot touch URL, params, schema, PCRs, or freshness):
  caBundleHash -> {
    activateMs, retireMs,            # Half-open window [activateMs, retireMs)
    distrustFromMs,                  # Earliest distrusted observation time (0 = none; monotonic earlier-only)
    signerConfigHash                 # Auto-computed on-chain: SHA256(TAG || enclaveCodeHash || caBundleHash)
  }
  # Emits provenance event: (caBundleHash, signerConfigHash, date "2026-12-03",
  # sourceUrl "https://curl.se/ca/cacert-2026-12-03.pem", activateMs, retireMs)
```

*(Trust transparency note: an on-chain URL records `caAdmin`'s provenance claim; `caAdmin` controls which roots are accepted unless permanently disabled. `curl.se`'s extracted Mozilla PEM omits some browser-imposed CA path/distrust constraints, which consumers opt into when pinning a `curl.se` snapshot.)*

---

## 3. Ordered Implementation Roadmap

Ordered to retire the hardest cryptographic and cross-chain risks **first**, before writing surrounding infrastructure.

### Stage 0 — Workspace & Toolchain Bootstrap
1. Initialize root `package.json` (scripts invoking `pnpm`, `go`, `forge`, `cargo build-sbf`, `cargo test`), `pnpm-workspace.yaml` (`packages/policies`, `packages/service`), Go 1.26+ module (`packages/tee/go.mod` pinned to `github.com/consensys/gnark v0.16.5+`), Foundry (`packages/contracts/evm/`), Pinocchio crate (`packages/contracts/svm/`), TS package (`packages/service/`), and skeleton `sst.config.ts`.
2. Verify root `pnpm check` compiles empty scaffolds across all 4 packages.

### Stage 1 (Milestone 1) — Cross-Target Proof & Real Nitro Feasibility Spike
1. **Minimal 3-target update proof spike:**
   - Implement the `update` circuit in `packages/tee/circuits/` (`gnark v0.16.5`, low-S `secp256k1`, compressed 2-limb public input).
   - Select **one** unified BSB22 hash-to-field function (`WithProverHashToFieldFunction` matched identically in gnark prover, Solidity verifier export, `groth16-solana` `bsb22`, and TS SDK verifier).
   - Verify the **exact same saved proof bytes** pass on EVM (Foundry), Solana (Mollusk + LiteSVM), and TypeScript SDK, and fail on a negative vector mutating only the BSB22 commitment PoK.
   - Record baseline EVM gas, Solana CUs, and exact serialized Solana transaction byte budget (`MAX_ONCHAIN_RESULT_LEN`).
2. **Real Nitro registration hardware spike:**
   - Implement the `registration` circuit in `packages/tee/circuits/` (`gnark v0.16.5`: COSE_Sign1 ES384/SHA-384, bounded DER X.509 cert chain to pinned AWS Nitro root, cert validity at attestation timestamp, exact `PCR0/1/2` + `enclaveCodeHash` + `signerConfigHash`, attested `pubKey`/`caBundleHash`/`leaseMs` with registration domain tag).
   - Run a real production AWS Nitro attestation document through the prover on the candidate Nitro-capable EC2 instance **after** Nitro reserves enclave CPU and RAM.
   - Record peak RAM, proving-key size, witness/proving latency, and elapsed time from attestation to usable on-chain registration (verifying comfortable margin inside the 1-hour lease).

### Stage 2 — Policies, Pinned `curl.se` CA Registry & Golden Vectors (`packages/policies/`, `packages/tee/protocol/`)
1. Define JSON Schemas in `packages/policies/schema/` for generic feed policies, binary output descriptors, and `ca/bundles.json` (`id`, `date`, `sha256`, `sourceUrl`, `checksumUrl`, `certCount`, `status`).
2. Pin an initial dated snapshot (`https://curl.se/ca/cacert-YYYY-MM-DD.pem` + `.sha256`, e.g., `2026-12-03`) in `packages/policies/ca/`.
3. Author launch feed policies in `packages/policies/feeds/` using the single generic format:
   - Binance (spot trades, futures, perp mark/index, signed funding)
   - Lighter (perp prices, signed funding)
   - Hyperliquid (perp mark/mid prices & signed funding over `POST /info` + `metaAndAssetCtxs`)
   - Custom public JSON API feed (including nested struct + `> 2^53` integer field)
4. Implement `packages/tee/protocol/` (canonical serialization, hashing, bounded fixed-point expression interpreter, big-endian codec) and emit golden vectors into `packages/policies/vectors/` (including fixed-length vs. chunked HTTP samples, Hyperliquid same-URL/different-body AND identical-HTTP-bytes/two-instrument fixtures, negative funding rate, nested struct, `> 2^53` integer, and malformed negatives).

### Stage 3 — Pure-Go Enclave, Single-Binary EC2 Prover & `.eif` Build (`packages/tee/`)
1. **Enclave (`tee/enclave/`):**
   - Pure-Go `/dev/nsm` `ioctl` + CBOR client (plus dev-only mock strictly behind a build tag excluded from `.eif` builds), verifying returned nonces and enforcing distinct tags for registration vs. per-fetch timestamps (`t1` pre-handshake, `t2` post-body).
   - Fail-closed raw `cacert.pem` loader (`SHA256` exact bytes, reject malformed blocks or empty store, immutable for key lease).
   - Pure-Go `crypto/tls` over `mdlayher/vsock` (TLS 1.3 + hybrid ML-KEM, full handshake per fetch, strict hostname + `t1` cert validity, optional per-feed hybrid-KEX enforcement, stalled-read deadline).
   - Custom strict HTTP/1.1 framing reader (uncompressed `200`, no redirects, exact `Content-Length` or complete chunked framing, strict end-of-response without hanging on keep-alive, size/chunk/framing caps) + streaming `json.Decoder` token walker rejecting duplicate object keys and depth/work breaches.
   - Single signing path (`fetch -> generic extract -> event-time check -> canonical low-S secp256k1 sign`) + key slice wiping on rotation.
2. **EC2 Parent Prover (`tee/prover/`):**
   - Single static Go binary: opaque `vsock`-to-TCP TLS relay (restricted to configured public API allowlist in hosted mode), HTTP job API (`/health`, `/registration`, `/observe`), cold/warm key rotation, and in-process `gnark v0.16.5` proving.
3. **Deterministic Build (`tee/build/`):**
   - Deterministic `CGO_ENABLED=0 go build -trimpath -buildvcs=false` + `nitro-cli build-enclave`; verify identical `PCR0`/`PCR1`/`PCR2` across clean builds (and pinned EIF metadata when checking full `.eif` hash).

### Stage 4 — Finalized Circuits & Production Ceremony Spec (`packages/tee/circuits/`)
1. Freeze `registration` and `update` circuits on patched `gnark v0.16.5+` and export final Solidity verifiers, Solana VKs, and TS VK artifacts.
2. Document and script the production Groth16 trusted-setup ceremony (verified Phase-1 Powers of Tau transcript + circuit-specific Phase-2 MPC with published transcripts and artifact hashes in `packages/policies/vectors/release-manifest.json`; disposable `groth16.Setup` keys strictly marked dev-only).
3. Save final canonical proofs from **two real independent operators** into `packages/policies/vectors/`.

### Stage 5 — Off-Chain SDK & Reference Verifier (`packages/service/sdk/`)
1. Implement canonical policy/request hashers and binary payload decoder in TypeScript passing 100% of golden vector parity tests (including BigInt handling for `> 2^53` integers).
2. Implement complete off-chain verification matching EVM/SVM semantics (including BSB22 commitment verification, CA `[activateMs, retireMs)` & `distrustFromMs`, lease/skew/age, ordering/challenges).
3. Implement minimal EVM calldata and Solana instruction encoders.

### Stage 6 — On-Chain Verifiers (`packages/contracts/evm/` & `packages/contracts/svm/`)
1. **EVM (`contracts/evm/`):**
   - Integrate gnark-exported `Groth16Verifier` with unified BSB22 hash-to-field.
   - Implement `KeyRegistry` (permissionless, fixed/attested expiry preserved immutably on duplicate registration) and `NanoFetchVerifier` (transparent `ConsumerPolicy`, optional narrow `caAdmin` auto-recomputing `signerConfigHash` + emitting `curl.se` provenance events, checked `block.timestamp * 1000` conversion, ZK-only default + opt-in low-S `ecrecover`, lease/skew/age/ordering/atomic challenge consumption).
   - Run Foundry unit, fuzz, gas, and golden-vector conformance suites.
2. **Solana (`contracts/svm/`):**
   - Implement `#![no_std]` Pinocchio program with PDA key registry, consumer policy account, `groth16-solana` (`bsb22`) via `alt_bn128`, opt-in `secp256k1_recover`, and identical policy/CA/time/challenge rules.
   - Validate exact same saved proofs + full serialized transactions under Mollusk (CU benchmarks) and LiteSVM (time-warp & multi-instruction tests).

### Stage 7 — Gateway, Safe `@x402/core` Payments & Passive Archive (`packages/service/gateway/`)
1. Implement shared Hono core (`app.ts`):
   - `GET /v1/policies` — feed catalog, `policyHash`, schemas, pricing, active `enclaveCodeHash`/`signerConfigHash`, dated `curl.se` CA links + SHA-256, and VKs/registration evidence.
   - `POST /v1/observe` — pluggable auth/payment (`free`, `api-key + quota`, direct `@x402/core` integration **never** using default middleware that settles `202 Pending`), coalescing by `(policyHash, requestHash, signerConfigHash, updateMode, challenge)` independently of buyer purchase records, hot cache, and cold-start `202 Pending` + retry hint.
   - `GET /v1/archive` — passive lookup by `(policyHash, requestHash, observedAtMs)` returning immutable record IDs (supporting multiple operators in the same ms) and re-checking current `distrustFromMs` cutoffs on delivery; every live observation archives both signature and update proof while the EC2 parent is warm so offline reads need zero prover compute.
   - `GET /v1/purchases/:id` — payer-authenticated idempotent retrieval of result + settlement receipt, reconciling uncertain facilitator settlements before retrying.
2. Wire thin AWS adapters (DynamoDB conditional writes + cache/index, S3 proof objects) and Cloudflare adapters (Durable Objects single-writer coalescer/purchases, KV hot cache, R2 proof objects, D1 index).

### Stage 8 — Fleet Controller, Unified SST v3 Deployment & Live Benchmarks (`packages/service/fleet/`, `sst.config.ts`)
1. Implement scoped AWS fleet controller managing preprovisioned Nitro-enabled EC2 instances (tag-scoped `StartInstances`/`StopInstances`, `DescribeInstances` on `*`, authenticated Cloudflare caller verification, `minHosts >= 0`, `maxHosts`, `idleTimeout` drain).
2. Complete root `sst.config.ts` supporting `gatewayTarget = "aws" | "cloudflare"` (single migration owner for Cloudflare Durable Objects, upgrade-tested against existing purchase/archive state).
3. Run live E2E acceptance tests and publish instance types, two Nitro time reads per fetch, cold boot time, registration proof time, warm request latency, and measured cost.

---

## 4. Component Invariants & E2E Test Requirements

### A. Policies, CA Registry & Protocol Encoding (`packages/policies/`, `packages/tee/protocol/`)
- **Invariants:**
  - Every hash purpose has a distinct domain tag and version; variable components in canonical preimages are length-prefixed; policy JSON uses deterministic serialization (RFC 8785) with exact decimal strings.
  - `requestHash` binds `method`, `url`, `headers`, `body`, **and all validated extraction selector parameters** (`paramsHash`).
  - `caBundleHash == SHA256(exact raw cacert-YYYY-MM-DD.pem bytes)` matching `curl.se`'s dated `.sha256`; floating `cacert.pem` URLs are never fetched at build or runtime.
  - Binary output encoding is big-endian fixed-order and consumes `resultLen` bytes exactly; expression evaluation is bounded, loop-free, float-free, and rejects overflow or non-exact matches.
- **Test requirements:**
  - Cross-language parity (Go, TS, Solidity, Solana Pinocchio) on all launch feeds, negative funding rates with interval, nested structs, and values `> 2^53`.
  - **Hyperliquid collision suite:** same `POST /info` URL with different bodies yields distinct `requestHash`; identical HTTP bytes (`metaAndAssetCtxs`) selecting `BTC` vs. `ETH` yields distinct `paramsHash`/`requestHash` and cannot cross-satisfy cache or verifier checks.

### B. Pure-Go Enclave (`packages/tee/enclave/`)
- **Invariants:**
  - Ephemeral private key, TLS session keys, and raw HTTP responses stay strictly inside enclave memory; key bytes are wiped on rotation.
  - Fails closed at boot if `cacert.pem` has any invalid PEM block or zero certs; `caBundleHash` is immutable for the key's lease.
  - Only the authenticated fetch-and-extract path can invoke the signer; no generic signing RPC exists.
  - TLS hostname, HTTP authority, and signed request derive from the same validated values; fresh full TLS 1.3 handshake per fetch (checking negotiated hybrid KEX if required by policy), validating certs strictly against the bound CA bundle, hostname, and `t1`.
  - Two fresh `/dev/nsm` attestations with verified random nonces per fetch (`t1` pre-handshake, `t2` post-body); enforce `t2 >= t1` and `t2 - t1 <= maxRequestDurationMs`; registration attestations use a distinct domain tag from fetch timestamps.
  - Strict HTTP/1.1 framing accepts only uncompressed `200`, no redirects, exact `Content-Length` or complete chunked framing (ending cleanly without hanging on keep-alive), enforces stalled-read deadlines, and rejects dual/conflicting framing headers, truncation, trailing bytes, or size/chunk/framing caps before extraction.
  - Streaming JSON walker rejects duplicate object keys, depth/work breaches, missing required fields, wrong types, 0 or `>1` selector matches, decimal scale mismatch, and `i128` overflow identically across both framing modes.
  - Event-time feeds require `sourceTimestampMs` and validate age/skew against `observedAtMs` before signing; caller `challenge` is bound into the signed payload.
- **Test requirements:**
  - Same sample response over `Content-Length` vs. chunked framing yields identical canonical payload bytes across launch venues and the custom JSON feed.
  - Negative suite: HTTP 302, gzip, dual `Content-Length` + `Transfer-Encoding`, truncated chunk, oversized body, stalled read timeout, duplicate JSON key, 0 or 2 selector matches, missing event time, overflow, and `t2 - t1 > maxRequestDurationMs` all fail with zero signature emitted.
  - Reproducible build check: clean `.eif` builds yield identical `PCR0`/`PCR1`/`PCR2` and exclude dev mock NSM tags.

### C. `gnark v0.16.5` Circuits & Single-Binary EC2 Prover (`packages/tee/{circuits,prover}/`)
- **Invariants:**
  - Built on patched `gnark >= v0.16.5` (no known emulated-arithmetic or ECDSA forgery advisories).
  - Registration circuit verifies exact COSE_Sign1 signed bytes, protected ES384 algorithm, bounded DER X.509 cert chain + constraints + validity at attestation timestamp up to pinned AWS root, exact indexed `PCR0`/`PCR1`/`PCR2` (non-zero/non-debug), registration domain tag, canonical on-curve `pubKey64`, `caBundleHash`, `enclaveCodeHash`, `signerConfigHash`, and attested fixed lease `0 < endMs - startMs <= 1 hour`.
  - Update circuit verifies canonical low-S `secp256k1` signature over `SHA256("nanofetch:update:v1" || signerConfigHash || payloadDigest)`.
  - Compressed `publicInputsHash` limbs are range-checked `< 2^128`; one unified BSB22 hash-to-field function is enforced across prover and all 3 verifiers.
  - Hosted parent TLS relay restricts destinations to configured public API scopes and never sees private keys or plaintext responses.
- **Test requirements:**
  - Reject forged Nitro COSE signature, wrong protected alg, expired/untrusted X.509 cert, debug/zero PCRs, replayed fetch-timestamp attestation, tampered `caBundleHash`, lease > 1h, high-S malleable signature, aliased `>= 2^128` limb, and mutated BSB22 commitment PoK.
  - Real hardware benchmark on target Nitro EC2 parent (with enclave CPU/RAM reserved) + two real independent operators producing interchangeable registration and update proofs.

### D. On-Chain & Off-Chain Verifiers (`contracts/{evm,svm}/`, `service/sdk/`)
- **Invariants (identical across EVM, Solana, and TS SDK):**
  - Registration is permissionless and operator-agnostic; rejects untrusted `signerConfigHash` or invalid lease; duplicate registration preserves original `endMs`.
  - Default mode is **ZK update only**; direct signatures require explicit consumer opt-in and canonical low-S `secp256k1` verification over the identical tagged preimage.
  - Verifier derives `payloadDigest` and the 2-limb circuit public inputs natively from stored state + raw `canonicalPayload`; requires exact match on `version`, `feedId`, `policyHash`, `requestHash`, `caBundleHash`, and `payload.caBundleHash == registeredKey.caBundleHash`.
  - CA windows enforce `[activateMs, retireMs)` and `distrustFromMs` (reject `observedAtMs >= distrustFromMs`, monotonic earlier-only): live checks validate at `observedAtMs` and `nowMs`; historical checks validate at `observedAtMs` under the latest published cutoff. Narrow `caAdmin` can only rotate CA bundles (auto-recomputing `signerConfigHash`) and can never mutate `enclaveCodeHash`, `policyHash`, `requestHash`, or mode/freshness bounds; `caAdmin = none` permanently locks the bundle.
  - Observation lease always enforces `startMs <= observedAtMs < endMs` (strict `<`). Default live policy also enforces `startMs <= nowMs < endMs`; optional post-expiry delivery policy still requires in-lease `observedAtMs` plus age/CA checks.
  - Clock skew defaults to `0`, applies `min(feedSkew, consumerSkew)`, clamps allowed future timestamps to age `0`, and **never extends a key lease**. Checked chain-seconds → ms conversion.
  - Event-time feeds require and bound `sourceTimestampMs` and `observedAtMs` (ordering by `sourceTimestampMs`); fetch-time feeds bound and order by `observedAtMs`. Zero challenge = absent; required non-zero challenge is consumed atomically with the application action.
- **Test requirements:**
  - **Cross-target parity E2E:** Same saved registration proof, ZK update proof, and direct signature from two independent operators verify identically on EVM, Solana, and TS SDK within EVM gas and Solana CU / 1,232-byte tx limits.
  - **Negative parity suite (all 3 targets):** substituted param/body/selector (`requestHash` mismatch), substituted `caBundleHash`, mutated BSB22 commitment PoK, direct sig sent to ZK-only consumer, `observedAtMs == endMs`, just-before-expiry delivered just-after-expiry under both live policies, skew boundary violations, missing source time when `requiresSourceTime == true`, older timestamp replay, and reused challenge.
  - **CA lifecycle E2E:** Rotate external `curl.se` bundle with unchanged circuit VKs (opted-in consumer accepts; pinned-old rejects); test embedded bundle update requiring new PCRs; verify archived proof remains valid after key expiry until retroactive `distrustFromMs` invalidates it.

### E. Gateway, Payments, Passive Archive & SST Infra (`service/{gateway,fleet}/`, `sst.config.ts`)
- **Invariants:**
  - Coalescing & hot cache share work ONLY when `(policyHash, requestHash, signerConfigHash, updateMode, challenge)` match (different challenges or Hyperliquid instruments never collide) AND the observation passes caller verification before delivery.
  - Payments use `@x402/core` directly, gating settlement strictly on a durably stored verified result (never settling `202 Pending` or errors); purchase records bind payer, authorization, price, network, request identity, and result digest; settlement intent is persisted before calling the facilitator and reconciled on uncertain replies; receipt retrieval is payer-authenticated.
  - Live proof generation passively archives `(recordId, canonicalPayload, enclaveSignature, updateProof, registrationEvidence, versionIds)` indexed by `(policyHash, requestHash, observedAtMs)` (supporting multiple records per ms); historical reads re-apply current `distrustFromMs` cutoffs while EC2 provers are scaled to zero.
  - Fleet controller authenticates callers, tag-scopes `StartInstances`/`StopInstances` over preprovisioned Nitro EC2 instances within `[minHosts, maxHosts]`, and drains active jobs before `idleTimeout` stop.
- **Test requirements:**
  - **Dual-template E2E (both `gatewayTarget="aws"` and `gatewayTarget="cloudflare"`):**
    - Scale-from-zero (`minHosts = 0`): cold request triggers wake-up, returns `202 Pending` with **zero** payment settlement, succeeds once warm; warm path returns directly.
    - Concurrency: N matching requests share 1 proof job; distinct `challenge` or distinct Hyperliquid `coin` requests execute separate jobs.
    - Payment crash recovery: simulate crash **after external facilitator settlement and before local receipt write** → retry reconciles the same authorization without double-charging and returns result + receipt.
    - Offline archive: stop all EC2 provers (`0` hosts), verify historical lookups (including same-ms multi-operator records and updated `distrustFromMs` rejection).
    - Policy catalog & upgrades: `GET /v1/policies` matches `packages/policies/` and active `curl.se` CA provenance; test SST upgrade against existing Durable Object / DynamoDB state.
    - Benchmark report: publish instance types, two Nitro time reads per fetch, cold boot time, registration proof time, warm latency, and measured cost.
