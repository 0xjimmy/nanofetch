# Barretenberg Nitro proof reference

The `nitro-observation-v2-p384-ultrahonk-evm-1` profile uses Noir 1.0.0 and Barretenberg 6.0.0 UltraHonk with the `evm` target. The `evm` target uses a Keccak transcript. The native verifier checks the current profile, both verification key pins, and the raw Nitro observation. [Profile and dependency pins](../packages/circuits/observation/profile.json)

## Proof statements

| Circuit | Public inputs in order | Statement |
| --- | --- | --- |
| `nitro_observation` | `policyHashHi`, `policyHashLo`, `resultHashHi`, `resultHashLo`, `leafBindingHashHi`, `leafBindingHashLo`, `observedAtMs` | A P-384 leaf key signed the COSE message. The signed `user_data` matches the canonical payload digest. The proof binds the signed PCRs, payload fields, and timestamp to the public inputs. |
| `nitro_chain` | `inStateHashHi`, `inStateHashLo`, `outStateHashHi`, `outStateHashLo`, `isLeaf`, `validFromMs`, `validUntilMs` | The issuer key signed one child certificate in the supported Nitro X.509 profile. The link commits to the next issuer state or the final leaf binding. The leaf link exposes the intersection of the certificate validity intervals. |

Each digest uses two big-endian 128-bit limbs. All seven values use 32-byte big-endian fields in the Barretenberg `public_inputs` file. The package uses these SHA-256 inputs. Integers use big-endian bytes.

```text
policyHash = SHA256("nanofetch:policy:v2" || version(u16) || rootDerSha256 ||
                    pcr0 || pcr1 || pcr2 || caBundleHash || feedPolicyHash || requestHash)
leafBindingHash = SHA256("nanofetch:nitro-leaf:v2" || rootDerSha256 || leafKeyX || leafKeyY)
observationPayload = observedAtMs(u64) || hasSourceTime(u8) || sourceTimestampMs(u64) ||
                     challenge(32 bytes) || resultLen(u16) || packedResult
resultHash = SHA256("nanofetch:result:v2" || observationPayload)
```

The certificate state commits to the root DER digest, issuer key, DER subject name, intersected validity interval, and remaining CA path budget. Link zero starts at a state derived from the trusted root. Each intermediate link has `isLeaf == false` and zero public time bounds. Each next link starts at the previous output state. The last link has `isLeaf == true` and uses `leafBindingHash` as its output state.

The observation circuit supports the fixed Nitro NSM layout with 16 PCRs, four CA certificates in the bundle, and 32-byte user data and nonce. The signed message limit is 4,591 bytes. The canonical payload limit is 384 bytes, with up to 203 bytes of packed result. The chain circuit supports P-384 DER certificates up to 1,024 bytes, with a signed section up to 896 bytes and child certificate dates in 2000 through 2049. It checks the supported basic constraints, key usage, and CA path length rules. It does not implement general X.509 path building or revocation.

## Parent response and chain reuse

The parent only serves ZK observations. The caller supplies a nonzero challenge and can omit `evidenceKind` or set it to `zk-nitro-v2` or `zk`. The parent returns HTTP 503 until a proof release is installed. It handles one proof job at a time and returns HTTP 429 when busy. `GET /health` reports which evidence kind the parent can serve.

The `zk-nitro-v2` response contains `profileId`, `protocolVersion`, both verification key digests, the public commitments and time bounds, `observationPayload`, `observationProof`, and ordered `chainLinks`. Binary payloads and proofs use base64. The response includes `rawEvidence` and the decoded `observation`. The response does not provide confidentiality for those values.

The caller can send up to 16 `knownChainStates` digests. A matching digest lets the parent omit proofs for the corresponding prefix. Each omitted link has `cached: true`. The native verifier still checks a proof for every link against all the expected public inputs. The caller must keep the prefix proofs and use the same verification key. A `leafBindingHash` match is a cache hint. If the cached proof does not match the current link or its validity interval, request an uncached response.

The gateway uses D1 to index verified links and R2 to store proof bytes. It restores cached links and checks the full proof with a native verifier before archiving or settling a request. The archive contains every proof inline. [Gateway and cache setup](../packages/service/README.md)

## What the Solidity verifiers check

`prepare.sh` generates `ObservationVerifier.sol` and `ChainVerifier.sol`. Each file defines its own `HonkVerifier`. Its `verify(bytes, bytes32[])` function checks one UltraHonk proof against its embedded key and the seven supplied fields. It does not authenticate an entire observation by itself. [Barretenberg verifier interface](https://barretenberg.aztec.network/docs/how_to_guides/how-to-solidity-verifier/)

Both generated contracts compile with Solidity 0.8.27 and the optimizer enabled. A local EVM check accepted the saved fixture's observation proof and one certificate-link proof in their respective contracts. Each contract rejected a changed public input. This check did not exercise an application contract or a live network.

An on-chain consumer would need to pin the verifier contracts and policy hash, start the chain at the trusted AWS root state, and check every link or an approved cached prefix. It would need to match the final leaf binding to the observation proof and check the signed time against the leaf validity interval. It would also need to recompute the result hash from the application payload and enforce freshness, CA trust, ordering, and challenge use. The compact payload does not expose the fetch start time. It cannot by itself establish the full fetch duration or CA trust interval. TLS, HTTP, and feed extraction remain the responsibility of the measured enclave. No contract in this backend implements those application checks.

The release build keeps Noir's Brillig constraint check enabled. Noir reports constraint diagnostics in the SHA-384 code in `zkpassport/sha512` v0.2.0 but still writes the compiled circuits. Successful fixture and tamper tests do not establish circuit soundness. Keep the native raw check mandatory. Standalone proof acceptance needs a review or fix of the flagged constraints before production use. [Noir constraint check](https://noir-lang.org/docs/language/unconstrained/)

## Ethereum ABI export

The Go package `evm` exports ABI arguments for a future consumer contract. These bytes have no function selector and are not calldata for `HonkVerifier.verify`. [Argument types](../packages/circuits/evm/arguments.json)

```solidity
abi.encode(bytes32 policyHash, bytes observationPayload, bytes proof, bytes32 leafBindingHash)
abi.encode(bytes32 inStateHash, bytes32 outStateHash, bool isLeaf, uint64 validFromMs, uint64 validUntilMs, bytes linkProof)
```
