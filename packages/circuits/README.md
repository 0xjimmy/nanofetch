# Nitro observation proofs

The qualification circuit hashes the 4,485-byte COSE signature input from the saved hardware observation. It checks the ES384 signature against the supplied P-384 key. Its public inputs are the SHA-384 digest and the two key coordinates. Authentication of that key requires the AWS certificate path. The observation circuit and its 14 public inputs are specified in the [implementation plan](../../docs/nitro-proof-plan.md).

## Run the signature test

Install Go 1.26 or later, Nargo `1.0.0-beta.26`, and Rust nightly `2026-03-04`. Run these commands from this directory.

```sh
go test ./...
./qualify.sh witness
./qualify.sh proof
```

The witness test checks the recorded signature, the equivalent low-S signature, and a damaged signature. The proof test installs ProveKit CLI 1.0.3, prepares the keys, generates a native Spartan/WHIR proof, and verifies it. Each run prints its directory under `target/`. The workspace keeps the proof and keys there for offline replay. [ProveKit release](https://github.com/worldfnd/provekit/releases/tag/v1.0.3)

On a Linux x86-64 workstation, the circuit used 1,141,534 R1CS constraints. The recorded signature produced a 765,749-byte proof. The following measurements include key I/O. The prover and verifier each used two Rayon threads.

| Operation | Wall time | Peak process RSS |
| --- | ---: | ---: |
| Prepare keys | 162.4 s | 2.90 GiB |
| Prove | 32.68 s | 1.78 GiB |
| Verify | 0.91 s | 0.50 GiB |

Nargo reported six Brillig constraint diagnostics in the SHA-384 dependency and one in the P-384 scalar multiplication code. Both libraries use witness hints and constrain their results separately. A valid proof establishes that the backend accepts this circuit. The diagnostics still need review before an application can trust it. [Noir constraint checks](https://noir-lang.org/docs/language/unconstrained/) · [P-384 arithmetic library](https://github.com/zkpassport/noir_bigcurve/tree/v0.15.0-1)

## Encode the proof arguments

Use standard Ethereum ABI encoding, equivalent to `abi.encode(observation, proof, publicInputs)`. Use the original packed v2 payload as `bytes observation`. AWS signs a digest of those exact bytes. The Nitro attestation document keeps its original COSE/CBOR bytes. [AWS attestation format](https://docs.aws.amazon.com/enclaves/latest/user/verify-root.html)

| Argument | Type | Value |
| --- | --- | --- |
| `observation` | `bytes` | Decoded `rawEvidence.canonicalPayload` |
| `proof` | `bytes` | Native observation proof bytes |
| `publicInputs` | `uint256[14]` | Digest, PCR0, PCR1, PCR2, observed time, certificate validity start and end |

`evm.ExpectedInputs` checks the raw document against AWS Root-G1 and checks the payload commitment. It derives the expected public inputs in order. The application must also check the proof, its verifier key, release measurements, policy, challenge, and freshness. The signature qualification proof uses a different statement.

Use the same parameter list with Geth `evm.EncodeArguments`, viem `encodeAbiParameters`, or ethers `AbiCoder.encode`. The Go test checks the encoded bytes against both JavaScript libraries. The result contains ABI arguments without a function selector. On-chain verification requires a verifier for the proof scheme. [ABI parameters](evm/arguments.json) · [Archived public input vector](testdata/public-inputs.json)
