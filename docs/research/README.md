# Research questions and evidence

[Review guide](../README.md) · [Protocol](../protocol.md) · [Qualification](../implementation.md#release-tests)

**Use native gnark Groth16 on BLS12-381 for registration and Rust `blst` for receipts.**
Native gnark gave the shortest [proof time](proving.md#runner-comparison) for the complete synthetic chain.
Qualify [Filecoin phase one](backends.md#ceremony-options) before running a circuit-specific phase two.

One registration covers every admitted policy in a session. Measure the cost per session, per chain and per observation separately.
The trial circuits used an earlier, fixed feed. Their timings give a baseline for the new statement.
PLONK, direct proofs and hash-based alternatives remain research topics.

[Reproduce the comparisons](experiments.md) for proving, receipt signatures and a second provider.

## Research plan

| Question | Evidence available | Next experiment |
| --- | --- | --- |
| Can we verify a new session within five seconds on a ready prover? | [Local runner tests](proving.md#runner-comparison) | Use real boot documents from two hosts. Compare CPU and GPU at p95. |
| What does reuse save on the EVM? | [Hash-only registry and receipt checks](signatures.md#draft-registry-tests) | Repeat with the final Nitro circuit. Measure publication time, repeated use and Solana compute. |
| Can a hash-based prover replace the boot proof? | [Binius64, WHIR and Binary Jolt](proving.md#hash-based-proofs) | Compare the same private statement and full verifier. Record any disclosure. |
| Can a different signature reduce total cost? | [Earlier signing tests](signatures.md#signature-options) | Measure inside Nitro and include calldata, signature checks and writes. |
| How early must renewal start? | [Capacity and cost model](hosting.md) | Measure scheduling, cold start, loading and chain confirmation. Interrupt Spot during renewal. |

## How to read the measurements

- **Measured** means an experiment produced the stated result. The workload, hardware and exclusions matter.
- **Estimated** means a calculation uses stated inputs. A projected cloud bill or latency budget needs a live test.
- **Proposed** means a design or goal still needs evidence. The new deployment still needs release tests.

- **19 December 2026.** [Runner times](benchmarks/registration-runners.csv), [Circom builds](benchmarks/circom.csv),
  [EVM transactions](benchmarks/evm-gas.csv) and [WHIR timings](benchmarks/whir-es384.csv).
- **18 December 2026.** [Registration](benchmarks/registration-benchmarks.csv) and [Binius64](benchmarks/proving-benchmarks.csv).

Empty cells mean unavailable or inapplicable data. Exclude run zero for warm proof timings.
Use medians of complete runs unless a table specifies a mean. Gas samples include the first transaction.
Independently computed column medians need not add up.
See the [registration controls](benchmarks/registration-benchmarks.csv), [proving workloads](proving.md) and [hosting assumptions](hosting.md#cost-model).
The original experimental programs and disposable setup material are outside this review set.

## Timing contract

The performance target for registration is **five seconds at p95**. Start with boot evidence in memory and the proving key loaded.
Stop when a separate verifier accepts the proof. Measure the complete cold start and chain confirmation separately.
Use the [fastest verified runner](hosting.md#selection-rule) even if all candidates exceed five seconds.
The [existing proof timers](proving.md#what-the-timers-measure) cover only part of this interval.

Measure a live miss from request submission through consumer verification.
Include admission, queueing, wake, HTTPS, both clock reads, evidence processing, gateway verification,
private staging, payment, [archive commit](../gateway.md#archive-commit), transport and local verification.
Include boot proof generation only when a new key is needed.
Report chain confirmation separately.

Separate an empty verifier cache, a ready key, a stored result and a cold boot.
Time each new signature under a ready key. A verification cache cannot refresh a price.

The one-second fresh-result goal and the 2 KiB proof comparison are research targets.
No experiment here demonstrates both for a complete private observation.
