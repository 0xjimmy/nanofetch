# Nitro proving benchmarks and alternatives

[Research guide](README.md) · [Boot statement](../protocol.md#boot-credential) · [Receipt costs](signatures.md)

NanoFetch specifies BLS12-381 Groth16 for session registration. See the [backend comparison](backends.md).
The earlier trial used a fixed feed, a different key digest and certificate time rules.
Its results do not measure the new statement. The other schemes below are comparison experiments.

## What the timers measure

| Workload | Time to prove | What the verifier gets |
| --- | ---: | --- |
| [Live beta on EC2](https://github.com/0xjimmy/nanofetch/blob/c7159d7d9f6d605b8b3d3918182b4921fcd52884/docs/nitro-proof.md#measurements-on-6-december-2026) | 6.620 s p50, 6.778 s p95 | One BN254 observation. The parent used 14 cores on `c8a.4xlarge`. |
| Beta port on the laptop | 26.073 s median | One BLS12-381 observation with the certificate path inside the proof |
| Beta port with public chain | 22.006 s | A different sample with 3,389 extra bytes. Each verifier checks the chain. |
| 4,485-byte mock | 10.023 s median | One SHA-384 and P-384 check with a supplied key and digest. The public witness adds 4,108 bytes. |
| [Synthetic session on the laptop](#runner-comparison) | 23.627 s warm mean | One BLS12-381 registration with four certificate signatures and the COSE signature |

The beta test covered 100 warm requests. Median time through independent verification was 6.988 seconds.
The mock used 3,135,534 constraints. It omitted issuer authentication.
Neither measurement predicts the time for full BLS12-381 registration on EC2.
**A ready session needs zero new ZK proofs per observation**.

## Runner comparison

On 19 December 2026 a Ryzen 9 6900HS ran [12 proofs](benchmarks/registration-runners.csv).
Each used the same synthetic witness, 7,488,387 constraints, two public inputs, one commitment and one disposable setup.
The timer includes solving and any transfers between processes. It excludes setup, key loading and verification.

| Engine | Workers | First proof | Later mean | Later samples | Peak RSS |
| --- | ---: | ---: | ---: | ---: | ---: |
| Native gnark 0.16.5 | 12 | 22.72 s | 23.63 s | 2 | 14.06 GiB |
| gnark with arkworks | 12 | 55.39 s | 53.91 s | 2 | 13.07 GiB |
| gnark with ffjavascript | 12 | 232.77 s | 234.65 s | 1 | 13.46 GiB |
| Native gnark | 4 | 41.35 s | 42.69 s | 1 | 10.09 GiB |
| gnark with arkworks | 4 | 94.11 s | 93.86 s | 1 | 10.11 GiB |

- The 12-worker runs had access to all 16 logical CPUs. Each external engine used 12 workers.
  The four-core runs used four distinct cores, a resident key and a 10 GiB Go soft memory limit.
  Peak resident memory includes the child process. No hard memory cap applied.
- Both hybrids kept the gnark witness and proof protocol. Rust or JavaScript/WASM ran six G1 sums, one G2 sum
  and the full 8,388,608-point quotient calculation. The JavaScript worker used snarkjs 0.8.1 arithmetic.
  The tests did not run standalone arkworks or Circom implementations of Nitro.
- Independent replay accepted all 12 proofs. It rejected changes to either public input, the commitment and its proof of knowledge.
  Each proof used 292 compressed bytes or 576 Solidity bytes.
- Setup took 598.715 seconds and peaked at 12.26 GiB. The proving key used 1,668,983,305 bytes compressed
  or 3,322,846,441 bytes raw. Reuse the released key for every session with the same circuit and setup.

## Registration trial

The [18 December samples](benchmarks/registration-benchmarks.csv) use gnark v0.16.5, two public 128-bit limbs,
a fixed one-hour lifetime and disposable parameters. A Ryzen 9 6900HS ran 12 Go workers.
The trial reproduced the structure of the [Sydney fixture](../../packages/circuits/witness/testdata/sydney.json)
at commit `ce21bae`. A test issuer signed a boot digest with a fresh BLS public key per run.
The document contained 4,485 signed bytes. The test root has no AWS authority.

| Metric | Groth16 | PLONK |
| --- | ---: | ---: |
| Constraints | 7,488,387 R1CS | 16,770,548 sparse |
| Domain | 8,388,608 | 16,777,216 |
| Compile | 51.668 s | 19.083 s |
| Standalone solve | 1.544 s | 2.085 s |
| Generate test reference string | Included in setup | 461.844 s |
| Setup | 626.233 s | 75.303 s |
| Highest sampled process memory during proof attempt | 14.19 GiB | 19.61 GiB at stop |
| First proof | 24.068 s | Stopped |
| Warm median proof | 23.739 s | No proof |
| Warm median native check | 3.053 ms | No proof |
| Solidity proof | 576 bytes | No proof |
| Median registration transaction | 379,675 gas | No proof |

The proof timer includes solving. The three warm Groth16 proofs took 23.739, 24.304 and 22.574 seconds.
All four proofs verified after decoding and on a local EVM. The gas median includes all four submissions.
Calldata used 772 bytes. The compressed proof used 292 bytes. Use the 576-byte Solidity encoding for the trial interface.
The [receipt measurements](signatures.md) used a separate, shorter circuit.

The memory guard stopped PLONK after solving. No full PLONK proof size, gas or latency follows from that run.
The two public inputs bring the row count to 16,770,550. Another 6,666 rows fit before the domain must double.
Repeat on a clean 64 GiB test host with a separate key-loading process. Recalculate capacity after parser changes.

### Repeat the historical comparison

1. Preserve the signed structure, chain order, timestamp and measurements. For the synthetic workload use SHA-256
   of ASCII `test-spec` and `test-ca`. Create disposable issuer keys and sign the boot commitment and path in a copy.
2. Compile the same checks for both backends. Record constraints, domain, memory, setup and first load separately.
   Measure at least three warm proofs. Record preparation, witness creation, proof and independent verification.
3. Use matching gnark Solidity options for proving and verification. The trial used Keccak-256 for its commitment challenge.
   Check the actual exporter settings and verify every serialized proof with both public limbs.
4. Reject changed signatures, keys, feeds, lifetimes, metadata, roots, public limbs and malformed encodings.
   Test the exact issue and expiry boundaries and the last valid block time.
5. Repeat on real boot documents. The [archived observations](../../packages/circuits/witness/testdata)
   authenticate beta claims. Editing a signed digest cannot create a valid AWS boot document.
   Audit certificate extensions, usage and distrust rules against the new relation.

## Setup review

Use the [ceremony checklist](backends.md#ceremony-options) for the new release.

- **Groth16.** Verify a BLS12-381 phase-one transcript of sufficient degree, including powers, alpha and beta material,
  encoding and subgroup checks. Confirm compatibility with [gnark phase two](https://github.com/Consensys/gnark/blob/v0.16.5/backend/groth16/bls12-381/mpcsetup/phase2.go).
  Run circuit-specific phase two with the final commitments. Repeat it for a changed circuit.
- **PLONK with KZG.** For `N = nextPowerOfTwo(sparseConstraints + publicInputs)`,
  [gnark v0.16.5](https://github.com/Consensys/gnark/blob/v0.16.5/backend/plonk/bls12-381/setup.go)
  needs at least `N + 3` monomial G1 points, compatible G2 material and exactly `N` Lagrange points.
  The trial needs 16,777,219 monomial points. Verify the actual transcript and capacity before reusing it.
  [Midnight](https://github.com/midnightntwrk/midnight-trusted-setup) supplies `2^25` G1 powers and two G2 points.
  Derive the target Lagrange basis from the larger source. A domain of `2^25` would need three more powers.
- **Both.** Verify contributions, require an honest participant who destroys the secret in each required phase,
  publish the transcript hashes and reproduce the verification key independently.
  A normal enclave boot reuses the released proving key. It does not run a ceremony.

A [Midnight sample](https://github.com/midnightntwrk/midnight-trusted-setup/blob/main/MIDNIGHT_SRS_CATALOG.md) at `k=5`
passed the catalog checksum, 31 pairing relations and all 32 Lagrange point checks.
Native and Solidity verifiers accepted eight small proofs. This test establishes sample compatibility only.
Full transcript authentication and a complete Nitro PLONK proof remain open.

## Hash-based proofs

**Binary Jolt.** The [a16z implementation](https://github.com/a16z/binary-jolt#readme) proves RISC-V execution with hash-based commitments.
Its authors report that proofs can reveal execution data and that the implementation lacks an audit.
The [manifest](../implementation.md#verifier-manifest) requires zero knowledge. Use only public synthetic inputs for a feasibility trial.
Check program support, full Nitro verification, proof bytes, prover memory and verifier cost.
A private deployment requires a qualified hiding mode and independent review. No local Binary Jolt result appears in these samples.

**Binius64.** [Irreducible announced its shutdown](https://www.irreducible.com/posts/irreducible-shutting-down)
and relicensed Binius64. Confirm ongoing maintenance and release support separately.
The local tests used [revision 487127b](https://github.com/binius-zk/binius64/tree/487127b4af96f5d0c0bf2c960fcd0c706ef13b11)
in zero-knowledge mode with four threads on an i7-9700F. The archived signed messages were public inputs.

| Archived Nitro signatures | FRI rate | Fresh proof | Verify all | Warm total | Proof bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| One cached certificate pair, three fresh signatures | 1/2 | 1.534 s | 1.210 s | 2.794 s | 1,188,160 |
| Two cached pairs, one fresh signature | 1/2 | 1.051 s | 1.722 s | 2.805 s | 1,743,104 |
| Two cached pairs, one fresh signature | 1/4 | 1.165 s | 1.677 s | 2.859 s | 1,292,544 |
| Two cached pairs, one fresh signature | 1/8 | 1.842 s | 1.697 s | 3.592 s | 1,200,960 |

The 2.794 s case checked two separate proofs and required another 6,808 public bytes.
Native code handled parsing, policy and chain checks outside the timer. The circuits used fixed signing keys.
The single-circuit attempt stopped without a proof or a recorded cause. These results cannot predict private registration latency.

The [72 samples](benchmarks/proving-benchmarks.csv) include archived, mock and document runs.
Use `fri_query_target = 96` and runs 1–3 for this table. Pool both rounds for each `document_*` setting.
The rate is the reciprocal of `rate_denominator`. The query target alone cannot establish overall security.
A private single-signature mock at rate 1/2 took 1.433 s total and produced 554,976 bytes. It omitted the certificate path.

### Spartan-WHIR

WHIR proved the [same 40-byte ES384 control](benchmarks/registration-benchmarks.csv)
in 0.615 seconds. Groth16 took 2.767 seconds. WHIR produced 353,172 bytes with a minimum transaction cost
of 14,115,940 gas. Registration with the 576-byte Groth16 proof cost 383,304 gas in that test.

The [4,485-byte test](benchmarks/whir-es384.csv) on 19 December used six Rayon threads on an i7-9700F.
The circuit checked 36 SHA-384 blocks and one P-384 signature with a fixed issuer.
It bound 32 bytes at offset 48 to a supplied digest. It omitted the Nitro chain, parser, measurements and time.
The laptop mock used another computer and a variable issuer. Their times cannot measure a backend speedup.

- Across five warm runs, the medians were 2.620 s to prove, 0.288 s to verify and 3.189 s total including preparation and encoding.
  The CSV records durations in seconds. Separate packing reduced the median size from 374,384 to 353,474 bytes.
- Sending the packed proof alone to an empty account cost 14,103,025 gas at the median across all six Osaka samples.
  The five warm samples had a median of 14,115,410 gas.
  This [calldata floor](https://eips.ethereum.org/EIPS/eip-7623) excludes public inputs and any verifier.
  No contract verified WHIR. A BLS12-381 wrapper would need its own proof, time and gas measurements.

<details>
<summary>WHIR setup and replay</summary>

The circuit had 3,934,647 constraints. The test used KoalaBear, a quintic extension, Poseidon2,
DirectSparse and full ZK mode. The configured security target was 116 bits. No independent review confirmed it.
Setup rejected profile `5-4-4-2-12-5` and accepted `5-4-4-2-18-5`.
The process received SIGKILL after saving six verified proofs, during a negative test. The cause remains unknown.
Independent replay accepted all six, rejected changed digests and rejected an invalid signature witness.
The packed files decoded to the original proof bytes.

</details>

## Direct proving and recursion

The BLS12-381 port of the beta statement took a median 26.073 s to prove on the laptop.
Adding the direct header cannot convert that proof into session registration evidence.
Treat it as an earlier per-observation experiment. The current protocol accepts only signed receipts.

### Can we reuse certificate proofs?

Keep the complete path in the first release. Five archived documents showed two paths.
Four shared one leaf. The last intermediate lasted 24 hours and the leaf lasted three hours.
These observations cannot predict reuse across new boots.

An authenticated last intermediate leaves the leaf signature and the COSE signature to check.
An authenticated exact leaf leaves the COSE signature. An external registry would require a trusted entry on each target.
For a portable proof, bind the ordered DER path, parent identity, validity interval, trust snapshot and manifest digest to the cached proof.
The outer circuit must verify the inner proof, authenticated leaf, certificate interval and original signed document.
It must also enforce the remaining measurement, time and claim checks. Reject an altered path even on a cache hit.
Verify the final result offline with an empty cache. Measure the miss, hit and rotation separately.

The Sydney component tests counted 309,910 constraints for prehashed P-384, 1,014,642 for one intermediate
and 1,014,352 for the leaf. A fixed-key recursive verifier for two public inputs used 1,857,912 constraints
without a commitment and 2,436,968 with one. The solvers rejected changed inputs.
These isolated tests produced no outer proof. Require a measured net saving before adding recursion.

### Other experiments

| Earlier test | What it established |
| --- | --- |
| Binius64 recursion | A 1,024-byte SHA-384 input took 771 ms for outer proving alone. The outer proof used 526,976 bytes. No recursive ES384 proof completed. |
| gnark SHA-384 | Fixing 33 repeated blocks reduced constraints from 2,749,932 to 2,059,308. The template excluded Sydney. No proof timing followed. |
| Radeon RX 6800S | Three small GPU-assisted proofs verified. The single-block SHA-384 test stopped before dispatch. No full GPU speedup is established. |
| RISC Zero and SP1 | An ES384 guest ran in RISC Zero before proving stopped. SP1 emulation gave no local proof timing. |
| Noir and Circom | The Noir mock used BN254. The earlier Circom test compiled a prehashed P-384 circuit without a verified proof. See the [new checks](backends.md). |

Keep the general signed-byte checks. Compare backends only on matching public inputs, disclosure rules,
certificate validation, proof encodings and consumer checks. Include every wrapper in the measured result.
