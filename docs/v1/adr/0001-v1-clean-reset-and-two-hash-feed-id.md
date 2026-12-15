# ADR-0001: Clean v1 Reset, Dropping `challenge`, and 2-Hash `feedId` Composition

- **Status:** Proposed (2026-12-15)
- **Scope:** Protocol wire format, circuit commitments, EVM/SVM verifiers

## Context

The pre-1.0 codebase accumulated mixed protocol versions (`raw-nitro-v2`, `nanofetch:observe:v2`, `zk-nitro-v3`, `nanofetch:stmt:v3`, policy `version: 1`) alongside three major ergonomic and operational bottlenecks:
1. Mandatory nonzero `challenge` forced removing the shared proof cache (`0003_remove_proof_cache.sql`) and complicated consumer contracts.
2. Custom binary payload framing prevented native `abi.decode(payload, (OurParsedType))`.
3. Hashing all trust pins (`PCR0..2`, `caHash`, `profileId`) and feed specs (`schemaHash`, `policyHash`, `requestHash`) flatly—or coupling `feedId` to a feed name string—made CA rotation, enclave upgrades, and prover upgrades brittle.
4. Hashing `feedId` with `keccak256` inside `gnark` risks pushing the existing ~7.92M-constraint BN254 circuit over the $2^{23}$ (`8,388,608`) Perpetual Powers of Tau domain limit.

## Decision

1. **Reset cleanly to `v1`:** Treat current `v2`/`v3`/beta artifacts as pre-1.0. All v1 domain tags start cleanly at `:v1` (`nanofetch:policy:v1`, `nanofetch:trust:v1`, `nanofetch:spec:v1`, `nanofetch:feed:v1`, `nanofetch:observe:v1`, `nanofetch:stmt:v1`).
2. **Drop `challenge` from v1 core:** Remove `challenge` from `CanonicalPayload`, `statementHash`, and `INanoFetchVerifier.verify`. Every verified observation is cacheable and shareable by default; consumers enforce freshness and monotonicity via `observedAtMs` (and any event timestamp inside `OurParsedType`).
3. **2-Hash `feedId` Composition:**
   - `trustId = sha256("nanofetch:trust:v1" || profileId:u16 || rootCaHash:32 || pcr0:48 || pcr1:48 || pcr2:48 || caHash:32)`
   - `specId  = sha256("nanofetch:spec:v1"  || schemaHash:32 || policyHash:32 || requestHash:32)`
   - `feedId  = sha256("nanofetch:feed:v1"  || trustId:32 || specId:32)`
   - Putting `profileId` inside `trustId` paired with an **append-only / immutable** `NanoFetchRouter` guarantees cryptographic isolation between prover circuits with zero extra `profileMask` storage.
   - On-chain consumers store 2 hashes (`SPEC_ID` + updatable `trustId`), rehash `feedId` when rotating CAs/enclaves/provers, and retain full control over their own rotation policy.
4. **SHA-256 In-Circuit, Keccak-256 Outside-Circuit:** Keep all in-circuit hashes on fixed-width SHA-256 (`gnark` already uses it; EVM `sha256` precompile and Solana `hashv` are cheap). Compute `payloadHash = keccak256(abiPayload)` outside the circuit (enclave + EVM/SVM verifier), keeping `CanonicalPayload` fixed-size and allowing arbitrarily large ABI payloads with zero extra circuit constraints.

## Consequences

- `INanoFetchVerifier.verify(bytes32 feedId, bytes calldata proof, bytes calldata payload) external view returns (uint64 observedAtMs)` becomes a single permanent interface across EVM and SVM.
- Breaking wire change vs. pre-1.0 `zk-nitro-v3`; requires a fresh v1 enclave build, v1 circuit compilation/ceremony, and clean deployment cutover.
