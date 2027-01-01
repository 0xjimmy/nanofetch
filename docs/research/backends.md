# BLS12-381 implementation options

[Review guide](../README.md) · [Protocol](../protocol.md) · [Benchmark data](proving.md#registration-trial)

Use Rust `blst` for signing and native Go gnark for registration.
Verify Filecoin phase one before running a NanoFetch phase two.
The Rust enclave and parent stay in one package. Only the separate circuit package needs Go.

Both schemes use BLS12-381. The signature key belongs to one session.
The Groth16 proving and verification keys belong to the released circuit.
The circuit verifies Nitro evidence for a key hash. It never proves a policy execution or a BLS signature.

## What the benchmarks used

| Experiment | Toolchain and result | Scope |
| --- | --- | --- |
| [Runner comparison](proving.md#runner-comparison) | Native gnark took 23.63 s on average after the first proof. The arkworks and JavaScript hybrids took 53.91 s and 234.65 s. | Same synthetic chain, key and witness. All 12 proofs passed independent replay across five configurations. |
| Synthetic Nitro registration | Go, gnark v0.16.5, Groth16 on BLS12-381. Median 23.739 s across three warm proofs. Peak sampled proving memory 14.19 GiB. | Earlier one-hour, single-feed statement. Disposable setup. Four verified proofs. |
| Receipt control | Go `blst` bindings, Solidity 0.8.30 and EthereumJS. The later check used 166,416 gas at the median. | Short issuer control. Different registry and receipt. |
| Earlier direct proof | Go, gnark, Groth16 on BLS12-381. Median 26.073 s. | Beta claim with Sydney evidence. |
| Circom | Circom 2.2.3 compiled a prehashed P-384 check for BLS12-381. | No verified Nitro proof. Missing message hash and public key validation. |
| Noir | Noir and Barretenberg. UltraHonk on BN254. One signed mock took 33.625 s including key generation and internal verification. | Different curve, prover and workload. |
| Rust | arkworks 0.6.0 generated a standalone two-constraint Groth16 proof. | The larger Rust test kept the gnark proof protocol. |

See the [registration samples](benchmarks/registration-benchmarks.csv) and [smaller experiments](proving.md#what-the-timers-measure). These times cannot rank the languages.
The following checks used disposable test material on 19 December 2026.

## Receipt libraries and targets

- **Rust.** Use [blst `min_sig`](https://docs.rs/blst/latest/blst/min_sig/index.html) for G1 signatures and G2 public keys.
  Convert field order and padding to the [canonical encoding](../protocol.md#receipt-encoding).
- **Node, browser and Worker.** Start with [noble-curves](https://github.com/paulmillr/noble-curves) for independent verification.
  Pin the short signature mode and domain. Test browser and Worker memory and CPU separately.
- **EVM.** Use [EIP-2537](https://eips.ethereum.org/EIPS/eip-2537). Check precompile availability and failure handling per network.
  The 176-byte receipt excludes the public key. Budget another 256 key bytes when the caller supplies it.
- **Solana.** Use the [SIMD-0388 operations](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0388-bls12-381-syscalls.md).
  The [mainnet feature account](https://explorer.solana.com/address/b1sgUiJ3qu7hYm3tNDyyqZNQd6gLGJmJppnLNa93PCQ)
  reported activation at slot `425952004`. The [Solana examples](https://github.com/solana-foundation/crypto-primitives-examples)
  cover pairing calls. Also verify the exact RFC 9380 message-to-G1 mapping on-chain.
  Never trust a caller-supplied point without checking its derivation. Measure transaction bytes, compute and account checks.

Rust `blst` 0.3.16 signed the [new receipt](../examples/observation.json).
Node with noble-curves 1.9.1 and a local EthereumJS VM accepted it and rejected a changed message.
The session still lacks real Nitro evidence.

## Prover choices

| Option | What it generates | Remaining work |
| --- | --- | --- |
| **A. Go and gnark** | R1CS, native witness and prover, Groth16 keys and [Solidity verifier](https://github.com/Consensys/gnark/blob/v0.16.5/backend/groth16/bls12-381/solidity.go) | Replace the [beta statement](../../packages/circuits/relation/circuit.go) and implement the commitment checks on every target. |
| **B. Rust and arkworks** | [Rust constraints](https://docs.rs/ark-relations/0.6.0/ark_relations/) and [native Groth16](https://docs.rs/ark-groth16/0.6.0/ark_groth16/) | Port the parser and ES384 constraints. Integrate phase two and supply a compatible verifier exporter. |
| **C. Circom and snarkjs** | R1CS, WASM or C++ witness code, Groth16 prover and [BLS12-381 Solidity verifier](https://github.com/iden3/snarkjs/blob/v0.8.1/templates/verifier_groth16_bls12381.sol.ejs) | Complete the Nitro circuit. Measure witness and setup memory at full size. |
| **D. Noir and nbls** | A patched Noir compiler, ACIR translation, arkworks prover and [Solidity verifier](https://github.com/hisoka-io/noir-groth16-bls12-381) | Prove that its supported operations can express the required hashes, P-384 and bounded parser at acceptable cost. |

A witness generator computes the circuit values. A prover combines those values with the proving key.
A verifier exporter creates target code. Check all three steps for the same curve and proof format.

### A. Why start with gnark

The [existing relation](../../packages/circuits/relation/circuit.go) and synthetic run cover most of the expensive work.
The trial used two public limbs, one Pedersen commitment and a proof of knowledge for that commitment.
Its Solidity proof carries `A, B, C` (384 bytes) plus two 96-byte G1 points. A three-point verifier is insufficient.

- Pin the [Solidity target options](https://github.com/Consensys/gnark/blob/v0.16.5/backend/solidity/solidity.go).
  The tested exporter warned about SHA-256. The emitted contract used Keccak-256 for the commitment challenge.
  Check the emitted code and vectors on each upgrade.
- An independent Node check decoded all four earlier 576-byte proofs and the exported verification key.
  It checked the commitment pairing and the Groth16 pairing separately.
  All four passed. Changing a public limb or negating the commitment proof failed in each case.
- For Rust, use BLS12-381 group operations and the exact exported transcript rules.
  Port the same checks to Solana. Test these verifiers before freezing the format.
  The [phase-one sample](#filecoin-import-test) also exercised a circuit-specific setup with a commitment.

### B. When to prefer Rust

A Rust-only team can use `ark-relations` as an embedded circuit language and `ark-groth16` as the prover.
The Rust test on `archrog` used arkworks 0.6.0, two constraints, one witness and two public inputs.
It proved `[9,27]` and rejected `[10,27]` and `[9,28]`.
The proof round-tripped in 192 compressed bytes and 384 uncompressed bytes, excluding inputs and framing.
The tested crates have no built-in Solidity exporter. Compare the porting cost with the cost of gnark's extra verifier logic.
The [larger test](proving.md#runner-comparison) replaced the group sums and quotient calculation only.
Test a complete native port before drawing conclusions about Rust performance.

### C. When to prefer Circom

Choose this path if a circuit language and generated witness code justify a new implementation.
Circom 2.2.3 compiled a product circuit with `--prime bls12381 --r1cs --wasm`.
A disposable snarkjs 0.7.6 setup produced a proof of `3 * 4 = 12`.
Both 0.7.6 and 0.8.1 verified it. The 0.7.6 Solidity export selected BN254 precompiles.
The **0.8.1** export used EIP-2537. Its local EVM check accepted `12` and rejected `13`.

The [native build samples](benchmarks/circom.csv) measure compilation and witness checks.

- Crema's prehashed P-384 check compiled in 109.213 s at `--O1` with 4,429,227 constraints.
  Even excluding rows that touch inputs or outputs, four variable issuers require 17,606,132 rows with direct composition.
  That subtotal omits the pinned issuer, hashes and parsing.
- The resulting power-25 snarkjs setup would need about 54 GiB of prepared powers and at least 13 GiB of proving key sections.
  The host lacked that storage. No complete Circom proof ran.
- The SHA-384 compression gadget passed 57 block checks in each optimization mode. Padding and chaining ran outside the circuit.
  A separate SHA-256 build reached its 846,000 KiB process limit and aborted.

### D. What Noir can do

The [stock Nargo 1.0.0 build](https://github.com/noir-lang/noir/blob/275d3ab1a5c916c6ea73e8d6b943f685f574500c/tooling/nargo_cli/Cargo.toml#L46-L55)
uses BN254. A local field test confirmed that choice.
[Hisoka nbls](https://github.com/hisoka-io/noir-groth16-bls12-381/blob/acee1e77ba37ffa7e26e27d06a882894ace4e2a6/README.md#L61-L67)
does support Groth16 over BLS12-381 through a modified toolchain.
It rejects built-in SHA-256 and ECDSA operations. Dynamic memory access costs grow with the array length.

An independent Node check verified the [published Howl proof](https://github.com/hisoka-io/noir-groth16-bls12-381/tree/acee1e77ba37ffa7e26e27d06a882894ace4e2a6/sol/fixtures/howl_withdraw_ceremony)
and rejected a changed input. The fixture uses test keys and 512 bytes of padded points.
Before a full port, compile the session digest and one ES384 check, including SHA-384 and P-384 key validation.
Measure the cost of indexing a bounded certificate buffer. No NanoFetch proof has run on this backend.

## Ceremony options

**Use Filecoin first.** The [BLS12-381 ceremony](https://github.com/arielgabizon/perpetualpowersoftau)
supports a `2^27` domain. The old trial needed `2^23` for 7,488,387 constraints.
Compile the final circuit and calculate its domain again. Reuse only the circuit-independent parameters.

| Source | Fit for NanoFetch |
| --- | --- |
| [Filecoin `challenge_19`](https://github.com/filecoin-project/phase2-attestations#phase1) | Original Groth16 material. [Succinct's importer](https://github.com/succinctlabs/semaphore-gnark-11/pull/8) targets gnark v0.16.5. Use the original monomial data for this path. |
| [iden3 BLS12-381 Powers of Tau](https://github.com/iden3/powersoftau-bls12-381#ceremony-progress) | A `2^28` Groth16 alternative for snarkjs. Files are about 154.6 GB. Access goes through the coordinator. Pin a verified contribution and follow the ceremony's beacon procedure. |
| [Ethereum KZG](https://github.com/ethereum/kzg-ceremony-specs) and [Midnight KZG](https://github.com/midnightntwrk/midnight-trusted-setup/blob/main/WIKI.md) | The published KZG subsets lack the full Groth16 alpha and beta material. Midnight extracted only two G2 powers. |
| BN254 Powers of Tau or another application's phase two | Wrong curve or circuit. Neither can supply NanoFetch keys. |
| Fresh BLS12-381 phase one | Fallback if existing files fail provenance, capacity or import checks. Still needs phase two. |

### Filecoin import test

The original host timed out. The [Avail mirror](https://srs.availproject.org/challenge_19) served byte ranges
from a 77,309,411,488-byte file. This test checked **4,768 bytes**, sufficient for a domain of eight.
It establishes format compatibility on a small sample. It cannot authenticate the full ceremony.

1. Read the header and the first `2N-1` G1 powers, `N` G2 powers, `N` alpha and `N` beta G1 powers and the G2 beta point.
   This matches [gnark's required components](https://github.com/Consensys/gnark/blob/v0.16.5/backend/groth16/bls12-381/mpcsetup/phase1.go).
2. Check the generators, decode the points and verify 36 pairing relations.
   Compare the smaller prefix with [Succinct's fixture](https://github.com/succinctlabs/semaphore-gnark-11/blob/e3fc6a4ddbeb8f50c305eeae5cab12e91f46832d/test/testdata/challenge_19_power_1).
3. Import the sample with [Succinct's `WritePhase1`](https://github.com/succinctlabs/semaphore-gnark-11/blob/e3fc6a4ddbeb8f50c305eeae5cab12e91f46832d/powersoftau/powersoftau.go).
   Use a test beacon and a disposable gnark phase two. Serialize, reload and verify the contribution.
4. Prove a six-constraint circuit with two public inputs and a commitment.
   Native gnark and the generated Solidity verifier on EthereumJS accepted `[9,27]` and rejected either changed input.
   The proof used 292 compressed bytes and 576 Solidity bytes.

<details>
<summary>Sample offsets and integrity references</summary>

Use the [Avail layout and checksum](https://github.com/availproject/avail-srs). Concatenate the five ranges in order.
Each pair gives a byte offset and length. All checksums below use hexadecimal.

```text
(0,1504) (25769803744,1536) (51539607520,768) (64424509408,768) (77309411296,192)
sample SHA-256  e25b1207cef3ab12f39cc29760c3c8028742441124c80b7cd1d7598e59e4cbfd
file SHA-256    7f311127652a83e3499e7d5e6c9a3dd78f6cb4bd27ea9ce8c1af3818a97adc8f
```

Only the sample hash was computed here. For the full file, also compare `b2sum` with the
[Golem contribution's `new_challenge` digest](https://github.com/arielgabizon/perpetualpowersoftau/blob/master/0018_GolemFactory_response/README.md).
The 64-byte header identifies the preceding response. It is a different digest.

</details>

### Before production

1. Pin the full artifact, source revisions and checksums. Authenticate the attestations and replay the contributions.
   The importer checks point structure. Its output does not carry the original contribution proofs.
2. Review the [import and optional additional contributions](https://github.com/succinctlabs/semaphore-gnark-11/pull/12).
   Use an independently verifiable finalization procedure. Reproduce the imported powers and record the exact domain.
3. Freeze NanoFetch's R1CS, public limbs and commitments. Run a new [circuit-specific phase two](https://github.com/Consensys/gnark/blob/v0.16.5/backend/groth16/bls12-381/mpcsetup/phase2.go).
   Verify contributions for both the Groth16 and commitment parameters. Require at least one honest contributor who erases secrets in each phase.
4. Publish transcript, parameter, circuit and verifier digests. Reproduce the verification key independently.
   Test real boot evidence on all five targets. Keep disposable setup keys out of release builds.
5. Repeat phase two for a changed circuit. Reuse released keys for new policies, sessions and target chains.
