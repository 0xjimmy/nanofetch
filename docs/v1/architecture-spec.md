# NanoFetch v1 Architecture & Minimalist Protocol Specification

**Status:** Canonical Target Specification (`v1`)  
**Scope:** Minimalist TEE + ZK HTTPS Oracle with 2-Hash `feedId`, Native Solidity ABI Payloads (EVM & SVM), Fast 2-Tier Session-Key Proving, Multi-Feed Bundling, and Post-Quantum Agility

---

## 1. Design Principles

1. **Two-Line On-Chain Consumption (EVM & SVM):** Consumers pin a `bytes32 feedId` (or derive it from 2 hashes: `trustId` + `specId`), call `verifier.verify(feedId, proof, payload)` (reverts on invalid), and decode `payload` directly with `abi.decode(payload, (OurParsedType))` on EVM or its zero-overhead Solidity ABI reader on Solana SVM.
2. **2-Hash `feedId` Composition (`trustId` + `specId`):**
   - `trustId` commits to **how** the proof was produced and verified (`profileId`, hardware root CA, enclave measurements `PCR0..2`, HTTPS root CA bundle).
   - `specId` commits purely to **what** is fetched and **how** it is extracted/encoded (`schemaHash`, `policyHash`, `requestHash`).
   - `feedId = sha256("nanofetch:feed:v1" || trustId || specId)`. Consumers store `(trustId, SPEC_ID)` and rehash `feedId` on CA rotation, enclave update, or prover/PQ upgrade—without touching feed logic or consumer ABI.
3. **Zero `challenge`, Cacheable by Default:** Removing `challenge` collapses the statement to `(feedId, observedAtMs, payloadHash)` and makes every fresh proof shareable across callers and contracts within TTL. Consumers enforce freshness and monotonicity via `observedAtMs` (and optional event timestamps inside `OurParsedType`).
4. **In-Circuit Guard Encapsulation:** `startedAtMs <= observedAtMs`, `observedAtMs - startedAtMs <= maxRequestDurationMs`, and `certValidFromMs <= observedAtMs <= certValidUntilMs` are enforced inside the circuit/zkVM and kept off the public on-chain ABI.
5. **SHA-256 In-Circuit, Keccak-256 Outside-Circuit:** All hashes computed inside the `gnark` circuit (`trustId`, `specId`, `feedId`, `user_data`, `statementHash`) use fixed-width **SHA-256** so BN254 R1CS stays comfortably below the $2^{23}$ Perpetual Powers of Tau ceiling. `payloadHash = keccak256(abiPayload)` is computed by the enclave and on-chain verifiers (cheap on both EVM and Solana `keccak::hashv`), never hashed inside the circuit.
6. **Append-Only Prover Routing via `proof[0:2]` (`profileId`):** Packing `[2B profileId | 8B observedAtMs | rawProof]` into `proof` and binding `profileId` inside `trustId` ensures each verifier slot in `NanoFetchRouter` is immutable and cryptographically isolated across `gnark`, `SP1`, 2-tier session-key circuits, and PQ `leanVM` STARKs.

---

## 2. End-to-End Minimal State Machine

```mermaid
flowchart LR
    C[Caller / App / Agent] -->|POST /v1/observe| GW[1. Gateway Worker\nAuth + x402 / MPP + Input Guard]
    GW -->|fresh feedId hit| CACHE[(Shared Proof Cache\nDO + R2 TTL)]
    GW -->|settled payment replay| CACHE
    GW -->|cache miss| DO[2. Fleet DO\nFIFO Queue + feedId Coalesce]
    DO -->|wake if idle| HC[3. HostController\nAWS EC2 / GCP SEV-SNP Pool]
    HC -->|host ready| TEE[4. Measured TEE\nTLS 1.3 + nf-dsl-v1 + ABI + NSM]
    TEE -->|Attestation + ABI payload| PROVER[5. Prover Worker\ngnark / SP1 / 2-Tier / leanVM]
    PROVER -->|packed proof + payload| VERIFY[6. Independent Verifier\nStateless Check]
    VERIFY -->|valid| SETTLE[7. Archive R2 + Settle\nx402 / MPP / Quota]
    SETTLE -->|200 OK| C
    C -->|verify + ABI decode| CHAIN[8. On-Chain Consumers\nEVM Solidity & Solana SVM]
```

### Enclave & Prover Sequence (Direct Mode `0x0001` / `0x0002`)

```mermaid
sequenceDiagram
    participant GW as Gateway / Fleet DO
    participant P as Untrusted Host Parent
    participant E as Measured Enclave (TEE)
    participant N as Hardware NSM (/dev/nsm)
    participant S as Upstream HTTPS API
    participant Z as Prover (gnark / SP1)

    GW->>P: TeeRequest (policyJson, caPem)
    P->>E: VSOCK frame
    E->>N: Attest(user_data=null, nonce=rand32)
    N-->>E: Signed start time (t1)
    E->>S: Fresh TLS 1.3 (cert time=t1, optional X25519MLKEM768)
    S-->>E: Strict HTTP/1.1 200 (uncompressed, bounded)
    E->>E: Strict JSON -> nf-dsl-v1 -> abi.encode(OurParsedType)
    E->>N: Attest(user_data=sha256("nanofetch:observe:v1" || canonical), nonce=rand32)
    N-->>E: COSE_Sign1 (P-384, PCR0..2, t2=observedAtMs)
    E-->>P: TeeResponse (canonicalPayload, abiPayload, attestationDoc)
    P->>Z: ProverInputs (public statementHash, private witness)
    Z-->>P: Packed proof [2B profileId | 8B observedAtMs | rawProof]
    P-->>GW: ObserveResponse (feedId, trustId, specId, proof, payload)
```

---

## 3. Canonical Hash Domains & Wire Formats (`v1`)

All integers are big-endian. All domain tags are ASCII literals with zero trailing null bytes.

```text
policyHash    = sha256("nanofetch:policy:v1" || canonicalPolicyJson)
requestHash   = sha256(exactHttp11WireBytes)
schemaHash    = keccak256(canonicalSolidityAbiTupleSignature)      // e.g. "(uint256,uint64)"
caHash        = sha256(caBundlePemBytes)
payloadHash   = keccak256(abiPayload)                              // pure abi.encode(OurParsedType)

trustId       = sha256("nanofetch:trust:v1" || profileId:u16 || rootCaHash:32 || pcr0:48 || pcr1:48 || pcr2:48 || caHash:32)
specId        = sha256("nanofetch:spec:v1"  || schemaHash:32 || policyHash:32 || requestHash:32)
feedId        = sha256("nanofetch:feed:v1"  || trustId:32    || specId:32)

observeDigest = sha256("nanofetch:observe:v1" || canonicalPayload)
statementHash = sha256("nanofetch:stmt:v1"    || feedId:32 || observedAtMs:u64 || payloadHash:32)
```

### Packed Proof Format

```text
proof = profileId:u16 || observedAtMs:u64 || rawProofBytes
```

- `profileId`: 2-byte unsigned big-endian identifier selecting an immutable verifier backend (`0x0001`..`0xFFFF`).
- `observedAtMs`: 8-byte unsigned big-endian hardware-attested timestamp in Unix milliseconds.
- `rawProofBytes`: Backend-specific proof bytes (e.g., exact 384 bytes for `0x0001` `gnark` Groth16 BN254).

---

## 4. Pipeline Types & Minimal Pseudocode

### 4.1 TEE Input & Execution (`TeeRequest` → `TeeResponse`)

```ts
type TeeRequest = {
  policyJson:         bytes;    // canonical PolicyV1 JSON
  expectedPolicyHash: bytes32;  // sha256("nanofetch:policy:v1" || policyJson)
  caBundlePem:        bytes;    // pinned HTTPS root CAs
  expectedCaHash:     bytes32;  // sha256(caBundlePem)
};

type TeeResponse = {
  canonicalPayload:   bytes;    // fixed-layout internal CanonicalPayload
  abiPayload:         bytes;    // pure abi.encode(OurParsedType)
  attestationDoc:     bytes;    // raw Nitro COSE_Sign1 CBOR (or Tier-2 signed envelope)
};
```

```python
def tee_execute(req: TeeRequest) -> TeeResponse:
    policy = parse_strict_policy_v1(req.policyJson)
    assert sha256("nanofetch:policy:v1" || canonical(policy)) == req.expectedPolicyHash
    assert sha256(req.caBundlePem) == req.expectedCaHash

    # 1. Hardware start clock t1 (fresh private 32B nonce prevents NSM replay)
    t1_ms = nsm_attest(user_data=null, nonce=rand32()).timestamp_ms

    # 2. Fresh TLS 1.3 fetch (no session tickets, cert validated at t1_ms)
    body = tls13_http11_fetch(policy.transport, root_cas=req.caBundlePem, cert_time=t1_ms)

    # 3. Strict JSON (no duplicate keys, no floats) + nf-dsl-v1 bounded evaluation
    doc = parse_strict_json(body)
    env = eval_bindings(policy.program.bindings, doc, max_steps=16_384)
    for cond in policy.program.requires:
        assert eval_bool(cond, env) == true

    # 4. Pure Solidity ABI struct encoding (via alloy-dyn-abi)
    abi_payload = solidity_abi_encode_struct(policy.program.outputs, env)
    source_time_ms = eval_uint64(policy.time.sourceTimeExpr, env) if policy.time.mode == "event" else 0

    canonical = serialize_canonical_v1(
        version=uint16(1),
        schemaHash=policy.schemaHash,
        policyHash=req.expectedPolicyHash,
        requestHash=hash_http_wire(policy.transport),
        caHash=req.expectedCaHash,
        maxRequestDurationMs=policy.time.maxRequestDurationMs,
        startedAtMs=t1_ms,
        sourceTimeMs=source_time_ms,
        payloadHash=keccak256(abi_payload),
    )

    # 5. Hardware attestation binding observeDigest + t2 (observedAtMs)
    cose_doc = nsm_attest(user_data=sha256("nanofetch:observe:v1" || canonical), nonce=rand32())
    assert check_time_rules(policy.time, t1_ms, cose_doc.timestamp_ms, source_time_ms)
    return TeeResponse(canonical, abi_payload, cose_doc)
```

### 4.2 Prover Public/Private Inputs & In-Circuit Checks (`0x0001` Direct Baseline)

```ts
// Public input: 1 bytes32 statementHash split into 2x uint128 limbs for BN254/BLS12-381 Groth16
type ProverPublicInputs  = { statementHash: bytes32 };
type ProverPrivateInputs = {
  coseSigStructure: bytes;    // CBOR ["Signature1", protected, "", payload] (<= 4591 B)
  coseSignature:    bytes96;  // P-384 (r || s)
  canonicalPayload: bytes;    // fixed-size v1 CanonicalPayload (no variable result bytes!)
};
```

```python
PROFILE_ID = uint16(0x0001)

def circuit_verify_direct(pub: ProverPublicInputs, priv: ProverPrivateInputs):
    cose = parse_cose_sign1(priv.coseSigStructure)
    assert cose.protected_alg == ES384 and cose.payload.digest == "SHA384"

    # 1. Verify 4-cert X.509 DER chain from pinned AWS Nitro Root-G1 -> Leaf
    issuer = PINNED_AWS_NITRO_ROOT_G1
    v_from, v_until = issuer.not_before, issuer.not_after
    for cert in [cose.cabundle[1], cose.cabundle[2], cose.cabundle[3], cose.leaf]:
        assert cert.issuer == issuer.subject
        assert ecdsa_p384_verify(issuer.pubkey, sha384(cert.tbs), cert.sig)
        v_from, v_until = max(v_from, cert.not_before), min(v_until, cert.not_after)
        issuer = cert

    # 2. Verify COSE_Sign1 hardware signature & cert validity window at observedAtMs
    assert ecdsa_p384_verify(issuer.pubkey, sha384(priv.coseSigStructure), priv.coseSignature)
    observed = cose.payload.timestamp_ms
    assert v_from <= observed <= v_until

    # 3. Verify PCR0..2 nonzero, request duration bound, and user_data digest
    pcr0, pcr1, pcr2 = cose.payload.pcrs[0], cose.payload.pcrs[1], cose.payload.pcrs[2]
    assert pcr0 != 0 and pcr1 != 0 and pcr2 != 0
    p = parse_canonical_v1(priv.canonicalPayload)
    assert p.version == 1
    assert p.startedAtMs > 0 and p.startedAtMs <= observed
    assert (observed - p.startedAtMs) <= p.maxRequestDurationMs
    assert cose.payload.user_data == sha256("nanofetch:observe:v1" || priv.canonicalPayload)

    # 4. Recompute 2-hash feedId (all SHA-256) & assert public statementHash
    trust_id = sha256("nanofetch:trust:v1" || PROFILE_ID || ROOT_CA_HASH || pcr0 || pcr1 || pcr2 || p.caHash)
    spec_id  = sha256("nanofetch:spec:v1"  || p.schemaHash || p.policyHash || p.requestHash)
    feed_id  = sha256("nanofetch:feed:v1"  || trust_id || spec_id)
    assert sha256("nanofetch:stmt:v1" || feed_id || observed || p.payloadHash) == pub.statementHash
```

> **Constraint Bonus:** Because `canonicalPayload` commits only `payloadHash` (32 bytes) instead of embedding raw result bytes inside the circuit, `CanonicalPayload` is fixed-length (~186 bytes) and `abiPayload` can be arbitrarily large (strings, arrays, structs) with **zero extra circuit constraints**!

---

## 5. Public API & On-Chain Verifiers (EVM & SVM)

### 5.1 Gateway Response (`POST /v1/observe`, `GET /v1/archive/:id`)

```ts
type ObserveResponse = {
  feedId:       bytes32;  // sha256("nanofetch:feed:v1" || trustId || specId)
  trustId:      bytes32;  // security/prover/TEE/CA sub-hash
  specId:       bytes32;  // fetch/DSL/schema sub-hash
  observedAtMs: uint64;   // also packed at proof[2:10]
  proof:        bytes;    // [2B profileId | 8B observedAtMs | rawProofBytes]
  payload:      bytes;    // pure abi.encode(OurParsedType)
};
```

### 5.2 EVM Interface & 2-Hash Reference Consumer (Solidity `0.8.30`)

```solidity
// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface INanoFetchVerifier {
    /// @notice Verifies proof for (feedId, payload). Reverts if invalid.
    /// @param feedId  sha256("nanofetch:feed:v1" || trustId || specId)
    /// @param proof   [2B profileId | 8B observedAtMs | rawProofBytes]
    /// @param payload Pure abi.encode(OurParsedType)
    /// @return observedAtMs Hardware-attested timestamp (ms)
    function verify(
        bytes32 feedId,
        bytes calldata proof,
        bytes calldata payload
    ) external view returns (uint64 observedAtMs);
}

contract BtcPriceConsumer {
    INanoFetchVerifier public immutable verifier;
    address public owner;

    // Hash 1 (Immutable): WHAT is fetched & decoded
    bytes32 public constant SPEC_ID = 0x...;

    // Hash 2 (Updatable): WHICH prover profile + enclave + CA bundle is trusted
    bytes32 public trustId;
    bytes32 public feedId; // cached sha256("nanofetch:feed:v1" || trustId || SPEC_ID)

    uint64  public lastObservedAtMs;
    uint256 public latestPrice;

    struct BtcPrice {
        uint256 price;
        uint64  tradeTimeMs;
    }

    function setTrustId(bytes32 newTrustId) external {
        require(msg.sender == owner, "unauthorized");
        trustId = newTrustId;
        feedId = sha256(abi.encodePacked("nanofetch:feed:v1", newTrustId, SPEC_ID));
    }

    function consume(bytes calldata proof, bytes calldata payload) external {
        uint64 observedAtMs = verifier.verify(feedId, proof, payload);
        BtcPrice memory data = abi.decode(payload, (BtcPrice));

        require(observedAtMs > lastObservedAtMs && block.timestamp * 1000 <= observedAtMs + 60_000, "stale");
        lastObservedAtMs = observedAtMs;
        latestPrice = data.price;
    }
}
```

**Verifier Security Invariants (`NanoFetchRouter` + `GnarkBn254V1`):**
- `NanoFetchRouter` maps `uint16 profileId => IProfileVerifier` as **append-only / immutable** (once registered, a `profileId` slot can never be overwritten).
- `GnarkBn254V1` (`0x0001`) enforces exact `rawProof.length == 384`, checks every G1/G2 coordinate `< BASE_FIELD`, rejects identity `(0, 0)` points before calling `ecPairing`, and computes `statementHash = sha256(abi.encodePacked("nanofetch:stmt:v1", feedId, observedAtMs, keccak256(payload)))`.

### 5.3 Solana (SVM) Equivalent (Bare Rust, Zero Anchor)

Solana consumers verify the **exact same `feedId`, `proof`, and Solidity-ABI `payload`**:
- **State account:** Stores `authority: Pubkey`, `spec_id: [u8; 32]` (immutable), `trust_id: [u8; 32]` (updatable via `set_trust`), cached `feed_id: [u8; 32] = hashv(&[b"nanofetch:feed:v1", &trust_id, &spec_id])`, `vk_hash: [u8; 32]`, and consumer state (`last_observed_at_ms`, `latest_price`).
- **Verification:** Parses `profile_id = u16::from_be_bytes(proof[0..2])`, `observed_at_ms = u64::from_be_bytes(proof[2..10])`, computes `payload_hash = keccak::hashv(&[payload])`, `stmt = hashv(&[b"nanofetch:stmt:v1", &feed_id, &observed_at_ms.to_be_bytes(), &payload_hash])`, checks `< BASE_FIELD` and non-identity points, and verifies via `solana_bn254::prelude::alt_bn128_*`.
- **Payload decoding:** Reads standard Solidity ABI 32-byte big-endian words via `alloy-sol-types` (`no_std`) or a minimal 32-byte word reader, guaranteeing 1:1 EVM/SVM payload equivalence.

---

## 6. Fast Proving, Multi-Feed Bundling & Post-Quantum Architecture

### 6.1 Proving Profiles Matrix

| `profileId` | Backend & Curve | Prove Time | EVM Gas | Trusted Setup | PQ Safe | Role in NanoFetch |
| --- | --- | --- | --- | --- | --- | --- |
| `0x0001` | Direct `gnark` Groth16 (BN254) | `~6.6s` p50 (14c CPU) | `~360k–390k` | Circuit-specific | No | v1.0 live production baseline |
| `0x0002` | Direct `SP1` Hypercube + BLS12-381 Groth16 (+ VEIL) | `1–15s` (GPU) | `~260k–270k` | Filecoin + SP1 ceremony | No (~128-bit classical; VEIL STARK inner is PQ) | Multi-vendor Rust TEEs (Nitro / GCP SEV-SNP / Intel TDX) |
| `0x0003` | **2-Tier Boot P-384 + BabyJubjub EdDSA** *(or EVM `secp256k1`)* | **`<50 ms` (1c CPU)** *(0 ms for `ecrecover`)* | `~220k–260k` *(~3k for `ecrecover`)* | Circuit-specific *(none for `ecrecover`)* | No | Ultra-low-latency / high-frequency feeds |
| `0x0004` | **2-Tier `leanXMSS` + `leanVM` STARK** | **`0.66s` / 1,300 sigs (CPU)** | **`~33k`** *(EIP-8288 folded)* | **None (Transparent)** | **Yes (Keccak-256)** | Post-quantum Ethereum (PQAI27 H1 2027) |

### 6.2 2-Tier Session-Key Amortization (Biggest Speed & PQ Unlock)

In direct mode (`0x0001`), ~80%+ of the 7.92M R1CS constraints come from verifying **5× ECDSA P-384 + 5× SHA-384** on every single request (because AWS Nitro NSM only signs with ES384).

AWS Nitro's `AttestationDocument.public_key` field (currently unused / `null`) lets the enclave amortize hardware attestation to **once per enclave boot**:

```mermaid
flowchart TD
    BOOT["Tier 1 (Once per Enclave Boot)\nEnclave generates ephemeral sk_ephem in volatile RAM\nNSM binds pk_ephem in attestation.public_key\nHeavy P-384 / SEV-SNP proof certifies (pk_ephem, PCR0..2, bootTimeMs)"]
    BOOT --> FAST["Tier 2A — Fast Classical (0x0003)\nPer-request BabyJubjub EdDSA + Poseidon2 (~10k–15k R1CS, <50ms 1c CPU)\nor secp256k1 ecrecover (~3k EVM gas)"]
    BOOT --> PQ["Tier 2B — Minimalist Post-Quantum (0x0004)\nSingle-tree stateful leanXMSS in volatile RAM (2^16 WOTS+ leaves, zero FORS)\nAggregated by leanVM Keccak-256 STARK (1,950 sigs/s CPU, EIP-8288 foldable)"]
```

- **Why single-tree stateful `leanXMSS` works cleanly in a TEE:** Full stateless `SPHINCS+` (`SLH-DSA`) needs FORS + hypertrees only to survive disk cloning/state forks. An enclave's ephemeral signing key lives **exclusively in volatile enclave RAM** and dies on reboot, so a monotonic leaf counter in RAM is safe—eliminating FORS + hypertree overhead entirely.
- **Clock trade-off (explicitly documented):** Tier-2 per-request timestamps use the enclave's measured monotonic clock anchored to the boot NSM timestamp (optionally re-anchored via periodic NSM ticks), rather than a fresh hardware NSM call on every observation.

### 6.3 Multi-Feed Enclave Bundling

For protocols consuming multiple venues or pairs together (e.g., 3-exchange median or portfolio snapshot):
- Enclave fetches `N` independent `PolicyV1` feeds in a single pass, producing `N` leaf `statementHash` commitments.
- Enclave commits `bundleRoot = merkleRoot(leafStatementHashes)` inside a single NSM attestation (or Tier-2 signature).
- One proof certifies `bundleRoot`; individual consumers verify their specific `(feedId, observedAtMs, payload)` via a short Merkle inclusion path against `bundleRoot`.

---

## 7. Research & Specification References

1. **AWS Nitro Enclaves PKI & Attestation:** [Verifying the Root of Trust](https://docs.aws.amazon.com/enclaves/latest/user/verify-root.html) · [Validating Nitro Attestation Documents](https://aws.amazon.com/blogs/compute/validating-attestation-documents-produced-by-aws-nitro-enclaves/) · [AWS PQ Attestation Discussion (`aws-nitro-enclaves-nsm-api#75`)](https://repost.aws/questions/QUl_g9F2DKRyCuUXdvl_LloQ/post-quantum-signatures-for-nitro-enclaves-attestation-documents-planned-and-when)
2. **Ethereum Post-Quantum Roadmap (PQAI27):** [pq.ethereum.org](https://pq.ethereum.org/) · [PQ Plan (Hegotá / Izar 2027)](https://pq.ethereum.org/plan/) · [PQ Glossary (`leanXMSS`, `leanSPHINCS`, `leanVM`)](https://pq.ethereum.org/glossary/) · [EIP-8288 Off-Chain STARK Dependency Folding](https://observatorioblockchain.com/en/ethereum/vitalik-eip-8288-ethereum-criptografia/)
3. **`leanVM` Reference Implementation:** [github.com/leanEthereum/leanVM](https://github.com/leanEthereum/leanVM) (6-opcode Keccak-256 zkVM, Go bindings `leanvm.org/go`)
4. **Succinct SP1 & PQ Hardening:** [SP1 Hypercube](https://blog.succinct.xyz/sp1-hypercube/) · [VEIL Hash-Based ZK Compiler](https://blog.succinct.xyz/veil/) · [PQ Tracker: Succinct SP1 & BN254](https://pqtracker.xyz/bn254/succinct-sp1/) · [Espresso / Automata SP1 Nitro Gas Analysis](https://docs.espressosys.com/network/concepts/rollup-developers/integrating-an-optimistic-rollup/zk-attestation-verification.html)
