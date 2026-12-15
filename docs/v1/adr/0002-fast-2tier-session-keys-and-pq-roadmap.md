# ADR-0002: Fast 2-Tier Session-Key Amortization, Multi-Feed Bundling & Post-Quantum Roadmap

- **Status:** Proposed (2026-12-15)
- **Scope:** `packages/tee`, `packages/prover`, `packages/contracts`

## Context

Direct per-request AWS Nitro proving (`profileId = 0x0001`, `gnark` BN254) takes ~6.6s on 14 CPU cores because AWS Nitro NSM only signs with ECDSA P-384 / SHA-384—forcing 5× P-384 ECDSA + 5× SHA-384 in-circuit (~80%+ of 7.92M R1CS constraints) on every observation. Additionally, BN254 pairings are not post-quantum safe, and hand-coding ASN.1 DER parsing in `gnark` does not scale cleanly to GCP AMD SEV-SNP, Intel TDX, or future AWS ML-DSA attestations.

## Decision

1. **Append-Only `profileId` Prover Router (`proof[0:2]`):** Keep `0x0001` (`gnark` BN254) as the live v1.0 baseline while reserving clean immutable profile slots in `NanoFetchRouter`:
   - `0x0001`: Direct `gnark` Groth16 (BN254) — v1.0 production baseline.
   - `0x0002`: Direct `SP1` Hypercube + BLS12-381 Groth16 (+ VEIL ZK STARK layer) — Rust multi-vendor TEE verification (AWS Nitro, GCP SEV-SNP, Intel TDX, future AWS ML-DSA).
   - `0x0003`: **2-Tier Boot Session-Key Amortization (Fast Classical)** — once per enclave boot, generate ephemeral `sk_ephem` in volatile RAM, bind `pk_ephem` in NSM `attestation.public_key`, and prove the heavy P-384 chain once; per-request observations sign with BabyJubjub EdDSA + Poseidon2 (~10k–15k R1CS, `<50 ms` on 1 core) or optional EVM `secp256k1` (`ecrecover` ~3k gas).
   - `0x0004`: **2-Tier Minimalist Post-Quantum (`leanXMSS` + `leanVM`)** — bind a single-tree stateful `leanXMSS` root (`2^16` WOTS+ leaves, zero FORS / hypertree overhead) in NSM `public_key`. Because enclave RAM is volatile and non-cloneable across reboots, a monotonic RAM leaf counter is safe. Aggregate batches on CPU via `leanEthereum/leanVM` Keccak-256 STARK (`~1,950 sigs/s`, transparent, directly compatible with Ethereum PQAI27 / EIP-8288 dependency folding at `~33k` gas).
2. **Multi-Feed Enclave Bundling:** Allow the enclave to fetch `N` `PolicyV1` feeds in one pass, commit `bundleRoot = merkleRoot(leafStatementHashes)` in a single NSM attestation or Tier-2 signature, and prove all `N` observations in one proof.
3. **Explicit Tier-2 Clock Semantics:** Document clearly that Tier-2 per-request timestamps use the measured enclave monotonic clock anchored to the boot NSM timestamp (and optional periodic NSM heartbeats) rather than per-request hardware NSM calls.

## Consequences

- Consumer business logic and `specId` never change when upgrading from `0x0001` → `0x0002` / `0x0003` / `0x0004`—consumers simply update `trustId` and rehash `feedId`.
- `packages/tee/enclave/nsm.rs` must expose `public_key` binding on boot from day one of v1 so Tier-2 profiles require minimal enclave changes later.
