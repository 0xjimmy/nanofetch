# NanoFetch verifier tests

**Do not use the test keys in a deployment.** These tests check interoperability.
They do not establish that an observation came from Nitro.

The [EVM registry](evm/) and [Solana registry](svm/) verify the same 576-byte Groth16 proof.
The two price consumers and the [SDK](../sdk/README.md) verify the same BLS signature.
Use the [registration example](../../docs/examples/registration.json) for the session fields.
Append the bytes in [proof.bin](testdata/proof.bin) as the hex field `registrationProof`.
The [observation example](../../docs/examples/observation.json) contains the signed receipt and ABI payload.

## Fixture provenance

Issue #34 supplies a disposable setup with two public limbs and one Pedersen commitment.
The test circuit checks the session ID limbs. It does not implement the Nitro relation.
These files let the contract tests run independently of the circuits checkout.

| File | SHA-256 |
| --- | --- |
| [compact.key](testdata/compact.key) | `1b84aa9826f63a505fadfa2dc8c1b5c810272719fa3e0a27eab50dd1a6db64a3` |
| [Verifier.sol](testdata/Verifier.sol) | `bddf1dbe72bba287e882a67c0b82e49585cc76392ecdb2bc48073a1187bf018f` |
| [proof.bin](testdata/proof.bin) | `20a51c03a3811588b9cb8f00732842c539c7326811cb7d3031157e0213391f1f` |

The key and Solidity source match the exports from `packages/circuits/testdata/vectors`.
The proof contains the decoded `registrationProof` from `session-valid.json`.
The proof stores G2 components in c1, c0 order. The compact key and the receipt public key use c0, c1 order.

### Dual-key test data

The [Rust vector](../tee/tests/vectors/dual-key-v1.json) uses the same price policy and times.
Its key commitment and session ID differ from the original example. Use the files in [testdata/dual](testdata/dual/)
with this vector only. A separate disposable setup of the [transcript circuit](../circuits/proof/fixture_test.go)
produced the proof for its two session ID limbs. The proof does not certify Nitro evidence.

| File | SHA-256 |
| --- | --- |
| `compact.key` | `a416f5af7ef1a197d69bd480dd35eab2b7c83d72a5c198607fa7a3bc94758553` |
| `Verifier.sol` | `daaddee3451b52d9f85f52eaf44f5f1f815ab5983f12daeb82436c583896d84d` |
| `proof.bin` | `be1e41ae0e60dacd2d5f57ccdc1db664860d6c81a732b1e53e90e3da10d697f1` |

## Check interoperability

From the repository root, set `VECTORS` to the circuits vector directory and run these commands.

```sh
cmp packages/contracts/testdata/compact.key "$VECTORS/compact.key"
cmp packages/contracts/testdata/Verifier.sol "$VECTORS/Verifier.sol"
bun packages/sdk/test/cross-check.ts "$VECTORS/compact.key" "$VECTORS/session-valid.json" "$VECTORS/sessions-negative.json"
bun packages/sdk/test/cross-check.ts "$VECTORS/compact.key" "$VECTORS/session-rotated.json"
pnpm --dir packages/sdk check
pnpm --dir packages/service test
```

The SDK and contract tests change proof points, the key, times, and payload to test rejection.
The Builder test executes both request examples and compares the generated receipt, public key, and payload with the contract inputs.
Repeat the [release tests](../../docs/implementation.md#release-tests) with authenticated release artifacts before launch.
