# Nitro observation proofs

The observation circuit checks one hardware-signed Nitro v2 observation against AWS Nitro Root-G1. It publishes the payload digest, PCR0 through PCR2, the signed time, and the validity interval of the certificate path. The parent runs the native ProveKit prover on EC2. The caller verifies the proof, compares its public inputs, and checks the raw evidence against its own policy, release measurements, challenge, and clock. [Circuit profile](observation/profile.json) · [Proof plan](../../docs/nitro-proof-plan.md)

## Run a hardware proof

Install the repository dependencies, Nargo `1.0.0-beta.26`, Docker with Buildx, and Rust nightly `2026-03-04`. Use an AWS session with access to the existing Nitro test infrastructure. Prepare the keys once on a build machine with enough memory. Run these commands from the repository root.

```sh
packages/circuits/prepare.sh
export PROVEKIT_CLI="${XDG_CACHE_HOME:-$HOME/.cache}/nanofetch/provekit-1.0.3/bin/provekit-cli"
pnpm --dir packages/tee nitro test-zk
```

The release directory contains the prover and verifier keys, the profile, the EC2 executables, the trusted measurements, and SHA-256 digests. For a previously prepared release, set `NANOFETCH_PROOF_RELEASE` to its absolute path. Set `NANOFETCH_EC2_PROVEKIT` during preparation to use an existing Amazon Linux 2023 x86-64 build of the pinned CLI.

To run a persistent proof parent, set `NANOFETCH_PROOF_RELEASE` and use `pnpm --dir packages/tee nitro up <stage>`. Stop it with `pnpm --dir packages/tee nitro destroy <stage>`.

The test starts a temporary Nitro parent, restarts the enclave, and checks its release PCRs. It requests a BTC observation with a fresh challenge. It verifies the response at delivery, removes the stage, and replays the result offline. The run directory contains the full response in `zk/response.json`, decoded output in `zk/verified.json`, and Ethereum ABI arguments in `zk/arguments.bin`. It also contains the request, policy, HTTPS CA, measurements, verifier key and executables for replay. The default freshness limit is 60,000 ms. Set `NANOFETCH_PROOF_MAX_AGE_MS` to the maximum observation age the application accepts.

To check a prepared release offline, run the archived observation test from `packages/circuits`. It proves the saved hardware document, verifies all 14 public inputs and rejects a change to the public observation time.

```sh
go test -tags provekit -count=1 -run TestArchivedObservationProof ./cmd/nitro-proof
```

## AWS hardware result

On 5 December 2026, an `r6i.2xlarge` parent proved a Hyperliquid BTC mark of 44,174.00000000. The enclave used two vCPUs and 2,048 MiB. The caller checked its fresh challenge and verified the proof and raw evidence 51.76 seconds after the signed time. The configured limit was 60 seconds.

| Measurement | Result |
| --- | ---: |
| Prepare the release keys with ProveKit 1.0.3 | 26 min 47 s |
| Generate the observation proof | 42.24 s |
| Peak prover process memory | 3.77 GiB |
| Complete HTTP request | 45.33 s |
| Native proof | 805,241 bytes |
| ABI arguments | 806,048 bytes |

Geth, viem and ethers produced identical ABI bytes for this result. The caller pinned verifier key SHA-256 `88ff6929d829c9f9d273723d701777ac6685ca8bd894beb3c92a868bbd4616a8`. Pin the key from the release you use.

## Supported Nitro documents

The circuit uses the field order and byte forms emitted by the tested NSM. It checks the original ES384 protected header, the indefinite-length payload map, the 16-entry PCR map, a 39-byte module ID, a 32-byte nonce, and a 32-byte payload digest. It accepts a signature input of up to 4,608 bytes.

The certificate path has five entries in order from Root-G1 to the leaf. The circuit checks four ES384 issuer signatures and the document signature. It matches issuer and subject names, P-384 public keys, certificate validity, key usage, CA flags, and path length. It accepts the regional, zonal, instance, and leaf extension layouts seen in the hardware records. It accepts DER UTC times from 2000 through 2049. The raw verifier supports additional valid document layouts. The parent returns a proof error for a document outside the circuit profile.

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

Nargo reported six Brillig constraint diagnostics in the SHA-384 dependency and one in the P-384 scalar multiplication code. Increasing the compiler's constraint search depth to 32 clears the six SHA-384 diagnostics. The P-384 scalar multiplication diagnostic persists with depth 128. The library replays its witness hints through curve equations. The remaining diagnostic needs an independent soundness review before relying on a standalone proof. The caller also verifies the full raw Nitro evidence. [Noir constraint checks](https://noir-lang.org/docs/language/unconstrained/) · [P-384 arithmetic library](https://github.com/zkpassport/noir_bigcurve/tree/v0.15.0-1)

## Encode the proof arguments

Use standard Ethereum ABI encoding, equivalent to `abi.encode(observation, proof, publicInputs)`. Use the original packed v2 payload as `bytes observation`. AWS signs a digest of those exact bytes. The Nitro attestation document keeps its original COSE/CBOR bytes. [AWS attestation format](https://docs.aws.amazon.com/enclaves/latest/user/verify-root.html)

| Argument | Type | Value |
| --- | --- | --- |
| `observation` | `bytes` | Decoded `rawEvidence.canonicalPayload` |
| `proof` | `bytes` | Native observation proof bytes |
| `publicInputs` | `uint256[14]` | Digest, PCR0, PCR1, PCR2, observed time, certificate validity start and end |

`evm.ExpectedInputs` checks the raw document against AWS Root-G1 and checks the payload commitment. It derives the expected public inputs in order. The application must also check the proof, its verifier key, release measurements, policy, challenge, and freshness. The signature qualification proof uses a different statement.

Use the same parameter list with Geth `evm.EncodeArguments`, viem `encodeAbiParameters`, or ethers `AbiCoder.encode`. The Go test checks a fixed vector from both JavaScript libraries. The result contains ABI arguments without a function selector. On-chain verification requires a verifier for the proof scheme. [ABI parameters](evm/arguments.json) · [Archived public input vector](testdata/public-inputs.json)
