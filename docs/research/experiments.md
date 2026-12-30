# Registration, signature and provider experiments

[Issue #40](https://github.com/0xjimmy/nanofetch/issues/40) · [Timing rules](README.md#timing-contract) · [Release tests](../implementation.md#release-tests)

Keep Nitro, gnark Groth16 on BLS12-381 and one BLS G1 signature per observation.
The historical trials used different statements. None of the alternatives has verified a private Nitro registration on both chains.

## Manifest and runtime checks

The [manifest schema](../schemas/verifier-manifest.schema.json) covers the unsigned JSON body.
Compute `manifestDigest = SHA256(JCS(body))`. Keep the digest and detached signature outside the body.
Use lowercase hex with a `0x` prefix for digests and PCRs.
The [structural tests](../../scripts/verifier-manifest.test.ts) use synthetic pins. Never trust the test body.

- The collector accepts Nitro evidence kind 1. Keep provider checks separate from HTTPS, policy and ABI code.
- The proof profile fixes the two public limbs in high-first order, one commitment, its challenge and the 576-byte proof.
  The compact verifier key has 1,440 bytes. The proof codec differs from the padded receipt point encoding.
- The session fixes the BLS domain, digest tags and lengths. A 176-byte receipt excludes the 256-byte public key and payload.
- The schema requires the circuit, compressed proving key, verification key, compact key and Solidity verifier digests.
  A hosted launcher must also require and check the `nitro-prover` digest.
  Check the separate `registration.pk.raw` digest before loading a raw key.

Schema validation alone cannot authorize a release. Reject duplicate JSON keys before validation.
Verify the authority, signature, artifact bytes, derived deployment ID, intervals, revocations and chain settings independently.
Apply the [release requirements](../implementation.md#verifier-manifest), including code, upgrade and execution limits.
Scope caches by manifest digest and key hash. Keep registry confirmations specific to the chain and registry.

The [experiments](https://github.com/0xjimmy/nanofetch/tree/388937959e2f8a9721704b3cb8d99a382a7d4440/packages/research) have no production imports or release keys.
A new provider, scheme or suite needs a separate release tag, deployment ID, feed IDs and verifier set.
Use separate setup material, artifact paths, test vectors and storage. Never load a verifier named by a result.

## Reproduce the historical comparison

Run the commands in this guide at [revision `3889379`](https://github.com/0xjimmy/nanofetch/tree/388937959e2f8a9721704b3cb8d99a382a7d4440) with the [workspace tools](../../README.md#check-the-workspace).

```sh
pnpm install --frozen-lockfile
node packages/research/bench-proving/baseline.ts | diff - docs/research/benchmarks/historical.csv
node --test scripts/proving-baseline.test.ts scripts/research.test.ts scripts/verifier-manifest.test.ts
```

The [35 groups](benchmarks/historical.csv) summarize the five named CSV files in the source column.
The program replays the statistics. The original provers and disposable keys are unavailable.
Sample zero counts for gas. Warm timings exclude it. The runner table uses means. Other timings use medians.
Empty cells indicate missing data. Never add separate medians to estimate end-to-end time.

| Candidate | Evidence and decision |
| --- | --- |
| gnark Groth16 | Start with native CPU. The [synthetic chain](proving.md#runner-comparison) took 23.63 s on average for two warm proofs. Repeat with real evidence and independent verification. |
| PLONK with KZG | Retry on a 64 GiB host. The full attempt stopped at the memory guard. The one-commitment control cost 49,148 more gas to register than Groth16. It omitted Nitro. Check [SRS capacity](proving.md#setup-review) after each parser change. |
| Halo2 | Specify the commitment scheme, setup, transcript, curve and verifier before a trial. No result here measures Halo2. |
| Binius64 and Spartan-WHIR | Keep as partial controls. The cached Binius64 trial exposed 6,808 public bytes. WHIR checked one fixed issuer. Include parsing, the complete path, privacy and any wrapper before comparison. |
| Binary Jolt, SP1 and RISC Zero | Use public fixtures until the chosen mode protects private inputs. Record the guest image, cycles, native proof and wrapped proof separately. Include wrapper setup and verification. [Existing trials](proving.md#other-experiments) give no full proof time. |

## Compare complete registrations

1. Freeze the [private relation](../protocol.md#registration-proof) and randomize the same corpus from two Nitro hosts.
   Hash the ordered corpus index and statement separately. Keep evidence private.
   Freeze the circuit, keys, transcript and codec for each runner comparison.
2. Independently replay each serialized proof. Test altered limbs, commitments, evidence, keys, times and encodings.
   Exclude a candidate on any incorrect result. Save rejected cases separately.
3. Start with the [CPU and GPU hosts](hosting.md#prover-selection). Record worker count, affinity, driver, transfers, device use and CPU fallback.
   Record solve and proof timers separately. Measure cold key loading with both encodings.
4. Save one JSON file per candidate. Use the exact [metadata fields](https://github.com/0xjimmy/nanofetch/blob/388937959e2f8a9721704b3cb8d99a382a7d4440/packages/research/bench-proving/matrix.ts).
   Include the digest of the candidate artifact index. Use `none` for absent wrappers and zero for absent key or device bytes.
   Report total proof bytes including wrappers, peak memory and measured verifier costs. Record any extra disclosure separately.
5. Run the comparison with the candidate files.

```sh
node packages/research/bench-proving/matrix.ts .tmp/trials/*.json > .tmp/proving-matrix.csv
```

Each file has exactly three fields.

| Field | Contents |
| --- | --- |
| `metadata` | The candidate, measurements and SHA-256 pins. The tool requires a complete private chain, no extra disclosure and successful negative replay. It reports audit status separately. |
| `ready` | At least 100 attempts after warmup. Each has `elapsed_ms` and `outcome`. Start with evidence in memory and the key loaded. Stop at independent acceptance or failure. |
| `cold` | At least 10 renewals. Use the same fields and add `charges`. Measure from capacity request through verified storage, including retries. Report chain confirmation separately. |

Use `verified`, `timeout`, `interrupted` or `capacity` for each outcome.
Each charge records `billed_seconds` and `hourly_usd` for one instance.
Include IPv4 and storage in the hourly rate as in the [cost model](hosting.md#cost-model).
An unfilled capacity request can have no charges. Include both charges for an interrupted Spot run and its one On-Demand retry.

The tool computes nearest-rank percentiles over successful attempts. It counts failures separately.
It divides all cold charges by successful renewals. It checks the input records and cannot authenticate the reported measurements.
Use the [selection rule](hosting.md#selection-rule) after review. A ready p95 above five seconds alone does not block release.
Budget the renewal margin for launch, retry, verification, publication and confirmation. Never extend an expired session.

## Compare receipt signatures

On 30 December 2026 the [signature program](https://github.com/0xjimmy/nanofetch/blob/388937959e2f8a9721704b3cb8d99a382a7d4440/packages/research/signatures.ts) used the same 32-byte
[example message](../examples/observation.json) in Node 24.18.0 and Chrome 159 on Linux x86-64.
Each sample generates a disposable key, signs once, verifies and checks rejection of a changed message.
The hybrid requires both checks on the same message. The trial omits the binding of both keys to a new credential.
Only the BLS row uses the NanoFetch point encoding. The secp256k1 row compares a recovered key with the compressed key.

```sh
node packages/research/signatures.ts
bun build packages/research/signatures.ts --target=browser --minify --outfile .tmp/signatures.js
```

For the browser run, load the bundle as a module on a local test origin.
Call `console.log((await import("./signatures.js")).benchmark())` in the browser console.
The tables use five warm samples per suite. The [Node](benchmarks/signatures-node.csv) and
[Chrome](benchmarks/signatures-chrome.csv) files include sample zero and key generation time.
The times measure JavaScript operations only. Receipt sizes add 48 bytes for the key hash and two times.

| Suite | Key bytes | Receipt bytes | Node sign median, ms | Node verify median, ms | Chrome verify median, ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| BLS G1 | 256 | 176 | 7.239 | 27.316 | 10.1 |
| secp256k1 | 33 | 113 | 0.686 | 1.776 | 0.6 |
| Ed25519 | 32 | 112 | 0.830 | 1.798 | 0.5 |
| ML-DSA-44 | 1,312 | 2,468 | 1.845 | 0.534 | 0.6 |
| SLH-DSA-SHA2-128s | 32 | 7,904 | 646.444 | 0.766 | 0.7 |
| BLS G1 and SLH-DSA | 288 | 8,032 | 645.117 | 27.674 | 11.2 |

Test secp256k1 next on both chains. Compare Ed25519 with the same application checks.
The [earlier EVM controls](signatures.md#signature-options) used different credentials.
Repeat the full transaction with key lookup, payload verification and a write. Measure compute and serialized transaction size on Solana.
The last three receipts alone exceed the [1,232-byte legacy transaction limit](https://solana.com/docs/core/transactions).
Measure upload, account validation and cleanup before considering a separate transport.
Test each alternative inside Nitro, in Wasm and on both chains before you use it in a release.

## Compare Confidential Space with Nitro

The [trial](https://github.com/0xjimmy/nanofetch/blob/388937959e2f8a9721704b3cb8d99a382a7d4440/packages/research/confidential-space.ts) checks a Google Cloud Attestation OIDC token for a TDX workload.
The [tests](https://github.com/0xjimmy/nanofetch/blob/388937959e2f8a9721704b3cb8d99a382a7d4440/scripts/research.test.ts) sign tokens with a disposable RSA key. No Google workload ran.
See Google's [token claims](https://docs.cloud.google.com/confidential-computing/confidential-space/docs/reference/token-claims)
and [token validation procedure](https://docs.cloud.google.com/confidential-computing/confidential-space/docs/connect-external-resources).

| Requirement | Nitro | Confidential Space trial |
| --- | --- | --- |
| Identity | Pinned root, COSE ES384, PCRs 0 to 2 | Verify RS256 on the original JWT with an independently pinned issuer key. Require TDX, Secure Boot, disabled debug, exact OS version and image digest. |
| Key binding | Signed boot digest and fresh enclave nonce | Require one custom nonce. Hash the trial audience, 32-byte boot digest and 32-byte challenge in order. The digest binds the release, CA bundle, key hash and TTL. |
| Time | Signed NSM reads before and after the request | The token gives issue time in seconds. The trial limits token age to 60 seconds. Issue time cannot attest both millisecond readings. |
| Restart | A restart loses the volatile keys | Require launcher policy `Never`. This claim cannot establish key erasure or prevent snapshot replay. A live test must check reboot, restore and challenge reuse. |
| Release | Nitro relation, root and image pins | A new profile needs its own evidence kind, issuer key rotation, workload configuration, trust cutoffs, relation and verifier. Never encode TDX claims as PCRs. |

**Do not use Confidential Space for session registration.** The trial returns only token time and a negative clock result.
A live trial must authenticate the issuer key source, pin workload arguments and consume each challenge once.
Treat direct TDX quotes and SEV-SNP reports as separate profiles. Neither inherits this token validation.
